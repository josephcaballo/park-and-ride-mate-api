# park-and-ride-mate-api

A small Cloudflare Worker that proxies the [Transport for NSW Car Park API](https://opendata.transport.nsw.gov.au/) for the Park & Ride Mate app.

It exists to:

- keep the TfNSW API key out of the mobile app (the key lives only in the Worker),
- cache replies at the edge so many users share one upstream call,
- expose only the two endpoints the app needs.

Responses are TfNSW's JSON passed through unchanged. See the TfNSW docs for the response format.

**Base URL:** `https://park-and-ride-mate-api.caballo-josepheu.workers.dev`

## Endpoints

Only `GET` is supported.

### `GET /v1/carpark/full-list`

Current status of all car parks. No parameters. Cached for 60 seconds.

```
curl https://park-and-ride-mate-api.caballo-josepheu.workers.dev/v1/carpark/full-list
```

### `GET /v1/carpark/history`

Occupancy history for one facility on one day. A day that has ended in Sydney (its date is before today's date in Sydney, and at least 2 hours have passed since midnight, in case the service reports it in part) is complete and never changes, so it is cached for 24 hours; today, and tomorrow (which Sydney can reach before UTC does), are cached for 600 seconds.

| Param       | Format       | Notes                                                                 |
| ----------- | ------------ | --------------------------------------------------------------------- |
| `facility`  | 1–6 digits   | Facility ID, e.g. `486`                                               |
| `eventdate` | `YYYY-MM-DD` | A real date from 365 days ago up to tomorrow (UTC). Tomorrow is allowed because Sydney is ahead of UTC. |

Other query params are ignored and not forwarded.

```
curl "https://park-and-ride-mate-api.caballo-josepheu.workers.dev/v1/carpark/history?facility=486&eventdate=2026-12-05"
```

## Errors

| Status | When                                                                 |
| ------ | -------------------------------------------------------------------- |
| 400    | `history` has a missing or invalid `facility` or `eventdate`, or the date is outside the allowed range |
| 404    | Any other path                                                       |
| 405    | Any method other than `GET`                                          |
| other  | Upstream TfNSW errors (e.g. 401, 5xx) are passed through and not cached |

TfNSW's `Set-Cookie` headers (a load balancer cookie) are removed from replies, so they are never passed on or kept in the cache.

## Development

```
npm install
npm run dev     # http://localhost:8787
npm test
npm run deploy
```

The TfNSW API key is read from `env.TFNSW_API_KEY`.

- **Local:** put it in `.dev.vars` (gitignored), then restart `npm run dev`:
  ```
  TFNSW_API_KEY=your_key_here
  ```
  Use the raw key. The Worker adds the `apikey ` prefix itself.
- **Deployed:** `npx wrangler secret put TFNSW_API_KEY`

## Notes

- `history` is the endpoint to protect: each distinct `facility` and `eventdate` is a separate cache entry that can call TfNSW. The date window bounds how many exist; add a Cloudflare rate limiting rule on `/v1/carpark/history` to limit how fast they can be requested.
- The Worker is public and sends `Access-Control-Allow-Origin: *` (from upstream).
