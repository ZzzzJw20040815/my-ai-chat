import { fromAnotherSite, GATEWAY_URL, gatewayToken } from './gateway.js';

const HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const unavailable = (code, status) => Response.json({ error: { code } }, { status, headers: HEADERS });

/** Dollars and cents, rounded down so the page never shows more than is there. Null when the value is not an amount. */
export function balanceText(value) {
  if (typeof value !== 'string' || !/^-?\d{1,12}(\.\d+)?$/.test(value)) return null;
  if (value.startsWith('-')) return '0.00';
  const [dollars, cents = ''] = value.split('.');
  return `${Number(dollars)}.${cents.slice(0, 2).padEnd(2, '0')}`;
}

/** Only the balance leaves the server. Lifetime spend and everything else about the account stays here. */
export async function handleCredits(request, env, fetchImpl = fetch, timeoutMs = 8000) {
  if (request.method !== 'GET') return unavailable('INVALID_REQUEST', 405);
  if (fromAnotherSite(request)) return unavailable('INVALID_REQUEST', 403);
  const token = gatewayToken(request, env);
  if (!token) return unavailable('GATEWAY_AUTH', 503);
  try {
    const response = await fetchImpl(GATEWAY_URL + '/credits', {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    const balance = response.ok ? balanceText((await response.json())?.balance) : null;
    if (balance === null) {
      console.error('[GatewayCredits]', { status: response.status });
      return unavailable('CREDITS_UNAVAILABLE', 502);
    }
    return Response.json({ balance }, { headers: HEADERS });
  } catch { return unavailable('CREDITS_UNAVAILABLE', 502); }
}
