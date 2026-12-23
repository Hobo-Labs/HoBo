import { createHash, randomBytes } from "node:crypto";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createControlAuthenticator } from "../src/control-auth.js";
import { githubCiProviders } from "../src/provider-contracts.js";
import { createRelayMcp } from "../src/relay-mcp.js";
import { checkRelayMcp } from "../src/relay-mcp-readiness.js";
import { config, NOW, SECRET } from "./fixtures.js";

const origin = "https://relay.example";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of closers.splice(0).reverse()) await close();
});

async function relayInstances() {
	const store = new SqliteCiStore(":memory:", { providers: githubCiProviders });
	closers.push(async () => store.close());
	await store.configure(config(), 0, NOW);
	const accountBearer = randomBytes(24).toString("base64url");
	const authenticate = createControlAuthenticator(
		JSON.stringify({
			tokens: [
				{
					accountId: "account-a",
					installationIds: [10],
					tokenSha256: createHash("sha256").update(accountBearer).digest("hex"),
					scopes: ["policy:read"],
				},
			],
		}),
	);
	const start = (cursorSecret: string) => {
		const mcp = createRelayMcp({
			store,
			relay: async () => ({ reconcile: async () => undefined }),
			authenticate,
			ready: async () => true,
			publicOrigin: origin,
			cursorSecret,
			sessions: "none",
		});
		closers.push(() => mcp.close());
		return mcp;
	};
	return { accountBearer, start };
}

it.each([
	[401, "invalid-credentials"],
	[403, "forbidden"],
	[404, "missing-mount"],
	[503, "unconfigured"],
] as const)("distinguishes %i", async (status, expected) => {
	const send = vi.fn(async () => new Response(null, { status }));
	expect(
		await checkRelayMcp({ origin, accountBearer: "test", fetch: send }),
	).toBe(expected);
});
it("sends nothing for ambiguous origins or cancelled probes", async () => {
	const send = vi.fn(async () => new Response(null, { status: 200 }));
	for (const invalid of [
		`${origin}/path`,
		"http://relay.example",
		"https://other@relay.example",
	]) {
		expect(await checkRelayMcp({ origin: invalid, fetch: send })).toBe(
			"invalid-origin",
		);
	}
	expect(
		await checkRelayMcp({ origin, signal: AbortSignal.abort(), fetch: send }),
	).toBe("cancelled");
	expect(send).not.toHaveBeenCalled();
});
it.each(["initialize", "tools/list", "tools/call"])(
	"times out at the 15 s deadline when %s never settles",
	async (stalled) => {
		const { accountBearer, start } = await relayInstances();
		const mcp = start(SECRET);
		const deadline = new AbortController();
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(deadline.signal);
		expect(
			await checkRelayMcp({
				origin,
				accountBearer,
				signal: new AbortController().signal,
				fetch: async (url, init) => {
					const request = new Request(url, init);
					if (!(await request.clone().text()).includes(`"${stalled}"`))
						return mcp.handle(request);
					deadline.abort();
					return new Promise<Response>(() => undefined);
				},
			}),
		).toBe("timeout");
		expect(timeout.mock.calls).toEqual([[15_000]]);
	},
);
it.each([
	["accepts", SECRET, "ready-stateless"],
	["refuses", `${SECRET}-rotated`, "events-unavailable"],
] as const)(
	"follows the returned cursor to an instance that %s it",
	async (_, cursorSecret, expected) => {
		const { accountBearer, start } = await relayInstances();
		const first = start(SECRET);
		const next = start(cursorSecret);
		const follow = vi.spyOn(next, "handle");
		expect(
			await checkRelayMcp({
				origin,
				accountBearer,
				fetch: async (url, init) => {
					const request = new Request(url, init);
					const followsCursor = (await request.clone().text()).includes(
						'"cursor"',
					);
					return (followsCursor ? next : first).handle(request);
				},
			}),
		).toBe(expected);
		expect(follow).toHaveBeenCalledOnce();
	},
);
