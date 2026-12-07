import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const env: Env = { TFNSW_API_KEY: "test-key" };
const BASE = "https://example.com";

async function call(path: string, method = "GET") {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new Request(BASE + path, { method }), env, ctx as ExecutionContext);
	await waitOnExecutionContext(ctx); // let the cache write finish
	return response;
}

// YYYY-MM-DD for `n` days before today (UTC). Negative n is in the future.
function daysAgo(n: number) {
	return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

function mockUpstream(body = "[]", status = 200) {
	return vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => new Response(body, { status, headers: { "Content-Type": "application/json" } }));
}

afterEach(() => vi.restoreAllMocks());

describe("routing and validation", () => {
	it("rejects non-GET methods with 405", async () => {
		const upstream = mockUpstream();
		expect((await call("/v1/carpark/full-list", "POST")).status).toBe(405);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("returns 404 for unknown paths", async () => {
		const upstream = mockUpstream();
		expect((await call("/v1/other")).status).toBe(404);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		["missing params", "/v1/carpark/history"],
		["non-numeric facility", "/v1/carpark/history?facility=abc&eventdate=2026-01-01"],
		["facility too long", "/v1/carpark/history?facility=1234567&eventdate=2026-01-01"],
		["bad date format", "/v1/carpark/history?facility=486&eventdate=01-01-2026"],
		["impossible calendar date", "/v1/carpark/history?facility=486&eventdate=2026-02-31"],
		["date older than 365 days", `/v1/carpark/history?facility=486&eventdate=${daysAgo(366)}`],
		["date more than a day ahead", `/v1/carpark/history?facility=486&eventdate=${daysAgo(-2)}`],
	])("returns 400 for history with %s", async (_name, path) => {
		const upstream = mockUpstream();
		expect((await call(path)).status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe("full-list", () => {
	it("proxies upstream with the API key and caches for 60s", async () => {
		const upstream = mockUpstream('[{"facility_id":"486"}]');
		const response = await call("/v1/carpark/full-list");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('[{"facility_id":"486"}]');
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");

		const [url, init] = upstream.mock.calls[0] as [URL, RequestInit];
		expect(String(url)).toBe("https://api.transport.nsw.gov.au/v1/carpark/full-list");
		expect((init.headers as Record<string, string>).Authorization).toBe("apikey test-key");
	});

	it("serves repeat requests from cache without calling upstream", async () => {
		const upstream = mockUpstream();
		await call("/v1/carpark/full-list");
		upstream.mockClear();
		const second = await call("/v1/carpark/full-list");
		expect(second.status).toBe(200);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe("history date range", () => {
	it.each([
		["today", 0],
		["tomorrow (Sydney is ahead of UTC)", -1],
		["365 days ago (oldest allowed)", 365],
	])("accepts %s", async (_name, n) => {
		mockUpstream();
		expect((await call(`/v1/carpark/history?facility=11&eventdate=${daysAgo(n)}`)).status).toBe(200);
	});
});

describe("history", () => {
	it("forwards only facility and eventdate", async () => {
		const upstream = mockUpstream("[]");
		const response = await call(`/v1/carpark/history?facility=486&eventdate=${daysAgo(1)}&junk=1`);

		expect(response.status).toBe(200);
		const [url] = upstream.mock.calls[0] as [URL];
		expect(url.pathname).toBe("/v1/carpark/history");
		expect(url.searchParams.get("facility")).toBe("486");
		expect(url.searchParams.get("eventdate")).toBe(daysAgo(1));
		expect(url.searchParams.has("junk")).toBe(false);
	});
});

describe("how long history is kept", () => {
	// 14:00 on Monday 7 December 2026 in Sydney (UTC+11), which is 03:00 UTC.
	const NOW = "2026-12-07T03:00:00Z";
	const history = (date: string) => `/v1/carpark/history?facility=486&eventdate=${date}`;
	const maxAge = async (date: string) => (await call(history(date))).headers.get("Cache-Control");

	afterEach(() => vi.useRealTimers());

	it("keeps a day that has ended in Sydney for a day", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
		mockUpstream();
		expect(await maxAge("2026-12-06")).toBe("public, max-age=86400");
		expect(await maxAge("2026-11-30")).toBe("public, max-age=86400");
	});

	it("keeps today, which is still going on, for 10 minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
		mockUpstream();
		expect(await maxAge("2026-12-07")).toBe("public, max-age=600");
	});

	it("keeps tomorrow, which Sydney can reach before UTC does, for 10 minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
		mockUpstream();
		expect(await maxAge("2026-12-08")).toBe("public, max-age=600");
	});

	it("decides by the date in Sydney, not in UTC", async () => {
		// 23:30 UTC on 6 December is 10:30 on 7 December in Sydney, so the 6th has ended.
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-06T23:30:00Z") });
		mockUpstream();
		expect(await maxAge("2026-12-06")).toBe("public, max-age=86400");
		expect(await maxAge("2026-12-07")).toBe("public, max-age=600");
	});

	it("waits 2 hours after a day ends, in case the service reports it in part", async () => {
		// 00:30 on 7 December in Sydney (UTC+11) is 13:30 UTC on the 6th: the 6th ended half an hour ago.
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-06T13:30:00Z") });
		mockUpstream();
		// Car parks of their own (488, 489): the other tests have cached the days of 486.
		const day = (facility: number) => `/v1/carpark/history?facility=${facility}&eventdate=2026-12-06`;
		expect((await call(day(488))).headers.get("Cache-Control")).toBe("public, max-age=600");

		// At 02:00 it has settled.
		vi.setSystemTime(new Date("2026-12-06T15:00:00Z"));
		expect((await call(day(489))).headers.get("Cache-Control")).toBe("public, max-age=86400");
	});

	it("serves a finished day from cache without asking TfNSW again", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
		// A car park of its own: the other tests have cached the days of 486.
		const path = "/v1/carpark/history?facility=999&eventdate=2026-12-06";
		const upstream = mockUpstream('[{"MessageDate":"2026-12-06T08:00:00"}]');
		await call(path);
		upstream.mockClear();
		const again = await call(path);
		expect(await again.text()).toBe('[{"MessageDate":"2026-12-06T08:00:00"}]');
		expect(upstream).not.toHaveBeenCalled();
	});

	it("does not pass TfNSW's cookies on, or keep them for the next user", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response("[]", {
					headers: [
						["Content-Type", "application/json"],
						["Set-Cookie", "AWSALB=abc; Path=/"],
						["Set-Cookie", "AWSALBCORS=abc; Path=/; SameSite=None; Secure"],
					],
				}),
		);
		const first = await call(history("2026-12-06"));
		expect(first.headers.get("Set-Cookie")).toBeNull();
		const second = await call(history("2026-12-06")); // from the cache
		expect(second.headers.get("Set-Cookie")).toBeNull();
		const list = await call("/v1/carpark/full-list");
		expect(list.headers.get("Set-Cookie")).toBeNull();
	});
});

describe("upstream errors", () => {
	it("passes through upstream failures without caching them", async () => {
		const upstream = mockUpstream('{"error":"unauthorized"}', 401);
		const first = await call(`/v1/carpark/history?facility=7&eventdate=${daysAgo(2)}`);
		expect(first.status).toBe(401);
		expect(first.headers.get("Cache-Control")).toBeNull();

		await call(`/v1/carpark/history?facility=7&eventdate=${daysAgo(2)}`);
		expect(upstream).toHaveBeenCalledTimes(2); // not cached
	});
});
