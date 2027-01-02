import { handleCredits } from '../server/credits.js';

export default {
  fetch(request) {
    return handleCredits(request, {
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
      VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
    });
  },
};
