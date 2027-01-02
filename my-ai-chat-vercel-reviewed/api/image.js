import { handleImage } from '../server/image.js';

// Vercel passes the project's OIDC token in a request header. The two variables are optional fallbacks.
export default {
  fetch(request) {
    return handleImage(request, {
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY,
      VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
    });
  },
};
