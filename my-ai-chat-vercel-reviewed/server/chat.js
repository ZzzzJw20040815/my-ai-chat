import { GoogleGenAI } from '@google/genai';
import { isPersistableModelId, modelMetadata } from '../shared/models.js';
import { trustedModelMetadata } from './model-catalog.js';
import {
  MAX_OUTPUT_TOKENS_LIMIT, MAX_SYSTEM_INSTRUCTION_LENGTH, SAFETY_CATEGORIES, SAFETY_MODES,
  SAFETY_THRESHOLDS, SAMPLING_LIMITS, THINKING_LEVELS,
} from '../shared/settings.js';
import { hasMeaningfulStoryMemory, storyMemorySystemInstruction, validateStoryMemory } from '../shared/story-memory.js';
import {
  isRegenerationReason, responseQualitySystemInstruction, STYLE_REFERENCE_LIMIT,
  STYLE_REFERENCE_TOTAL_CHARACTERS,
} from '../shared/response-quality.js';
import { storyRuntimeActionTurn, storyRuntimeSystemInstruction, validateStoryRuntimeRequest } from '../shared/story-runtime.js';
import {
  GOOGLE_SEARCH_TOOLS, groundingMetadataFromChunk, preferGroundingMetadata, publicGrounding,
} from '../shared/web-search.js';
import { InvalidApiChannelError, requestApiChannel } from '../shared/settings.js';
import {
  attachmentName, binaryAttachmentType, MAX_ATTACHMENT_BODY_BYTES, MAX_ATTACHMENTS, MAX_REQUEST_TEXT_CHARS, utf8Text,
} from '../shared/attachments.js';
import { readVertexConfig } from './vertex-auth.js';
import { vertexChatStream } from './vertex-transport.js';

