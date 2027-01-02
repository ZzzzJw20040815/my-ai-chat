import {
  base64ToBytes, IMAGE_MODEL, imageTypeFromBytes, MAX_IMAGE_BODY_BYTES, MAX_IMAGE_PROMPT_CHARS, MAX_SOURCE_IMAGE_BYTES,
} from '../shared/image.js';
import { readPayload } from './chat.js';

const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/images/';
const HEARTBEAT_MS = 10000;
export const IMAGE_TIMEOUT_MS = 170000;
export const IMAGE_ERROR_TEXT = Object.freeze({
  INVALID_REQUEST: '图片请求格式不正确。请刷新页面后重试。',
  PROMPT_LIMIT: `图片描述太长了，请控制在 ${MAX_IMAGE_PROMPT_CHARS} 字以内。`,
  IMAGE_TOO_LARGE: '要修改的图片太大，无法发送。请换一张较小的图片。',
  GATEWAY_AUTH: '图片服务没有授权。请由站点所有者在 Vercel 检查 AI Gateway 和项目的 OIDC 设置。',
  NO_CREDITS: 'Vercel AI Gateway 余额不足，没有生成图片。请充值后重试。',
  BUDGET_REACHED: '已达到站点设置的图片花费上限，没有生成图片。请等额度重置，或由站点所有者调高上限。',
  RATE_LIMIT: '图片请求过于频繁，请稍后重试。',
  MODEL_UNAVAILABLE: 'Muse Image 2.0 目前不可用，请稍后重试。',
  REFUSED: '图片服务拒绝了这个要求，没有生成图片。请换一种描述再试。',
  NOT_ACCEPTED: '图片服务没有接受这次请求。请换一种描述再试。',
  TIMEOUT: '生成图片超时，请重试。',
  NETWORK_ERROR: '连接图片服务失败，请稍后重试。',
  SERVER_ERROR: '图片服务暂时出错，请稍后重试。',
});

class ImageError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const jsonError = (code, status) => Response.json({ error: { code, message: IMAGE_ERROR_TEXT[code] } }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

export function classifyGatewayError(status, body) {
  const type = String(body?.error?.type || body?.error?.code || '');
  const text = `${type} ${body?.error?.message || ''}`;
  if (type === 'quota_for_entity_exceeded') return 'BUDGET_REACHED';
  if (status === 402 || /insufficient[_ ]?(funds|credits?|balance)|credit card/i.test(text)) return 'NO_CREDITS';
  if (status === 401 || status === 403) return 'GATEWAY_AUTH';
  if (status === 404) return 'MODEL_UNAVAILABLE';
  if (status === 408 || status === 504) return 'TIMEOUT';
  if (status === 413) return 'IMAGE_TOO_LARGE';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 400 && status < 500) {
    return /safety|moderat|polic|blocked|refus|sensitive|prohibited|not allowed/i.test(text) ? 'REFUSED' : 'NOT_ACCEPTED';
  }
  return 'SERVER_ERROR';
}

export function validateImagePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !['prompt', 'image'].includes(key))) throw new ImageError('INVALID_REQUEST');
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (!prompt) throw new ImageError('INVALID_REQUEST');
  if (prompt.length > MAX_IMAGE_PROMPT_CHARS) throw new ImageError('PROMPT_LIMIT');
  if (payload.image === undefined) return { prompt, source: null };
  let bytes;
  try { bytes = base64ToBytes(payload.image); } catch { throw new ImageError('INVALID_REQUEST'); }
  const type = typeof payload.image === 'string' ? imageTypeFromBytes(bytes) : null;
  if (!type) throw new ImageError('INVALID_REQUEST');
  if (bytes.length > MAX_SOURCE_IMAGE_BYTES) throw new ImageError('IMAGE_TOO_LARGE');
  return { prompt, source: { type, data: payload.image } };
}

