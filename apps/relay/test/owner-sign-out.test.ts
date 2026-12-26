import { fromJsonString } from "@bufbuild/protobuf";
import { ControlCredentialsSchema } from "@hobo/ci-core";
import {
	type RelayOwnerAccount,
	RelayOwnerSignOutError,
	RelaySetupWriteError,
	type RelaySetupWriter,
} from "@hobo/ci-gh-actions";
import { RELAY_TTL, relayCacheKeys } from "@hobo/ci-gh-actions/relay-cache";
import { acquireEphemeralLock } from "@hobo/core";
import { RevocationUnconfirmedError } from "@hobo/core/revocation";
import {
	createMemoryRedisExecutor,
	createRedisEphemeralState,
} from "@hobo/data-kv";
import { describe, expect, it } from "vitest";
import { createRelayOwnerSignOut } from "../src/owner-sign-out.js";

const WRITER = {
	clientId: "00000000-0000-0000-0000-000000000000",
	clientSecret: "synthetic-writer-secret-0000",
};
const ACCOUNT: RelayOwnerAccount = {
	accountId: "hobo-labs",
	installationIds: [10],
	scopes: ["policy:read"],
	sessionsIssuedBeforeMs: 0,
};
const TOKENS = JSON.stringify({
	tokens: [
		{
			accountId: "hobo-labs",
			installationIds: [10],
			tokenSha256: "a".repeat(64),
			scopes: ["policy:read"],
			sessionsIssuedBeforeMs: 5_000,
		},
		{
			accountId: "hobo-labs",
			installationIds: [10],
			tokenSha256: "b".repeat(64),
			scopes: ["operations:write"],
		},
		{
			accountId: "someone-else",
			installationIds: [20],
			tokenSha256: "c".repeat(64),
			scopes: ["policy:read"],
			sessionsIssuedBeforeMs: 7,
		},
	],
});

function stand(
	options: {
		now?: number;
		tokens?: string;
		write?: RelaySetupWriter;
		read?: () => Promise<Readonly<Record<string, string>>>;
	} = {},
) {
	const now = options.now ?? 1_000_000;
	const state = createRedisEphemeralState({
		executor: createMemoryRedisExecutor({ now: () => now }),
	});
	const written: Map<string, string>[] = [];
	let invalidated = 0;
	let tokens = options.tokens ?? TOKENS;
	const signOut = createRelayOwnerSignOut({
		state,
		environment: "test",
		read:
			options.read ?? (async () => ({ HOBO_CI_CONTROL_TOKENS_JSON: tokens })),
		write:
			options.write ??
			(async (credential, entries) => {
				expect(credential).toEqual(WRITER);
				written.push(new Map(entries));
				tokens = entries.get("HOBO_CI_CONTROL_TOKENS_JSON") ?? tokens;
			}),
		invalidate: () => {
			invalidated += 1;
		},
		now: () => now,
	});
	return {
		state,
		signOut,
		written,
		invalidated: () => invalidated,
		tokens: () => fromJsonString(ControlCredentialsSchema, tokens).tokens,
	};
}

async function refusal(promise: Promise<unknown>) {
	const error = await promise.then(
		() => undefined,
		(caught: Error) => caught,
	);
	return error instanceof RelayOwnerSignOutError ? error.refusal : error;
}

describe("the relay's sign-out-everywhere port", () => {
	it("raises the account's epoch past now on every one of its credentials and leaves others alone", async () => {
		const h = stand();
		expect(await h.signOut(ACCOUNT, WRITER)).toBe(1_000_001);
		expect(h.written).toHaveLength(1);
		expect(h.invalidated()).toBe(1);
		expect(
			h
				.tokens()
				.map((entry) => [entry.tokenSha256[0], entry.sessionsIssuedBeforeMs]),
		).toEqual([
			["a", 1_000_001],
			["b", 1_000_001],
			["c", 7],
		]);
	});

	it("never lowers an epoch already ahead of the clock", async () => {
		const h = stand({ now: 10 });
		expect(await h.signOut(ACCOUNT, WRITER)).toBe(5_000);
		expect(h.tokens().map((entry) => entry.sessionsIssuedBeforeMs)).toEqual([
			5_000, 5_000, 7,
		]);
	});

	it("refuses while another sign-out holds the account's lock, and releases its own", async () => {
		const h = stand();
		const held = await acquireEphemeralLock(
			h.state,
			relayCacheKeys("test").ownerSignOutLock(ACCOUNT.accountId),
			"other",
			RELAY_TTL.ownerSignOutLock,
		);
		expect(held).toBeDefined();
		expect(await refusal(h.signOut(ACCOUNT, WRITER))).toBe("store_unavailable");
		expect(h.written).toHaveLength(0);

		const free = stand();
		await free.signOut(ACCOUNT, WRITER);
		expect(await free.signOut(ACCOUNT, WRITER)).toBe(1_000_001);
	});

	it("forgets a possibly raised cutoff even when the write or cleanup fails", async () => {
		const key = "HOBO_CI_CONTROL_TOKENS_JSON";
		for (const failure of [
			Object.assign(new RelaySetupWriteError("store-unavailable"), {
				uncertainEntry: key,
			}),
			new RelaySetupWriteError("store-unavailable", { written: [key] }),
			new RevocationUnconfirmedError("writer token revoke failed"),
		]) {
			const h = stand({
				write: async () => {
					throw failure;
				},
			});
			expect(await refusal(h.signOut(ACCOUNT, WRITER))).toBe(
				"store_unavailable",
			);
			expect(h.invalidated()).toBe(1);
		}
	});

	it("maps a refused writer, an entry HoBo did not make and an unreachable store to their refusals", async () => {
		const refused = stand({
			write: async () => {
				throw new RelaySetupWriteError("writer-refused");
			},
		});
		expect(await refusal(refused.signOut(ACCOUNT, WRITER))).toBe(
			"writer_refused",
		);
		expect(refused.invalidated()).toBe(0);
		const foreign = stand({
			write: async () => {
				throw new RelaySetupWriteError("ownership-unproven");
			},
		});
		expect(await refusal(foreign.signOut(ACCOUNT, WRITER))).toBe(
			"ownership_unproven",
		);
		expect(foreign.invalidated()).toBe(0);
		const down = stand({
			write: async () => {
				throw new RelaySetupWriteError("store-unavailable");
			},
		});
		expect(await refusal(down.signOut(ACCOUNT, WRITER))).toBe(
			"store_unavailable",
		);
		expect(down.invalidated()).toBe(0);
		const unreadable = stand({
			read: async () => {
				throw new Error("config service down");
			},
		});
		expect(await refusal(unreadable.signOut(ACCOUNT, WRITER))).toBe(
			"store_unavailable",
		);
		const missing = stand({ read: async () => ({}) });
		expect(await refusal(missing.signOut(ACCOUNT, WRITER))).toBe(
			"store_unavailable",
		);
		const unknown = stand();
		expect(
			await refusal(
				unknown.signOut({ ...ACCOUNT, accountId: "nobody" }, WRITER),
			),
		).toBe("store_unavailable");
	});
});
