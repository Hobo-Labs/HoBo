import { describe, expect, it } from "vitest";
import { finishSetup, type NodMachine, signedIn, stopNod } from "./guest.js";
import { downstreamHeaders, upstreamHeaders } from "./ingress.mjs";
import { parseRequest, toRequest } from "./model-net.js";
import {
	answerModelRequest,
	conversation,
	modelId,
	type Turn,
} from "./model-route.js";
import { forwardPath, injectShim, locationInApp } from "./paths.js";

const encoder = new TextEncoder();
const prefix = "/HoBo/examples/nod-app/";
const upstream = "127.0.0.1:4310";

describe("Nod sign-in", () => {
	const guest = (statuses: number[]) => {
		const sent: string[] = [];
		const vm: Pick<NodMachine, "fetch"> = {
			fetch: async (_url: string, init?: RequestInit) => {
				if (init?.method === "POST") sent.push(String(init.body));
				return new Response(null, { status: statuses.shift() ?? 500 });
			},
		};
		return { vm, sent };
	};
	it("opens the private session without asking the visitor for a key", async () => {
		const fresh = guest([401, 204, 200]);
		expect(await signedIn(fresh.vm, "owner")).toBe(true);
		expect(fresh.sent).toEqual([JSON.stringify({ key: "owner" })]);
		const saved = guest([200]);
		expect(await signedIn(saved.vm, "owner")).toBe(true);
		expect(saved.sent).toEqual([]);
	});
	it("finishes setup with usage reporting off, or says it could not", async () => {
		let sent = "";
		let status = 200;
		const vm: Pick<NodMachine, "fetch"> = {
			fetch: async (_url: string, init?: RequestInit) => {
				sent = `${init?.method} ${init?.body}`;
				return new Response(null, { status });
			},
		};
		await finishSetup(vm);
		expect(sent).toBe('PATCH {"onboardingCompleted":true,"usageData":false}');
		status = 409;
		await expect(finishSetup(vm)).rejects.toThrow("finish its setup");
	});
	it("waits while Nod starts and reports a refused session", async () => {
		expect(await signedIn(guest([503]).vm, "owner")).toBe(false);
		await expect(signedIn(guest([401, 403]).vm, "owner")).rejects.toThrow(
			"private session",
		);
	});
});

