import { createOwnedOneTimeActionStore } from "@hobo/claims";
import { type EpochMs, epochMs } from "@hobo/core/measure";
import { createOwnerAuthority } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import {
	type ClaimAction,
	type ClaimActionOpener,
	openOwnedClaimAction,
	PresentedClaimAction,
	SecretStoreError,
	sealOwnedClaimAction,
} from "../src/index.js";

const PROVISIONED_AT = epochMs(Date.UTC(2026, 7, 8, 12));
const CODE_TTL_MS = 10 * 60_000;
const CLAIM_TOKEN_TTL_MS = 24 * 60 * 60_000;
const CLAIM_TOKEN_EXPIRES = epochMs(PROVISIONED_AT + CLAIM_TOKEN_TTL_MS);
const VERIFICATION_URI =
	"https://auth.example.test/login?return_to=%2Fclaim%3Fclaim_attempt_token%3Dfixture";

const cipher = {
	seal: (plaintext: string) => `sealed:${plaintext}`,
	open: (sealedValue: string) => sealedValue.slice("sealed:".length),
};
const owners = createOwnerAuthority();
const principal = (subject: string) =>
	owners.issue({
		subject,
		tenant: "tenant-a",
		namespace: "project-a",
		scope: [],
		expiresAt: new Date(CLAIM_TOKEN_EXPIRES + CLAIM_TOKEN_TTL_MS).toISOString(),
	});
const owner = principal("owner:ada");
const stranger = principal("owner:bob");

const freshAttempts: ClaimActionOpener = async ({ sealedValue, nowMs }) => {
	if (sealedValue !== "claim-token") throw new Error("unexpected material");
	return {
		verificationUri: VERIFICATION_URI,
		userCode: `CODE-${nowMs}`,
		expiresAtMs: nowMs + CODE_TTL_MS,
	};
};

function firstAttemptReplayed(): ClaimActionOpener {
	let first: ClaimAction | undefined;
	return async (input) => {
		first ??= {
			verificationUri: VERIFICATION_URI,
			userCode: "CODE-FIRST",
			expiresAtMs: input.nowMs + CODE_TTL_MS,
		};
		return first;
	};
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

type Step = Readonly<{ atMs: EpochMs; by: "owner" | "stranger" }>;

function scenario(seed: number): readonly Step[] {
	const random = seeded(seed);
	const steps: Step[] = [];
	let atMs: number = PROVISIONED_AT;
	for (let index = 0; index < 12; index += 1) {
		atMs += Math.floor(random() * 4 * CODE_TTL_MS);
		if (random() < 0.05) atMs += CLAIM_TOKEN_TTL_MS;
		steps.push({
			atMs: epochMs(atMs),
			by: random() < 0.2 ? "stranger" : "owner",
		});
	}
	return steps;
}

async function provisioned() {
	const store = createOwnedOneTimeActionStore(cipher, { identity: owners });
	const id = await sealOwnedClaimAction({
		store,
		owner,
		id: "secret-store.owner",
		audience: "auth-md",
		value: "claim-token",
		expiresAtMs: CLAIM_TOKEN_EXPIRES,
		nowMs: PROVISIONED_AT,
		singleUse: false,
	});
	return { store, id };
}

async function run(opener: ClaimActionOpener, steps: readonly Step[]) {
	const { store, id } = await provisioned();
	const outcomes: Array<
		Readonly<{ step: Step; action?: PresentedClaimAction; error?: unknown }>
	> = [];
	for (const step of steps) {
		try {
			const action = await openOwnedClaimAction({
				store,
				principal: step.by === "owner" ? owner : stranger,
				id,
				audience: "auth-md",
				nowMs: step.atMs,
				opener,
			});
			outcomes.push({ step, action });
		} catch (error) {
			outcomes.push({ step, error });
		}
	}
	return outcomes;
}

const SEEDS = Array.from({ length: 200 }, (_, index) => index + 1);

describe("openOwnedClaimAction", () => {
	it("presents an unexpired code at every open the owner makes before the claim token expires", async () => {
		let opened = 0;
		let reopenedAfterAnEarlierCodeExpired = 0;
		for (const seed of SEEDS) {
			let lastExpiry: number | undefined;
			for (const { step, action, error } of await run(
				freshAttempts,
				scenario(seed),
			)) {
				const openable = step.by === "owner" && step.atMs < CLAIM_TOKEN_EXPIRES;
				expect(action !== undefined, `seed ${seed} at ${step.atMs}`).toBe(
					openable,
				);
				if (action === undefined) {
					expect(error).toBeDefined();
					continue;
				}
				opened += 1;
				if (lastExpiry !== undefined && lastExpiry <= step.atMs)
					reopenedAfterAnEarlierCodeExpired += 1;
				lastExpiry = action.expiresAtMs;
				expect(action.expiresAtMs).toBeGreaterThan(step.atMs);
				expect(action.presentedAtMs).toBe(step.atMs);
				expect(action.userCode).toBe(`CODE-${step.atMs}`);
				expect(action).toBeInstanceOf(PresentedClaimAction);
			}
		}
		expect(opened).toBeGreaterThan(SEEDS.length);
		expect(reopenedAfterAnEarlierCodeExpired).toBeGreaterThan(SEEDS.length);
	});

	it("refuses a replayed code once it has expired, never presenting it", async () => {
		let refused = 0;
		for (const seed of SEEDS) {
			for (const { step, action, error } of await run(
				firstAttemptReplayed(),
				scenario(seed),
			)) {
				if (action !== undefined) {
					expect(action.expiresAtMs).toBeGreaterThan(step.atMs);
					continue;
				}
				if (
					error instanceof SecretStoreError &&
					error.code === "SECRET_STORE_CLAIM_EXPIRED"
				)
					refused += 1;
			}
		}
		expect(refused).toBeGreaterThan(SEEDS.length);
	});

	it("refuses a provider record that fails #ClaimAction", async () => {
		const { store, id } = await provisioned();
		await expect(
			openOwnedClaimAction({
				store,
				principal: owner,
				id,
				audience: "auth-md",
				nowMs: PROVISIONED_AT,
				opener: async () => {
					const leaking = {
						verificationUri: VERIFICATION_URI,
						userCode: "CODE-1",
						expiresAtMs: PROVISIONED_AT + CODE_TTL_MS,
						claimToken: "claim-token",
					};
					return leaking;
				},
			}),
		).rejects.toMatchObject({ code: "SECRET_STORE_INVALID" });
	});
});
