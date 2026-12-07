export interface Env { TFNSW_API_KEY: string }

const UPSTREAM = 'https://api.transport.nsw.gov.au';
const MAX_HISTORY_DAYS = 365; // oldest history date accepted; bounds the number of cacheable requests
const DAY_MS = 86_400_000;

// How long a reply is reused. A day of history changes while it is going on, then never again, so a finished day keeps for a day.
const FULL_LIST_SECONDS = 60;
const HISTORY_SECONDS = 600; // today, and tomorrow (Sydney is ahead of UTC)
const FINISHED_DAY_SECONDS = 86_400;

// The date in Sydney (YYYY-MM-DD), where the readings are from.
function sydneyDate(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(now);
}

// A day just ended may be reported in part by a slow service, so it is taken as finished only this long after it ends.
const SETTLE_MS = 2 * 3_600_000;

// True once the day has ended in Sydney, and the service has had time to report all of it.
function isFinishedDay(date: string, now = Date.now()): boolean {
  return date < sydneyDate(now - SETTLE_MS); // both are YYYY-MM-DD, so this orders them by date
}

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
      seconds = FULL_LIST_SECONDS;
    } else if (url.pathname === '/v1/carpark/history') {
      const facility = url.searchParams.get('facility') ?? '';
      const date = url.searchParams.get('eventdate') ?? '';
      if (!/^\d{1,6}$/.test(facility) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isAllowedDate(date)) {
        return new Response('Bad request', { status: 400 });
      }
      upstream.search = new URLSearchParams({ facility, eventdate: date }).toString();
      seconds = isFinishedDay(date) ? FINISHED_DAY_SECONDS : HISTORY_SECONDS;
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
      // TfNSW's load balancer cookie is of no use to the app, and must not be handed to every user from the cache.
      response.headers.delete('Set-Cookie');
      response.headers.set('Cache-Control', `public, max-age=${seconds}`);
      ctx.waitUntil(caches.default.put(key, response.clone()));
    }
    return response;
  },
};