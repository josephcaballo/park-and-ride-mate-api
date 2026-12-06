export interface Env { TFNSW_API_KEY: string }

const UPSTREAM = 'https://api.transport.nsw.gov.au';
const MAX_HISTORY_DAYS = 365; // oldest history date accepted; bounds the number of cacheable requests
const DAY_MS = 86_400_000;

// True for a real calendar date (YYYY-MM-DD) from MAX_HISTORY_DAYS ago up to tomorrow (UTC), which covers Sydney being ahead of UTC.
function isAllowedDate(date: string, now = Date.now()): boolean {
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return false; // rejects 2026-02-31
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return ms >= today - MAX_HISTORY_DAYS * DAY_MS && ms <= today + DAY_MS;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    const url = new URL(request.url);
    const upstream = new URL(url.pathname, UPSTREAM);
    let seconds: number; // how long a reply is reused

    if (url.pathname === '/v1/carpark/full-list') {
      seconds = 60;
    } else if (url.pathname === '/v1/carpark/history') {
      const facility = url.searchParams.get('facility') ?? '';
      const date = url.searchParams.get('eventdate') ?? '';
      if (!/^\d{1,6}$/.test(facility) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isAllowedDate(date)) {
        return new Response('Bad request', { status: 400 });
      }
      upstream.search = new URLSearchParams({ facility, eventdate: date }).toString();
      seconds = 600;
    } else {
      return new Response('Not found', { status: 404 }); // only these two endpoints
    }

    // One TfNSW request serves everyone for `seconds`.
    const key = new Request(new URL(upstream.pathname + upstream.search, url.origin));
    const cached = await caches.default.match(key);
    if (cached) return cached;

    const reply = await fetch(upstream, {
      headers: { Authorization: `apikey ${env.TFNSW_API_KEY}`, Accept: 'application/json' },
    });
    const response = new Response(reply.body, reply);
    if (reply.ok) {
      response.headers.set('Cache-Control', `public, max-age=${seconds}`);
      ctx.waitUntil(caches.default.put(key, response.clone()));
    }
    return response;
  },
};