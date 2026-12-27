import type { EventStore } from "@hobo/core";
import { first } from "@hobo/core/total-access";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createVercelClient,
	selectIacProvider,
	type VercelFetch,
	type VercelFetchResponse,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";

// Request-formation + provider-selection + fallback tests for the REAL Vercel
// deploy path. NO network: `fetch` is injected/mocked throughout. The live call
// activates only when a real `VERCEL_TOKEN` reaches the client and is NOT
// exercised here — this file proves the request SHAPE (grounded in Vercel's
// Create Deployment API, POST /v13/deployments), the outputs mapping, and the
// env-gated selection with the in-memory fallback intact.

interface RecordedCall {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
}

// A mocked `VercelFetch` that records the outbound request and returns a canned
// Create-Deployment success body. No socket is opened.
function mockFetch(responseBody: JsonObject, status = 200) {
	const calls: RecordedCall[] = [];
	const fetch: VercelFetch = async (url, init) => {
		calls.push({
			url,
			method: init.method,
			headers: init.headers,
			body: init.body ?? "",
		});
		const response: VercelFetchResponse = {
			ok: status >= 200 && status < 300,
			status,
			async text() {
				return JSON.stringify(responseBody);
			},
			async json() {
				return responseBody;
			},
		};
		return response;
	};
	return { fetch, calls };
}

describe("confirmed cleanup", () => {
	it("rejects a successful DELETE followed by a still-present deployment", async () => {
		const fx = mockFetch({ id: "dpl_pinned", url: "pinned.vercel.app" });
		const client = createVercelClient({
			token: "fixture-token",
			fetch: fx.fetch,
			teamId: "team_pinned",
		});
		await expect(client.deleteDeployment("dpl_pinned")).rejects.toThrow(
			"unconfirmed",
		);
		expect(fx.calls.map((call) => call.method)).toEqual(["DELETE", "GET"]);
		expect(
			fx.calls.every((call) =>
				call.url.includes("dpl_pinned?teamId=team_pinned"),
			),
		).toBe(true);
	});
});

describe("createVercelClient.createDeployment (mocked fetch, no network)", () => {
	it("POSTs to /v13/deployments with Bearer auth, the artifact file payload, and target", async () => {
		const { fetch, calls } = mockFetch({
			id: "dpl_test123",
			url: "hobo-hello-bindle-abc.vercel.app",
			readyState: "QUEUED",
		});
		const client = createVercelClient({ token: "tok_secret", fetch });

		const indexHtml = Buffer.from("<h1>hello</h1>");
		const files = [
			{
				file: "index.html",
				data: indexHtml.toString("base64"),
				encoding: "base64" as const,
			},
		];

		const result = await client.createDeployment({
			name: "hobo-hello-bindle",
			files,
			target: "production",
		});

		expect(calls.length).toBe(1);
		const call = first(calls);
		// Correct endpoint + method (Vercel Create Deployment).
		expect(call.url).toBe("https://api.vercel.com/v13/deployments");
		expect(call.method).toBe("POST");
		// Auth header shape.
		expect(call.headers.Authorization).toBe("Bearer tok_secret");
		expect(call.headers["Content-Type"]).toBe("application/json");

		// SAFETY: assertion required at this I/O or test boundary.
		const sent = JSON.parse(call.body) as {
			name: string;
			project: string;
			target: string;
			projectSettings: JsonObject;
			files: Array<{ file: string; data: string; encoding: string }>;
		};
		expect(sent.name).toBe("hobo-hello-bindle");
		expect(sent.project).toBe("hobo-hello-bindle");
		expect(sent.target).toBe("production");
		expect(sent.projectSettings).toEqual({ framework: null });
		// The files payload carries the exact artifact bytes, base64-encoded.
		expect(sent.files).toHaveLength(1);
		expect(first(sent.files).file).toBe("index.html");
		expect(first(sent.files).encoding).toBe("base64");
		expect(
			Buffer.from(first(sent.files).data, "base64").toString("utf-8"),
		).toBe(indexHtml.toString("utf-8"));

		// Response parsing: URL normalized to include the scheme; id surfaced.
		expect(result.url).toBe("https://hobo-hello-bindle-abc.vercel.app");
		expect(result.id).toBe("dpl_test123");
		expect(result.readyState).toBe("QUEUED");
	});

	it("passes teamId as a query parameter and throws on a non-2xx response", async () => {
		const okCall = mockFetch({ id: "dpl_1", url: "x.vercel.app" });
		const client = createVercelClient({
			token: "t",
			fetch: okCall.fetch,
			teamId: "team_42",
		});
		await client.createDeployment({ name: "n", files: [] });
		expect(first(okCall.calls).url).toBe(
			"https://api.vercel.com/v13/deployments?teamId=team_42",
		);

		const bad = mockFetch({ error: { message: "forbidden" } }, 403);
		const failClient = createVercelClient({ token: "t", fetch: bad.fetch });
		await expect(
			failClient.createDeployment({ name: "n", files: [] }),
		).rejects.toThrow(/HTTP 403/);
	});
});

describe("selectIacProvider env-gated selection (fallback intact)", () => {
	// Construction of the Pulumi-backed provider does not touch the store/providers
	// (it reads them lazily on apply), so a light stand-in suffices for a
	// selection-only assertion.
	const pulumiDeps = {
		// SAFETY: assertion required at this I/O or test boundary.
		store: {} as EventStore,
		providers: [],
	};
	const { fetch } = mockFetch({ id: "d", url: "d.vercel.app" });

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("ignores a real VERCEL_TOKEN in the process environment: secrets come from the store", () => {
		vi.stubEnv("VERCEL_TOKEN", "tok_from_env");
		const provider = selectIacProvider({ ...pulumiDeps, vercelFetch: fetch });
		expect(provider.id).toMatch(/^pulumi-backed:/);
	});

	it("keeps an OpenSesame surrogate in the process environment: only its proxy redeems it", () => {
		vi.stubEnv("VERCEL_TOKEN", `osr_${"0".repeat(32)}`);
		const provider = selectIacProvider({ ...pulumiDeps, vercelFetch: fetch });
		expect(provider.id).toMatch(/^resolver-backed:/);
	});

	it("falls back to the in-memory Pulumi-backed provider when VERCEL_TOKEN is absent", () => {
		vi.stubEnv("VERCEL_TOKEN", undefined);
		const provider = selectIacProvider(pulumiDeps);
		expect(provider.id).toMatch(/^pulumi-backed:/);
	});

	it("also selects via an injected env snapshot (no global mutation)", () => {
		const vercel = selectIacProvider({
			...pulumiDeps,
			env: { VERCEL_TOKEN: "tok_injected" },
			vercelFetch: fetch,
		});
		expect(vercel.id).toMatch(/^resolver-backed:/);
		const pulumi = selectIacProvider({ ...pulumiDeps, env: {} });
		expect(pulumi.id).toMatch(/^pulumi-backed:/);
	});

	it("a Pulumi adapter override forces the Pulumi lane even with VERCEL_TOKEN set", () => {
		const provider = selectIacProvider({
			...pulumiDeps,
			env: { VERCEL_TOKEN: "tok" },
			adapter: {
				id: "spy",
				async preview() {
					return { changes: [], dirty: false };
				},
				async apply() {
					return { resources: {} };
				},
				async destroy() {
					return null;
				},
				async refresh() {
					return { drifted: false };
				},
			},
		});
		expect(provider.id).toMatch(/^pulumi-backed:/);
	});
});
