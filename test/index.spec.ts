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
	it("forwards only facility and eventdate, and caches for 600s", async () => {
		const upstream = mockUpstream("[]");
		const response = await call(`/v1/carpark/history?facility=486&eventdate=${daysAgo(1)}&junk=1`);

		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=600");
		const [url] = upstream.mock.calls[0] as [URL];
		expect(url.pathname).toBe("/v1/carpark/history");
		expect(url.searchParams.get("facility")).toBe("486");
		expect(url.searchParams.get("eventdate")).toBe(daysAgo(1));
		expect(url.searchParams.has("junk")).toBe(false);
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
