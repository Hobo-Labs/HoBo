import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
	createRelayOwnerLogin,
	type RelayOwnerAccount,
} from "../../../../packages/internal/providers/ci/gh-actions/src/index.ts";
import {
	CacheRelaySessionFamilies,
	parseRelaySessionKey,
} from "../../../../packages/internal/providers/ci/gh-actions/src/relay-cache/index.ts";
import {
	createMemoryRedisExecutor,
	createRedisEphemeralState,
} from "../../../../packages/internal/data/kv/src/index.ts";

type Step =
	| { kind: "spend"; grant: "code" | "refresh"; id: string }
	| { kind: "revoke"; family: string };

const STEPS: readonly Step[] = [
	{ kind: "spend", grant: "code", id: "a" },
	{ kind: "spend", grant: "refresh", id: "a" },
	{ kind: "spend", grant: "code", id: "b" },
	{ kind: "revoke", family: "a" },
	{ kind: "revoke", family: "b" },
];

function families(clock: { now: number }) {
	return new CacheRelaySessionFamilies({
		state: createRedisEphemeralState({
			executor: createMemoryRedisExecutor({ now: () => clock.now }),
		}),
		environment: "verify",
		sessionKey: parseRelaySessionKey(randomBytes(32)),
		now: () => clock.now,
	});
}

async function traces(length: number): Promise<number> {
	let count = 0;
	const sequences: Step[][] = [[]];
	for (let depth = 0; depth < length; depth += 1)
		for (const prefix of sequences.splice(0))
			for (const step of STEPS) sequences.push([...prefix, step]);
	for (const sequence of sequences) {
		const clock = { now: 1_000 };
		const port = families(clock);
		const spent = new Set<string>();
		const revoked = new Set<string>();
		for (const step of sequence) {
			if (step.kind === "spend") {
				const key = `${step.grant}:${step.id}`;
				const answer = await port.spend(step.grant, step.id, 60_000);
				assert.equal(answer, spent.has(key) ? "replayed" : "first", key);
				spent.add(key);
			} else {
				await port.revoke(step.family);
				revoked.add(step.family);
			}
			for (const family of ["a", "b"])
				assert.equal(await port.revoked(family), revoked.has(family));
		}
		count += 1;
	}
	return count;
}

async function expiry() {
	const clock = { now: 1_000 };
	const port = families(clock);
	assert.equal(await port.spend("code", "x", 61_000), "first");
	clock.now = 60_999;
	assert.equal(await port.spend("code", "x", 61_000), "replayed");
	await port.revoke("x");
	clock.now += 29 * 24 * 60 * 60 * 1000;
	assert.equal(await port.revoked("x"), true);
}

async function admission(): Promise<number> {
	let checked = 0;
	for (const epoch of [0, 5, 10, 11])
		for (const signedInAt of [0, 5, 10, 11])
			for (const revoke of [false, true])
				for (const family of [undefined, "f".repeat(22)]) {
					const account: RelayOwnerAccount = {
						accountId: "verify",
						installationIds: [1],
						scopes: ["policy:read"],
						sessionsIssuedBeforeMs: epoch,
					};
					const login = createRelayOwnerLogin({
						publicOrigin: "https://relay.example",
						clientId: "Iv1.verify",
						sealingKey: randomBytes(32),
						github: {
							request: async () => new Response(null, { status: 404 }),
							appRequest: async () => new Response(null, { status: 404 }),
						},
						installationToken: async () => "unused",
						account: async () => account,
						families: {
							spend: async () => "first",
							revoke: async () => undefined,
							revoked: async () => revoke,
						},
						now: () => 20,
					});
					const grant =
						family === undefined
							? { accountId: "verify", signedInAt }
							: { accountId: "verify", signedInAt, family };
					const admitted = (await login.admits(grant)) !== undefined;
					assert.equal(
						admitted,
						signedInAt >= epoch && !(revoke && family !== undefined),
						JSON.stringify({ epoch, signedInAt, revoke, family }),
					);
					const credential = login.accountCredential(grant, 60);
					assert.equal(
						(await login.authenticate(`Bearer ${credential}`)) !== undefined,
						admitted,
					);
					assert.equal(
						await login.admits({ ...grant, accountId: "other" }),
						undefined,
					);
					checked += 1;
				}
	return checked;
}

const counted = await traces(4);
await expiry();
const cases = await admission();
process.stdout.write(
	`session families: ${counted} spend/revoke traces, expiry, ${cases} admission cases\n`,
);
