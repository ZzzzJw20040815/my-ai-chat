export const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1';

// Vercel adds the project's own short-lived token to each request, so no key has to be stored.
export function gatewayToken(request, env) {
  return env.AI_GATEWAY_API_KEY?.trim() || request.headers.get('x-vercel-oidc-token') || env.VERCEL_OIDC_TOKEN || null;
}

export function fromAnotherSite(request) {
  const origin = request.headers.get('origin');
  return (!!origin && origin !== new URL(request.url).origin) || request.headers.get('sec-fetch-site') === 'cross-site';
}