describe("Nod shutdown", () => {
	it("waits for the database stop and sync and rejects either execution failure", async () => {
		let command = "";
		const machine: Pick<NodMachine, "exec"> = {
			exec: async (_file: string, args: readonly string[] = []) => {
				command = args[1] ?? "";
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		};
		await stopNod(machine);
		expect(command).toMatch(/pg_ctl .* stop && sync/);
		machine.exec = async () => ({ exitCode: 1, stdout: "", stderr: "" });
		await expect(stopNod(machine)).rejects.toThrow(
			"could not stop its database",
		);
		machine.exec = async () => {
			throw new Error("execution failed");
		};
		await expect(stopNod(machine)).rejects.toThrow("execution failed");
	});
});

describe("Nod ingress", () => {
	it("keeps the session cookie inside the guest and asks Nod as its own page", () => {
		const jar = new Map<string, string>();
		const down = downstreamHeaders(
			{
				"set-cookie": ["nod_session=abc; HttpOnly; Path=/"],
				"content-security-policy": "default-src 'self'; frame-ancestors 'none'",
				"x-frame-options": "DENY",
				location: `http://${upstream}/onboarding`,
			},
			jar,
			upstream,
		);
		expect(down).toEqual({
			"content-security-policy": "default-src 'self'; frame-ancestors 'self'",
			location: "/onboarding",
		});
		const up = upstreamHeaders(
			{
				cookie: "ignored=1",
				origin: "https://example.org",
				"x-hobo-same-origin": "1",
				"x-hobo-navigate": "1",
			},
			jar,
			upstream,
		);
		expect(up).toEqual({
			host: upstream,
			origin: `http://${upstream}`,
			cookie: "nod_session=abc",
			"sec-fetch-site": "same-origin",
			"sec-fetch-mode": "navigate",
			"sec-fetch-dest": "document",
		});
	});

	it("forgets a cookie Nod expires", () => {
		const jar = new Map([["nod_session", "abc"]]);
		downstreamHeaders(
			{ "set-cookie": ["nod_session=; Max-Age=0"] },
			jar,
			upstream,
		);
		expect(jar.size).toBe(0);
	});
});

describe("in-tab model network", () => {
	it("reads a request sent with a length or in chunks, and waits for the rest", () => {
		const body = '{"a":1}';
		const sized = encoder.encode(
			`POST /v1/chat/completions HTTP/1.1\r\nHost: m\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
		);
		expect(parseRequest(sized.subarray(0, sized.length - 1))).toBeUndefined();
		expect(new TextDecoder().decode(parseRequest(sized)?.body)).toBe(body);
		const chunked = encoder.encode(
			`POST /v1/chat/completions HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n{"a\r\n4\r\n":1}\r\n0\r\n\r\n`,
		);
		const parsed = parseRequest(chunked);
		expect(new TextDecoder().decode(parsed?.body)).toBe(body);
		expect(parsed && toRequest(parsed, new AbortController().signal).url).toBe(
			"http://model.hobo.internal/v1/chat/completions",
		);
	});

	it("refuses a body over the limit", () => {
		expect(() =>
			parseRequest(
				encoder.encode("POST / HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n"),
			),
		).toThrow();
	});
});

describe("in-tab model API", () => {
	const generate = async (
		_turns: Turn[],
		_max: number,
		onText: (text: string) => void,
	) => {
		onText("Friday ");
		onText("at 2 pm.");
	};

	it("lists the model with its context window", async () => {
		const response = await answerModelRequest(
			new Request("http://model.hobo.internal/v1/models"),
			generate,
		);
		expect(await response.json()).toMatchObject({
			data: [{ id: modelId, context_length: 131072 }],
		});
	});

	it("streams a chat completion and ends it", async () => {
		const response = await answerModelRequest(
			new Request("http://model.hobo.internal/v1/chat/completions", {
				method: "POST",
				body: JSON.stringify({
					stream: true,
					messages: [{ role: "user", content: "When?" }],
				}),
			}),
			generate,
		);
		const text = await response.text();
		expect(text).toContain('"content":"Friday "');
		expect(text).toContain('"finish_reason":"stop"');
		expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
	});

	it("finds the owner's question inside Nod's request data", () => {
		const data = JSON.stringify({
			mode: "conversation",
			currentInstruction: "Which is earlier?",
		});
		expect(
			conversation([
				{ role: "system", content: "x".repeat(9000) },
				{
					role: "user",
					content: `Current UTC time: now.\nRequest data (JSON):\n${data}\n\n${"rule ".repeat(900)}`,
				},
				{ role: "user", content: "Owner context. It replaces any earlier." },
			]).slice(1),
		).toEqual([{ role: "user", content: "Which is earlier?" }]);
		expect(
			conversation([
				{ role: "system", content: "Return only JSON." },
				{ role: "user", content: "{}" },
			]),
		).toEqual([
			{ role: "system", content: "Return only JSON." },
			{ role: "user", content: "{}" },
		]);
	});
	it("replaces the long agent prompt with one a small model can follow", () => {
		const turns = conversation([
			{ role: "system", content: "x".repeat(9000) },
			{ role: "assistant", content: "Hi! I’m Nod." },
			{ role: "user", content: "a".repeat(3000) },
			{ role: "assistant", content: "b".repeat(3000) },
			{ role: "user", content: [{ type: "text", text: "latest" }] },
		]);
		expect(turns[0]?.role).toBe("system");
		expect(turns[0]?.content.length).toBeLessThan(200);
		expect(turns.slice(1)).toEqual([{ role: "user", content: "latest" }]);
	});
});

describe("Nod pages under the examples site", () => {
	it("forwards page paths without the site prefix and keeps redirects inside it", () => {
		expect(
			forwardPath(new URL(`https://h${prefix}chat?x=1`), prefix, true),
		).toEqual({ path: "/chat?x=1", navigate: true });
		expect(
			forwardPath(new URL("https://h/api/session"), prefix, false),
		).toEqual({ path: "/api/session", navigate: false });
		expect(
			forwardPath(new URL("https://h/HoBo/"), prefix, true),
		).toBeUndefined();
		expect(locationInApp("/onboarding", prefix)).toBe(`${prefix}onboarding`);
		expect(locationInApp("//elsewhere/x", prefix)).toBe("//elsewhere/x");
	});

	it("runs the address shim before Nod's own scripts", () => {
		const page = injectShim(
			'<html><head><script src="/app.js"></script></head></html>',
			prefix,
		);
		expect(page.indexOf("history.replaceState")).toBeLessThan(
			page.indexOf("/app.js"),
		);
	});
});
