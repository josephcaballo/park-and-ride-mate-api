export interface Env { TFNSW_API_KEY: string }

const UPSTREAM = 'https://api.transport.nsw.gov.au';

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
      if (!/^\d{1,6}$/.test(facility) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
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