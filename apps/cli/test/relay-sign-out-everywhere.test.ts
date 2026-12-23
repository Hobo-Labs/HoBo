import { createHoboCli } from "@hobo/commands";
import { SECRET_CAPTURE_SEAL_SOURCE } from "@hobo/mcp";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import signIn from "../contracts/relay-owner-login.pact.json";
import {
	createBrokerAwareLoginCommand,
	type RelayLoginCommandDeps,
} from "../src/login-command.js";
import { createRelayOwnerSessions } from "../src/relay-owner-session.js";
import {
	type CaptureRelayWriter,
	createRelayWriterCapture,
} from "../src/relay-writer-capture.js";

const ORIGIN = "https://relay.example";
const SIGN_OUT = "/owner-login/sign-out-everywhere";
const EPOCH = 1_800_000_000_001;
const SESSION = "S".repeat(52);
const CLIENT_ID = "00000000-0000-0000-0000-000000000000";
const CLIENT_SECRET = "synthetic-writer-secret-0000";

const hoboSeal = new Function(`return (${SECRET_CAPTURE_SEAL_SOURCE})`)();
const Sealed = z.object({
	epk: z.record(z.string(), z.string()),
	iv: z.string(),
	ciphertext: z.string(),
});

const PageConfig = z.object({
	ticket: z.object({
		ticketId: z.string(),
		name: z.string(),
		key: z.object({
			kty: z.literal("EC"),
			crv: z.literal("P-256"),
			x: z.string(),
			y: z.string(),
		}),
	}),
});

async function submitForm(address: string, value: string): Promise<number> {
	const url = new URL(address);
	const page = await (await fetch(url)).text();
	const { ticket } = PageConfig.parse(
		JSON.parse(
			/id="hobo-capture-config">(.*?)<\/script>/su.exec(page)?.[1] ?? "{}",
		),
	);
	const sealed = Sealed.parse(
		await hoboSeal(
			globalThis.crypto.subtle,
			ticket.key,
			value,
			ticket.ticketId,
			`${ticket.ticketId}:${ticket.name}`,
		),
	);
	const answer = await fetch(`${url.origin}${url.pathname}`, {
		method: "POST",
		headers: { origin: url.origin, "content-type": "application/json" },
		body: JSON.stringify({
			token: url.hash.slice(1),
			sealed: { ticketId: ticket.ticketId, ...sealed },
		}),
	});
	return answer.status;
}

function stand(
	options: { answer?: () => Response; captureWriter?: CaptureRelayWriter } = {},
) {
	const requests: {
		path: string;
		authorization: string | null;
		body: string;
	}[] = [];
	const sessions = createRelayOwnerSessions({
		now: () => EPOCH,
		sleep: async () => undefined,
		fetch: async (input, init) => {
			const { pathname } = new URL(String(input));
			requests.push({
				path: pathname,
				authorization: new Headers(init?.headers).get("authorization"),
				body: String(init?.body),
			});
			if (pathname === SIGN_OUT)
				return (
					options.answer?.() ??
					Response.json({ sessions_issued_before_ms: EPOCH })
				);
			return Response.json(
				signIn.interactions.find(
					({ request, response }) =>
						request.path === pathname && response.status === 200,
				)?.response.body,
			);
		},
	});
	const closed: string[] = [];
	const relay: RelayLoginCommandDeps = {
		sessions,
		captureWriter:
			options.captureWriter ??
			(async () => ({
				writer: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
				close: async () => {
					closed.push("form");
				},
			})),
	};
	return { relay, sessions, requests, closed };
}

const signOut = (relay: RelayLoginCommandDeps, ...more: string[]) =>
	createHoboCli({
		commands: { login: createBrokerAwareLoginCommand({ relay }) },
	}).run(["login", "--relay", ORIGIN, "--revoke", ...more, "--json"]);

describe("hobo login --relay --revoke", () => {
	it("takes the writer from the owner's private forms and reports the new epoch", async () => {
		const entered = [CLIENT_ID, CLIENT_SECRET];
		const submitted: Promise<number>[] = [];
		const pages: string[] = [];
		const capture = createRelayWriterCapture();
		const world = stand({
			captureWriter: ({ show }) =>
				capture({
					show: (url, what) => {
						show(url, what);
						pages.push(url);
						submitted.push(submitForm(url, entered.shift() ?? ""));
					},
				}),
		});
		const result = await signOut(world.relay);
		expect(await Promise.all(submitted)).toEqual([200, 200]);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			ok: true,
			data: { sessionsIssuedBeforeMs: EPOCH },
		});
		expect(result.stdout).toContain(new Date(EPOCH).toISOString());
		const sent = world.requests.filter(({ path }) => path === SIGN_OUT);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.authorization).toBe(`Bearer ${SESSION}`);
		expect(JSON.parse(sent[0]?.body ?? "")).toEqual({
			writer_client_id: CLIENT_ID,
			writer_client_secret: CLIENT_SECRET,
		});
		for (const secret of [CLIENT_SECRET, CLIENT_ID, SESSION])
			expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
		expect(world.sessions.held()).toBeUndefined();
		await expect(fetch(pages[0] ?? "")).rejects.toThrow();
	});

	it.each([
		["an unreachable relay", () => Response.error()],
		["an answer without an epoch", () => Response.json({})],
	])("does not report a sign-out after %s", async (_case, answer) => {
		const world = stand({ answer });
		const result = await signOut(world.relay);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toContain("HOBO_RELAY_SIGN_OUT_UNCONFIRMED");
		expect(`${result.stdout}${result.stderr}`).not.toContain(CLIENT_SECRET);
		expect(world.closed).toEqual(["form"]);
		expect(world.sessions.held()).toBeUndefined();
	});

	it("asks the relay for nothing when the owner leaves the form", async () => {
		const world = stand({
			captureWriter: createRelayWriterCapture({ waitMs: 20 }),
		});
		const result = await signOut(world.relay);
		expect(result.stdout).toContain("HOBO_RELAY_SIGN_OUT_FORM_CLOSED");
		expect(world.requests.map(({ path }) => path)).not.toContain(SIGN_OUT);
		expect(world.sessions.held()).toBeUndefined();
	});

	it("sends HoBo MCP and a run without a terminal to the owner's terminal, and refuses other sign-in options", async () => {
		expect((await signOut("owner-channel")).stdout).toContain(
			"HOBO_RELAY_SIGN_OUT_USE_TERMINAL",
		);
		const world = stand();
		expect((await signOut({ sessions: world.sessions })).stdout).toContain(
			"HOBO_RELAY_SIGN_OUT_USE_TERMINAL",
		);
		expect((await signOut(world.relay, "--setup")).stdout).toContain(
			"HOBO_USAGE",
		);
		expect(world.requests).toEqual([]);
	});
});
