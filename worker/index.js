const APP_ORIGIN = 'http://127.0.0.1:8787';

/**
 * Public entrance to the app. Forwards requests from the people in ALLOWED_EMAILS
 * (comma-separated secret), as identified by Cloudflare Access, to the home machine over Workers VPC.
 * Names the person in X-Viewer-Email, which decides what the app shows them.
 * Refuses everyone while Access or the secret is missing.
 */
export default {
  async fetch(request, env, ctx) {
    const identity = await ctx.access?.getIdentity();
    if (!isAllowed(identity?.email, env.ALLOWED_EMAILS)) return new Response('Нет доступа', { status: 403 });

    const url = new URL(request.url);
    if (isCrossSiteWrite(request, url.origin)) return new Response('Нет доступа', { status: 403 });

    try {
      const forwarded = new Request(APP_ORIGIN + url.pathname + url.search, request);
      forwarded.headers.set('X-Viewer-Email', identity.email);
      return await env.APP.fetch(forwarded);
    } catch {
      return Response.json({ error: 'offline', message: 'Компьютер с сайтом сейчас недоступен. Попробуйте позже.' }, { status: 502 });
    }
  },
};

function isAllowed(email, allowedEmails = '') {
  return Boolean(email) && allowedEmails.toLowerCase().split(',').map((s) => s.trim()).includes(email.toLowerCase());
}

/** Stops other websites from posting to the app with a visitor's login cookie. */
function isCrossSiteWrite(request, origin) {
  return !['GET', 'HEAD'].includes(request.method) && request.headers.get('Origin') !== origin;
}