// Visible output is a local runaway ceiling, not a model token budget.
// History fits one capped reply plus one 50k user message. The body cap
// covers that history at 4 UTF-8 bytes per character, plus settings, and
// stays under the platform request limit.
export const MAX_BODY_BYTES = 1536 * 1024;
export const MAX_MESSAGES = 100;
export const MAX_VISIBLE_OUTPUT_CHARS = 200000;
export const MAX_HISTORY_CHARS = MAX_VISIBLE_OUTPUT_CHARS + 50000;
const ASSISTANT_HISTORY_STATUSES = new Set(['complete', 'error', 'interrupted', 'incomplete', 'blocked']);
export const ERROR_TEXT = Object.freeze({
  KEY_MISSING: '服务器尚未配置 GEMINI_API_KEY。请在 Vercel Project Settings 中将其添加为 Secret，不要发送到聊天中。',
  VERTEX_CONFIG: 'Vertex AI 尚未完成服务器配置。请由站点所有者检查项目、区域和凭据，不要把凭据发到聊天中。',
  VERTEX_AUTH: 'Vertex AI 凭据无法刷新或被拒绝。请由站点所有者检查授权配置。',
  KEY_INVALID: 'Gemini 凭据无效或没有访问权限，请由 Site Owner 检查 Secret 和 Google 项目。',
  RATE_LIMIT: 'Gemini 请求过于频繁或额度不足（429）。请稍后重试，或检查 Google 项目的配额。',
  MODEL_UNAVAILABLE: '所选 Gemini 模型目前不可用，请切换模型或稍后重试。',
  NETWORK_ERROR: '连接 Gemini 失败，请检查网络后重试。',
  SERVER_ERROR: '服务暂时无法完成请求，请稍后重试。',
  INVALID_REQUEST: '请求格式不正确，或模型不在允许列表中。',
  CONTEXT_LIMIT: '当前对话超过本阶段的长度限制。请新建聊天或缩短消息；未静默丢弃上下文。',
  TIMEOUT: '生成超时，请重试或缩短问题。',
  BLOCKED: 'Gemini 未返回可显示的文本，或此回复被安全机制阻止。请调整问题后重试。',
  SAFETY_BLOCKED: '回复被 Gemini 安全设置阻止。',
  TRUNCATED: '回复达到输出长度限制，可继续提问。',
  FILE_TOO_LARGE: '附件和对话加起来超过了一次请求的上限（约 4 MB）。请减少附件、换小一点的文件，或新建聊天。',
  FILE_UNSUPPORTED: '有附件不是 Gemini 能读取的格式。请使用图片、PDF 或文本文件。',
  FILE_REJECTED: 'Gemini 没有接受这次的附件。文件可能已加密、损坏、页数太多，或所选模型不支持。请换一个文件或模型再试。',
  OUTPUT_LIMIT: '模型在写出可见文字之前就达到了输出长度限制。请缩短问题或提高输出上限后再试；这次没有可继续的正文。',
});
export function clipVisibleText(text, room) {
  if (typeof text !== 'string' || room <= 0) return '';
  if (text.length <= room) return text;
  let end = room;
  const boundary = text.charCodeAt(end - 1);
  if (boundary >= 0xD800 && boundary <= 0xDBFF) end -= 1;
  return end > 0 ? text.slice(0, end) : '';
}
const jsonError = (code, status) => Response.json({ error: { code, message: ERROR_TEXT[code] } }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
export function classifyError(error) {
  const status = Number(error?.status || error?.code);
  if (status === 429) return ['RATE_LIMIT', 429];
  if (status === 401 || status === 403) return ['KEY_INVALID', 502];
  if (status === 404) return ['MODEL_UNAVAILABLE', 502];
  if (status === 400) return ['INVALID_REQUEST', 502];
  if (error?.name === 'TimeoutError') return ['TIMEOUT', 504];
  if (error instanceof TypeError) return ['NETWORK_ERROR', 502];
  return ['SERVER_ERROR', 502];
}
// A code thrown while reading or checking the request, and the HTTP status it gets.
const REQUEST_ERRORS = Object.freeze({ CONTEXT_LIMIT: 413, FILE_TOO_LARGE: 413, FILE_UNSUPPORTED: 415 });
const requestError = error => {
  const code = Object.hasOwn(REQUEST_ERRORS, error?.message) ? error.message : 'INVALID_REQUEST';
  return jsonError(code, REQUEST_ERRORS[code] || 400);
};
const OMITTED_REASONS = Object.freeze({ size: '超过了一次请求的大小上限', missing: '已经不在用户的设备上' });

/** Turns the attachments of one message into Gemini parts. Each file is named, so the user can refer to it. */
function attachmentParts(message, files, budget) {
  const list = message.attachments;
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.length || list.length > MAX_ATTACHMENTS) throw new Error('INVALID_REQUEST');
  return list.flatMap(item => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string') throw new Error('INVALID_REQUEST');
    const name = attachmentName(item.name);
    if (Object.hasOwn(item, 'omitted')) {
      if (!Object.hasOwn(OMITTED_REASONS, item.omitted) || Object.hasOwn(item, 'file')) throw new Error('INVALID_REQUEST');
      return [{ text: `[附件“${name}”这次没有发送，因为${OMITTED_REASONS[item.omitted]}。]` }];
    }
    const bytes = files.get(item.file);
    if (!bytes) throw new Error('INVALID_REQUEST');
    files.delete(item.file);
    const type = binaryAttachmentType(bytes);
    if (type) return [{ text: `[附件：${name}]` }, { inlineData: { mimeType: type, data: Buffer.from(bytes).toString('base64') } }];
    const text = utf8Text(bytes);
    if (!text?.trim()) throw new Error('FILE_UNSUPPORTED');
    budget.text += text.length;
    if (budget.text > MAX_REQUEST_TEXT_CHARS) throw new Error('FILE_TOO_LARGE');
    return [{ text: `[附件：${name}]\n${text}\n[附件结束：${name}]` }];
  });
}
export function validatePayload(payload, authorizedModel = modelMetadata(payload?.model), attachedFiles = new Map()) {
  if (!payload || !authorizedModel || authorizedModel.id !== payload.model || !Array.isArray(payload.messages) || !payload.messages.length)
    throw new Error('INVALID_REQUEST');
  const allowedPayloadKeys = new Set(['model', 'messages', 'settings', 'storyMemory', 'styleReferences', 'regenerationReason', 'storyRuntime', 'apiChannel']);
  if (Object.keys(payload).some(key => !allowedPayloadKeys.has(key))) throw new Error('INVALID_REQUEST');
  if (payload.messages.length > MAX_MESSAGES) throw new Error('CONTEXT_LIMIT');
  const ids = new Set(), files = new Map(attachedFiles), textBudget = { text: 0 };
  let total = 0, generated = [];
  const contents = payload.messages.map((message, index) => {
    const expectedRole = index % 2 ? 'assistant' : 'user';
    const content = typeof message?.content === 'string' ? message.content : '';
    const historyStatus = message?.role === 'assistant'
      ? ASSISTANT_HISTORY_STATUSES.has(message.status)
      : message?.status === 'complete';
    if (!message || typeof message.id !== 'string' || !message.id || message.id.length > 100 || ids.has(message.id)
      || message.role !== expectedRole || !historyStatus
      || !content.trim() && !(message.role === 'user' && message.attachments !== undefined))
      throw new Error('INVALID_REQUEST');
    ids.add(message.id);
    total += content.length;
    const maxContent = message.role === 'assistant' ? MAX_VISIBLE_OUTPUT_CHARS : 50000;
    if (content.length > maxContent || total > MAX_HISTORY_CHARS) throw new Error('CONTEXT_LIMIT');
    const attached = attachmentParts(message, files, textBudget);
    if (message.role === 'assistant') {
      // A picture the app made goes with the next user turn, because only user turns reliably accept pictures.
      if (attached.length) generated = [{ text: '[上一条回复里的图片，由图片工具生成]' }, ...attached];
      return { role: 'model', parts: [{ text: content }] };
    }
    const parts = [...generated, ...attached, ...(content.trim() ? [{ text: content }] : [])];
    generated = [];
    return { role: 'user', parts };
  });
  if (files.size) throw new Error('INVALID_REQUEST');
  const storyRuntime = validateStoryRuntimeRequest(payload.storyRuntime);
  if (storyRuntime?.action && storyRuntime.action !== 'prepare_story') {
    const actionTurn = storyRuntimeActionTurn(storyRuntime.action);
    if (contents.at(-1)?.role === 'model') contents.push({ ...actionTurn, parts: [...generated, ...actionTurn.parts] });
    else if (storyRuntime.action === 'start_writing' && contents.at(-1)?.role === 'user') {
      contents.at(-1).parts.push(...actionTurn.parts);
    } else throw new Error('INVALID_REQUEST');
  }
  if (contents.at(-1)?.role !== 'user') throw new Error('INVALID_REQUEST');
  const config = validateGenerationSettings(payload.settings, authorizedModel);
  if (payload.storyMemory != null) {
    const memory = validateStoryMemory(payload.storyMemory);
    if (hasMeaningfulStoryMemory(memory)) config.systemInstruction = storyMemorySystemInstruction(config.systemInstruction || '', memory);
  }
  const styleReferences = validateStyleReferences(payload.styleReferences);
  const regenerationReason = payload.regenerationReason == null ? null : payload.regenerationReason;
  if (regenerationReason !== null && !isRegenerationReason(regenerationReason)) throw new Error('INVALID_REQUEST');
  const systemInstruction = responseQualitySystemInstruction(config.systemInstruction || '', styleReferences, regenerationReason);
  if (systemInstruction) config.systemInstruction = systemInstruction;
  else delete config.systemInstruction;
  if (storyRuntime) {
    config.systemInstruction = storyRuntimeSystemInstruction(config.systemInstruction || '', storyRuntime);
  }
  if (payload.settings?.webSearch !== 'off' && storyRuntime?.mode !== 'writing') {
    config.tools = GOOGLE_SEARCH_TOOLS.map(tool => ({ googleSearch: { ...tool.googleSearch } }));
  }
  return { model: payload.model, contents, config };
}
function invalidRequest() { throw new Error('INVALID_REQUEST'); }
function validateStyleReferences(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > STYLE_REFERENCE_LIMIT) invalidRequest();
  const ids = new Set();
  let total = 0;
  return value.map(reference => {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)
      || Object.keys(reference).length !== 2 || !Object.hasOwn(reference, 'id') || !Object.hasOwn(reference, 'content')
      || typeof reference.id !== 'string' || !reference.id || reference.id.length > 256 || ids.has(reference.id)
      || typeof reference.content !== 'string' || !reference.content.trim()) invalidRequest();
    ids.add(reference.id);
    total += reference.content.length;
    if (total > STYLE_REFERENCE_TOTAL_CHARACTERS) invalidRequest();
    return { id: reference.id, content: reference.content.trim() };
  });
}
function validNumber(value, limits) {
  return typeof value === 'number' && Number.isFinite(value) && value >= limits.min && value <= limits.max;
}
export function validateGenerationSettings(value, modelOrMetadata) {
  const metadata = typeof modelOrMetadata === 'string' ? modelMetadata(modelOrMetadata) : modelOrMetadata;
  if (!metadata?.capabilities) invalidRequest();
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidRequest();
  const allowedSettingsKeys = new Set(['systemInstruction', 'maxOutputTokens', 'thinkingLevel', 'samplingOverrides', 'safetySettings', 'webSearch']);
  if (Object.keys(value).some(key => !allowedSettingsKeys.has(key))) invalidRequest();
  if ('webSearch' in value && value.webSearch !== 'on' && value.webSearch !== 'off') invalidRequest();
  const config = {};
  if ('systemInstruction' in value) {
    if (typeof value.systemInstruction !== 'string' || value.systemInstruction.length > MAX_SYSTEM_INSTRUCTION_LENGTH) invalidRequest();
    if (value.systemInstruction.trim()) config.systemInstruction = value.systemInstruction;
  }
  if ('maxOutputTokens' in value && value.maxOutputTokens !== null) {
    if (!Number.isInteger(metadata.capabilities.outputTokenLimit) || metadata.capabilities.outputTokenLimit < 1) invalidRequest();
    const modelLimit = Math.min(MAX_OUTPUT_TOKENS_LIMIT, metadata.capabilities.outputTokenLimit);
    if (!Number.isInteger(value.maxOutputTokens) || value.maxOutputTokens < 1 || value.maxOutputTokens > modelLimit) invalidRequest();
    config.maxOutputTokens = value.maxOutputTokens;
  }
  if ('thinkingLevel' in value && value.thinkingLevel !== 'default') {
    if (!THINKING_LEVELS.includes(value.thinkingLevel)) invalidRequest();
    if (!metadata.capabilities.thinkingLevels.includes(value.thinkingLevel)) invalidRequest();
    config.thinkingConfig = { thinkingLevel: value.thinkingLevel.toUpperCase() };
  }
  if ('samplingOverrides' in value) {
    const sampling = value.samplingOverrides;
    if (!sampling || typeof sampling !== 'object' || Array.isArray(sampling) || typeof sampling.enabled !== 'boolean') invalidRequest();
    const allowedSamplingKeys = new Set(['enabled', 'temperature', 'topP', 'topK']);
    if (Object.keys(sampling).some(key => !allowedSamplingKeys.has(key))) invalidRequest();
    if ('temperature' in sampling && !validNumber(sampling.temperature, SAMPLING_LIMITS.temperature)) invalidRequest();
    if ('topP' in sampling && !validNumber(sampling.topP, SAMPLING_LIMITS.topP)) invalidRequest();
    if ('topK' in sampling && (!Number.isInteger(sampling.topK) || !validNumber(sampling.topK, SAMPLING_LIMITS.topK))) invalidRequest();
    if (sampling.enabled) {
      if (metadata.capabilities.samplingOverrides !== true) invalidRequest();
      if (!Object.hasOwn(sampling, 'temperature') || !Object.hasOwn(sampling, 'topP')) invalidRequest();
      if (typeof metadata.capabilities.maxTemperature === 'number' && sampling.temperature > metadata.capabilities.maxTemperature) invalidRequest();
      config.temperature = sampling.temperature;
      config.topP = sampling.topP;
      if (Object.hasOwn(sampling, 'topK')) {
        if (!metadata.capabilities.topK) invalidRequest();
        config.topK = sampling.topK;
      }
    }
  }
  if ('safetySettings' in value) {
    const safety = value.safetySettings;
    if (!safety || typeof safety !== 'object' || Array.isArray(safety) || !SAFETY_MODES.includes(safety.mode)) invalidRequest();
    const allowedKeys = new Set(['mode', ...SAFETY_CATEGORIES.map(({ key }) => key)]);
    if (Object.keys(safety).some(key => !allowedKeys.has(key))) invalidRequest();
    for (const { key } of SAFETY_CATEGORIES) {
      if (key in safety && !SAFETY_THRESHOLDS.includes(safety[key])) invalidRequest();
    }
    if (safety.mode === 'custom') {
      if (!metadata.capabilities.safetySettings) invalidRequest();
      if (SAFETY_CATEGORIES.some(({ key }) => !SAFETY_THRESHOLDS.includes(safety[key]))) invalidRequest();
      config.safetySettings = SAFETY_CATEGORIES.map(({ key, category }) => ({ category, threshold: safety[key] }));
    }
  }
  return config;
}