/** The model is fixed here. A caller cannot pick another model, size, count or endpoint. */
export function gatewayRequest({ prompt, source }) {
  if (!source) return { path: 'generations', body: { model: IMAGE_MODEL, prompt, n: 1, response_format: 'b64_json' } };
  return {
    path: 'edits',
    body: {
      model: IMAGE_MODEL,
      prompt: 'Edit the attached image. Keep everything the request does not mention the same as in the attached image.\n\nRequest: ' + prompt,
      images: [{ image_url: `data:${source.type};base64,${source.data}` }],
    },
  };
}

// One request is one billed picture, so nothing here retries.
async function gatewayImage(token, input, signal, fetchImpl) {
  const { path, body } = gatewayRequest(input);
  const response = await fetchImpl(GATEWAY_URL + path, {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const code = classifyGatewayError(response.status, result);
    console.error('[ImageGateway]', { code, status: response.status, type: String(result?.error?.type || '').slice(0, 80) });
    throw new ImageError(code);
  }
  const data = result?.data?.[0]?.b64_json;
  if (typeof data !== 'string' || !data) throw new ImageError('REFUSED');
  const type = imageTypeFromBytes(base64ToBytes(data.slice(0, 64)));
  if (!type) throw new ImageError('SERVER_ERROR');
  return { type, data };
}

export async function handleImage(request, env, fetchImpl = fetch, { timeoutMs = IMAGE_TIMEOUT_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
  if (request.method !== 'POST') return jsonError('INVALID_REQUEST', 405);
  const origin = request.headers.get('origin');
  if ((origin && origin !== new URL(request.url).origin) || request.headers.get('sec-fetch-site') === 'cross-site')
    return jsonError('INVALID_REQUEST', 403);
  if (!request.headers.get('content-type')?.startsWith('application/json')) return jsonError('INVALID_REQUEST', 415);
  let input;
  try { input = validateImagePayload(await readPayload(request, MAX_IMAGE_BODY_BYTES)); }
  catch (error) {
    if (error.message === 'CONTEXT_LIMIT' || error.code === 'IMAGE_TOO_LARGE') return jsonError('IMAGE_TOO_LARGE', 413);
    return jsonError(error.code === 'PROMPT_LIMIT' ? 'PROMPT_LIMIT' : 'INVALID_REQUEST', 400);
  }
  // Vercel adds the project's own short-lived token to each request, so no key has to be stored.
  const token = env.AI_GATEWAY_API_KEY?.trim() || request.headers.get('x-vercel-oidc-token') || env.VERCEL_OIDC_TOKEN;
  if (!token) return jsonError('GATEWAY_AUTH', 503);

  const abort = new AbortController();
  let timedOut = false, cancelled = false;
  const onDisconnect = () => { cancelled = true; abort.abort(); };
  request.signal.addEventListener('abort', onDisconnect, { once: true });
  if (request.signal.aborted) onDisconnect();
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
  let heartbeat;
  const cleanup = () => {
    clearTimeout(timer); clearInterval(heartbeat); request.signal.removeEventListener('abort', onDisconnect);
  };
  const encoder = new TextEncoder();
  // Streaming lifts the 4.5 MB response limit, and the heartbeat keeps phones from giving up while the picture is drawn.
  const source = new ReadableStream({
    start(controller) {
      const emit = event => { if (!cancelled) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); };
      emit({ type: 'start' });
      heartbeat = setInterval(() => emit({ type: 'wait' }), heartbeatMs);
      void (async () => {
        try {
          const image = await gatewayImage(token, input, abort.signal, fetchImpl);
          emit({ type: 'image', image });
          emit({ type: 'done' });
        } catch (error) {
          const code = timedOut ? 'TIMEOUT' : error instanceof ImageError ? error.code
            : error instanceof TypeError ? 'NETWORK_ERROR' : 'SERVER_ERROR';
          emit({ type: 'error', code, message: IMAGE_ERROR_TEXT[code] });
        } finally {
          cleanup();
          try { controller.close(); } catch { /* A cancelled reader is already closed. */ }
        }
      })();
    },
    cancel() { cancelled = true; abort.abort(); cleanup(); },
  });
  return new Response(source.pipeThrough(new TransformStream()), { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  } });
}
