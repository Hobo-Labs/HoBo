import { mkdtemp, rm } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/control-operations.pact.json";
import { parseApplicationAccessOffer } from "../src/_generated/cue/control_api/parse.js";
import {
	type ControlApiServerOptions,
	createControlApiServer,
} from "../src/index.js";
import { operationRoute } from "../src/operations.js";

async function usingServer(
	options: Pick<ControlApiServerOptions, "operations">,
	test: (url: string) => Promise<void>,
) {
	const hoboHome = await mkdtemp(join(tmpdir(), "capi-ops-"));
	try {
		const server = await createControlApiServer({ hoboHome, ...options });
		try {
			await test(server.url);
		} finally {
			await server.close();
		}
	} finally {
		await rm(hoboHome, { recursive: true, force: true });
	}
}

const path = "/v1/operations";
const headers = { "content-type": "application/json" };
it("keeps each request tied to its verified session and preserves result envelopes", async () => {
	const seen: object[] = [];
	await usingServer(
		{
			operations: {
				resolve: async (req) => {
					if (req.headers.authorization !== "present") return;
					const answer = (input: Parameters<typeof JSON.stringify>[0]) => {
						seen.push({ input });
						const row = pact.interactions.find(
							(i) => JSON.stringify(i.request.body) === JSON.stringify(input),
						);
						if (!row) throw Error("private details");
						return row.response.body;
					};
					return Object.assign(
						async (input: Parameters<typeof answer>[0]) =>
							isDeepStrictEqual(input, { intent: "audit" })
								? { status: "audited" }
								: answer(input),
						{
							access: {
								available: async () => true,
								offer: async () =>
									parseApplicationAccessOffer(answer({ intent: "offer" })),
								async redeem(handoffId: string) {
									answer({ intent: "redeem", handoffId });
									return "handoff_spent" as const;
								},
							},
						},
					);
				},
			},
		},
		async (url) => {
			for (const { request, response } of pact.interactions) {
				const result = await fetch(url + request.path, {
					method: request.method,
					headers: { ...headers, authorization: "present" },
					body: JSON.stringify(request.body),
				});
				expect(result.status).toBe(response.status);
				expect(result.headers.get("cache-control")).toContain("no-store");
				expect(result.headers.has("access-control-allow-origin")).toBe(false);
				expect(await result.json()).toEqual(response.body);
			}
			expect(seen).toEqual(
				pact.interactions.map((row) => ({ input: row.request.body })),
			);
			const denied = await fetch(url + path, {
				method: "POST",
				headers: { ...headers, "x-hobo-principal": "owner" },
				body: "{}",
			});
			expect(denied.status).toBe(403);
			expect(seen).toHaveLength(pact.interactions.length);
			const error = await fetch(url + path, {
				method: "POST",
				headers: { ...headers, authorization: "present" },
				body: "{}",
			});
			expect(error.status).toBe(503);
			expect(await error.text()).not.toContain("private details");
		},
	);
});

it("blocks cross-site and malformed calls before dispatch and uses fresh console policies", async () => {
	let count = 0;
	await usingServer(
		{
			operations: {
				resolve: async () => async () => {
					count++;
					return { status: "observed" };
				},
			},
		},
		async (url) => {
			for (const [body, extra, expected] of [
				["{}", { origin: "https://elsewhere.invalid" }, 403],
				["{}", { "sec-fetch-site": "cross-site" }, 403],
				["{}", { cookie: "present" }, 403],
				["{}", { "content-type": "text/plain" }, 415],
				["{", {}, 400],
				[" ".repeat(32769), {}, 413],
			] as const) {
				const response = await fetch(url + path, {
					method: "POST",
					headers: { ...headers, ...extra },
					body,
				});
				expect(response.status).toBe(expected);
				expect(response.headers.has("access-control-allow-origin")).toBe(false);
			}
			expect((await fetch(url + path, { method: "OPTIONS" })).status).toBe(405);
			const page = await fetch(`${url}/operations`);
			expect(page.headers.get("content-type")).toContain("text/html");
			const csp = page.headers.get("content-security-policy");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).not.toBe(
				(await fetch(`${url}/operations`)).headers.get(
					"content-security-policy",
				),
			);
			expect(count).toBe(0);
			const accepted = await fetch(url + path, {
				method: "POST",
				headers: { ...headers, cookie: "present", origin: url },
				body: '{"intent":"status"}',
			});
			expect(accepted.status).toBe(200);
			expect(count).toBe(1);
		},
	);
});

it("shows the console only to a resolved session", async () => {
	await usingServer(
		{ operations: { resolve: async () => undefined } },
		async (url) => {
			const page = await fetch(`${url}/operations`);
			expect(page.status).toBe(403);
			expect(await page.json()).toEqual({
				status: "denied",
				reason: "resource_access",
			});
		},
	);
});

it("disables the console and endpoint when no resolver is configured", async () => {
	await usingServer({}, async (url) => {
		for (const route of ["/operations", path]) {
			const result = await fetch(url + route);
			expect(result.status).toBe(404);
			expect(await result.json()).toEqual({
				status: "refused",
				reason: "unsupported",
			});
		}
	});
});

it("checks the session after receiving a delayed request body", async () => {
	const socket = new Socket();
	const req = new IncomingMessage(socket);
	const res = new ServerResponse(req);
	let live = true;
	let called = false;
	try {
		req.url = path;
		req.method = "POST";
		req.headers = { ...headers, host: "owner.example" };
		req.push(Buffer.from("{"));
		const dispatch = operationRoute(req, res, {
			origin: "https://owner.example",
			resolve: async () =>
				live
					? async () => {
							called = true;
							return { status: "approved" };
						}
					: undefined,
		});
		live = false;
		req.push(Buffer.from("}"));
		req.push(null);
		await dispatch;
		expect(res.statusCode).toBe(403);
		expect(called).toBe(false);
	} finally {
		req.destroy();
		socket.destroy();
		res.destroy();
	}
});