const SAFETY_LABELS = Object.freeze(Object.fromEntries(SAFETY_CATEGORIES.map(({ category, label }) => [category, label])));
const SAFETY_PROBABILITIES = new Set(['NEGLIGIBLE', 'LOW', 'MEDIUM', 'HIGH']);
function safetyBlockedFeedback(chunk) {
  const candidate = chunk?.candidates?.[0];
  if (!chunk?.promptFeedback?.blockReason && candidate?.finishReason !== 'SAFETY') return null;
  const ratings = candidate?.safetyRatings || chunk?.promptFeedback?.safetyRatings || [];
  const rating = ratings.find(item => item?.blocked && SAFETY_LABELS[item.category])
    || ratings.find(item => SAFETY_LABELS[item?.category] && SAFETY_PROBABILITIES.has(item?.probability));
  const detail = rating && SAFETY_PROBABILITIES.has(rating.probability)
    ? ` Category: ${SAFETY_LABELS[rating.category]}. Probability: ${rating.probability}.` : '';
  return ERROR_TEXT.SAFETY_BLOCKED + detail;
}
async function readBody(request, maxBytes, tooLarge) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('INVALID_REQUEST');
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error(tooLarge); }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { reader.releaseLock(); }
}
export async function readPayload(request, maxBytes = MAX_BODY_BYTES) {
  return JSON.parse(new TextDecoder().decode(await readBody(request, maxBytes, 'CONTEXT_LIMIT')));
}
/** A chat with files arrives as multipart: the usual JSON in "payload", and each file as its own raw part. */
async function readChatRequest(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.startsWith('multipart/form-data')) return { payload: await readPayload(request), files: new Map() };
  const body = await readBody(request, MAX_ATTACHMENT_BODY_BYTES, 'FILE_TOO_LARGE');
  const form = await new Response(body, { headers: { 'Content-Type': contentType } }).formData();
  const files = new Map();
  let json = null;
  for (const [name, value] of form) {
    if (name === 'payload' && json === null && typeof value === 'string') json = value;
    else if (typeof value === 'string' || files.has(name)) throw new Error('INVALID_REQUEST');
    else files.set(name, new Uint8Array(await value.arrayBuffer()));
  }
  if (json === null) throw new Error('INVALID_REQUEST');
  if (Buffer.byteLength(json) > MAX_BODY_BYTES) throw new Error('CONTEXT_LIMIT');
  return { payload: JSON.parse(json), files };
}
// Server-only SDK; no caller-controlled endpoint, credentials or SDK settings.
export async function googleStream(apiKey, params, signal) {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });
  return ai.models.generateContentStream({
    ...params, config: { ...params.config, abortSignal: signal },
  });
}
// Injectable transport is only for unit tests; requests cannot select a mock.
export async function handleChat(request, env, transport = googleStream, timeoutMs = 120000, catalogOptions = {}) {
  if (request.method !== 'POST') return jsonError('INVALID_REQUEST', 405);
  const origin = request.headers.get('origin');
  if ((origin && origin !== new URL(request.url).origin) || request.headers.get('sec-fetch-site') === 'cross-site')
    return jsonError('INVALID_REQUEST', 403);
  if (!/^(?:application\/json|multipart\/form-data)/.test(request.headers.get('content-type') || '')) return jsonError('INVALID_REQUEST', 415);
  let payload, files;
  try {
    ({ payload, files } = await readChatRequest(request));
    if (!isPersistableModelId(payload?.model)) throw new Error('INVALID_REQUEST');
  }
  catch (error) { return requestError(error); }
  let params, authorizedModel = modelMetadata(payload.model);
  let channel;
  try { channel = requestApiChannel(payload.apiChannel); }
  catch (error) {
    if (error instanceof InvalidApiChannelError) return jsonError('INVALID_REQUEST', 400);
    return jsonError('INVALID_REQUEST', 400);
  }
  const vertex = channel === 'vertex';
  try {
    if (authorizedModel) params = validatePayload(payload, authorizedModel, files);
    else if (vertex) return jsonError('MODEL_UNAVAILABLE', 502);
    else if (!env.GEMINI_API_KEY?.trim()) return jsonError('INVALID_REQUEST', 400);
  } catch (error) { return requestError(error); }
  if (vertex) {
    if (!authorizedModel) return jsonError('MODEL_UNAVAILABLE', 502);
    const vertexConfig = readVertexConfig(env);
    if (!vertexConfig.ok) return jsonError('VERTEX_CONFIG', 503);
  } else if (!env.GEMINI_API_KEY?.trim()) return jsonError('KEY_MISSING', 503);
  try {
    if (!vertex) {
      authorizedModel ||= await trustedModelMetadata(payload.model, env.GEMINI_API_KEY, catalogOptions);
      if (!authorizedModel) return jsonError('MODEL_UNAVAILABLE', 502);
      params ||= validatePayload(payload, authorizedModel, files);
    }
  } catch (error) {
    if (error.message === 'INVALID_REQUEST' || Object.hasOwn(REQUEST_ERRORS, error.message)) return requestError(error);
    return jsonError('MODEL_UNAVAILABLE', 502);
  }
  const abort = new AbortController();
  let timedOut = false, cancelled = false;
  const onDisconnect = () => { cancelled = true; abort.abort(); };
  request.signal.addEventListener('abort', onDisconnect, { once: true });
  if (request.signal.aborted) onDisconnect();
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, timeoutMs);
  const cleanup = () => { clearTimeout(timer); request.signal.removeEventListener('abort', onDisconnect); };
  const encoder = new TextEncoder();
  const source = new ReadableStream({
    start(controller) {
      const emit = event => { if (!cancelled) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); };
      void (async () => {
        let textLength = 0, finishReason, grounding = null, outputCapped = false;
        const emitDone = (reason) => emit({
          type: 'done',
          notice: reason === 'max_tokens' ? ERROR_TEXT.TRUNCATED : null,
          completionReason: reason,
          ...(publicGrounding(grounding) || {}),
        });
        try {
          abort.signal.throwIfAborted();
          emit({ type: 'start' });
          const iterator = vertex
            ? await vertexChatStream(env, params, abort.signal, catalogOptions.vertex)
            : await transport(env.GEMINI_API_KEY, params, abort.signal);
          try {
            for await (const chunk of iterator) {
              if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
              const safetyMessage = safetyBlockedFeedback(chunk);
              if (safetyMessage) throw { code: 'SAFETY_BLOCKED', message: safetyMessage };
              grounding = preferGroundingMetadata(grounding, groundingMetadataFromChunk(chunk));
              finishReason = chunk.candidates?.[0]?.finishReason || finishReason;
              const delta = chunk.text;
              if (typeof delta === 'string' && delta) {
                const room = MAX_VISIBLE_OUTPUT_CHARS - textLength;
                const piece = clipVisibleText(delta, room);
                if (piece) {
                  textLength += piece.length;
                  emit({ type: 'delta', text: piece });
                }
                if (piece.length < delta.length) outputCapped = true;
              }
              if (outputCapped) {
                abort.abort();
                break;
              }
            }
          } catch (error) {
            if (!outputCapped) throw error;
          }
          if (outputCapped) {
            if (textLength > 0) emitDone('max_tokens');
            else emit({ type: 'error', code: 'OUTPUT_LIMIT', message: ERROR_TEXT.OUTPUT_LIMIT });
          } else if (finishReason === 'MAX_TOKENS' && !textLength) {
            emit({ type: 'error', code: 'OUTPUT_LIMIT', message: ERROR_TEXT.OUTPUT_LIMIT });
          } else {
            if (finishReason === 'SAFETY') throw { code: 'SAFETY_BLOCKED', message: ERROR_TEXT.SAFETY_BLOCKED };
            if (finishReason && !['STOP', 'MAX_TOKENS'].includes(finishReason)) throw { code: 'BLOCKED' };
            if (!textLength) throw { code: 'BLOCKED' };
            emitDone(finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'complete');
          }
        } catch (error) {
          let code = timedOut ? 'TIMEOUT' : ['BLOCKED', 'SAFETY_BLOCKED', 'CONTEXT_LIMIT', 'OUTPUT_LIMIT', 'VERTEX_CONFIG', 'VERTEX_AUTH', 'TIMEOUT'].includes(error?.code) ? error.code : classifyError(error)[0];
          if (code === 'INVALID_REQUEST' && files.size) code = 'FILE_REJECTED';
          const safeMessage = code === 'SAFETY_BLOCKED' && error?.message?.startsWith(ERROR_TEXT.SAFETY_BLOCKED)
            ? error.message : ERROR_TEXT[code];
          if (!cancelled) emit({ type: 'error', code, message: safeMessage });
        } finally {
          cleanup();
          try { controller.close(); } catch { /* A cancelled reader is already closed. */ }
        }
      })();
    },
    cancel() { cancelled = true; abort.abort(); cleanup(); },
  });
  const stream = source.pipeThrough(new TransformStream());
  return new Response(stream, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  } });
}
