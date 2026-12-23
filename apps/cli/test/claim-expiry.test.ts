import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaimBundle, ClaimItem, GuestLease } from "@hobo/claims";
import { deploymentIdFor, type YardRuntime } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ClaimCeremonyInput,
	runClaimCeremony,
} from "../src/claim-ceremony.js";
import {
	applyClaimCommand,
	claimStreamFor,
	expireDueTrial,
	rebuildClaimState,
} from "../src/claim-plane.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { createComposedHoboCli } from "../src/index.js";

const CREATED = Date.UTC(2026, 0, 5, 12);
const DEADLINE = CREATED + 3_600_000;
const APP = "yard://cloudflare/temp-1";
const DATABASE = "resource://neon/db-1";
const HELLO_BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
			bind: ["sessions"],
		},
		sessions: { type: "data.v1", port: "kv" },
	},
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function item(id: string, subjectRef: string): ClaimItem {
	return {
		id,
		subjectRef,
		subjectKind: "resource",
		providerId: "neon",
		claimStrategyRef: "claim.neon.transfer/v1",
		mode: "resource-claim",
		oneTimeActionRef: `action-${id}`,
		continuity: {
			endpoint: "preserved",
			data: "preserved",
			credentials: "rotated",
		},
		creatorAuthorityAfterClaim: "absent",
		verificationRef: "verify.neon.ownership/v1",
		postClaimActions: [],
		completedPostClaimActions: [],
		status: "pending",
	};
}

const bundleOf = (
	deploymentRef: string,
	items: readonly ClaimItem[],
): ClaimBundle => ({
	schemaVersion: "hobo.claim-bundle/v1",
	id: "bundle-1",
	deploymentRef,
	items,
	dependencyEdges: [],
	atomicity: items.length > 1 ? "best-effort-saga" : "single-resource",
	compensation: {
		onTimeout: "destroy",
		onPartialClaim: "continue-and-repair",
	},
	status: "pending",
});

const leaseOf = (deploymentRef: string): GuestLease => ({
	schemaVersion: "hobo.guest-lease/v1",
	id: "lease-1",
	subjectRef: deploymentRef,
	bootstrapStrategyRef: "bootstrap.neon.claimable/v1",
	bootstrapClass: "sponsor",
	createdAt: CREATED,
	expiresAt: DEADLINE,
	claimBy: DEADLINE,
	renewable: false,
	renewalCount: 0,
	costCapRef: "cost-cap://sponsor/trials",
	cleanupPolicy: "delete",
	status: "active",
	fencingToken: `${deploymentRef}:0`,
});

async function trial(items = [item("app", APP)]) {
	const cwd = mkdtempSync(join(tmpdir(), "hobo-trial-"));
	cleanups.push(() => rm(cwd, { recursive: true, force: true }));
	const dataDir = join(cwd, "journal");
	const open = () => createDefaultYardRuntime({ dataDir });
	let runtime = open();
	const close = () => (runtime.store as RuntimeLocalEventStore).close();
	cleanups.push(close);
	const deploymentRef = deploymentIdFor(cwd);
	const reserve = {
		kind: "ReserveGuestLease",
		lease: leaseOf(deploymentRef),
	} as const;
	const commands = [
		reserve,
		...items.map(
			({ subjectRef, subjectKind, providerId }) =>
				({
					kind: "RecordProvisionedSubject",
					subjectRef,
					subjectKind,
					providerId,
					idempotencyKey: subjectRef,
				}) as const,
		),
		{
			kind: "AttachClaimBundle",
			bundle: bundleOf(deploymentRef, items),
		} as const,
	];
	const apply = async (command: Parameters<typeof applyClaimCommand>[2]) =>
		applyClaimCommand(
			runtime,
			await rebuildClaimState(runtime, deploymentRef, `${deploymentRef}:0`),
			command,
		);
	for (const command of commands) await apply(command);
	const verifyOwnership = vi.fn(async () => ({
		verified: true,
		evidenceRef: "evidence://neon/owner-1",
	}));
	return {
		cwd,
		deploymentRef,
		reserve,
		apply,
		verifyOwnership,
		runtime: () => runtime,
		restart() {
			close();
			runtime = open();
		},
		claim(
			subcommand: ClaimCeremonyInput["subcommand"],
			at: number,
			...args: string[]
		) {
			return this.claimAt(() => at, subcommand, ...args);
		},
		claimAt: (
			now: () => number,
			subcommand: ClaimCeremonyInput["subcommand"],
			...args: string[]
		) =>
			runClaimCeremony({
				subcommand,
				args,
				flags: { home: cwd },
				context: { cwd, projectDir: cwd, identity: null, clients: {} },
				deps: { runtime, env: {}, now, verifyOwnership },
			}),
		facts: () => factsOf(runtime, deploymentRef),
		cleanupQueue: () => cleanupQueueOf(runtime, deploymentRef),
	};
}

async function factsOf(runtime: YardRuntime, deploymentRef: string) {
	const types: string[] = [];
	for await (const { type } of runtime.store.read(
		claimStreamFor(deploymentRef),
	))
		if (type !== "claim.CommandApplied") types.push(type);
	return types;
}

async function cleanupQueueOf(runtime: YardRuntime, deploymentRef: string) {
	const queued: unknown[] = [];
	for await (const { type, data } of runtime.store.read(
		claimStreamFor(deploymentRef),
	))
		if (type === "claim.GuestLeaseCleanupRequested")
			queued.push((data as { subjectRef: string }).subjectRef);
	return queued;
}

const count = (facts: readonly string[], type: string) =>
	facts.filter((fact) => fact === `claim.${type}`).length;

describe("keeping a trial", () => {
	it("completes one millisecond before the deadline and queues no cleanup", async () => {
		const kept = await trial();
		expect(await kept.claim("finalize", DEADLINE - 1, "app")).toMatchObject({
			ok: true,
			code: "HOBO_CLAIM_FINALIZED",
		});
		expect(await kept.claim("status", DEADLINE)).toMatchObject({
			status: "complete",
			data: { access: "allowed", cleanup: [] },
		});
		expect(await kept.cleanupQueue()).toEqual([]);
	});

	it("records one charge and one owner when every step is retried", async () => {
		const kept = await trial();
		await kept.apply(kept.reserve);
		await kept.claim("finalize", CREATED, "app");
		await kept.apply(kept.reserve);
		const facts = await kept.facts();
		expect(count(facts, "GuestLeaseReserved")).toBe(1);
		await expect(
			kept.apply({
				...kept.reserve,
				lease: { ...kept.reserve.lease, id: "lease-2" },
			}),
		).rejects.toMatchObject({ code: "PROVISIONING_CONFLICT" });
		expect(await kept.facts()).toEqual(facts);
	});

	it("reuses the provider's answer when another command writes first", async () => {
		const kept = await trial();
		kept.verifyOwnership.mockImplementationOnce(async () => {
			await kept.apply({
				kind: "ObserveClaimItem",
				itemId: "app",
				observedStatus: "claimed",
				at: CREATED,
			});
			return { verified: true, evidenceRef: "evidence://neon/owner-1" };
		});
		for (let attempt = 0; attempt < 2; attempt += 1)
			expect(await kept.claim("finalize", CREATED, "app")).toMatchObject({
				code: "HOBO_CLAIM_FINALIZED",
			});
		expect(kept.verifyOwnership).toHaveBeenCalledTimes(1);
	});

	it("keeps recorded ownership when a slower check of the same item fails", async () => {
		const kept = await trial();
		kept.verifyOwnership.mockImplementationOnce(async () => {
			await kept.apply({
				kind: "VerifyOwnership",
				itemId: "app",
				verified: true,
				evidenceRef: "evidence://neon/owner-1",
				creatorAuthorityAfterClaim: "absent",
			});
			return { verified: false, evidenceRef: "evidence://neon/refused" };
		});
		expect(await kept.claim("finalize", CREATED, "app")).toMatchObject({
			code: "HOBO_CLAIM_FINALIZED",
		});
		expect(count(await kept.facts(), "ClaimRepairRequested")).toBe(0);
	});

	it("completes an item the provider reported again after it was verified", async () => {
		const kept = await trial();
		await kept.apply({
			kind: "VerifyOwnership",
			itemId: "app",
			verified: true,
			evidenceRef: "evidence://neon/owner-1",
			creatorAuthorityAfterClaim: "absent",
		});
		await kept.apply({
			kind: "ObserveClaimItem",
			itemId: "app",
			observedStatus: "claimed",
			at: CREATED,
		});
		expect(await kept.claim("finalize", CREATED, "app")).toMatchObject({
			code: "HOBO_CLAIM_FINALIZED",
		});
	});

	it("says when the trial ends", async () => {
		const kept = await trial();
		expect(await kept.claim("status", CREATED)).toMatchObject({
			message: expect.stringContaining(new Date(DEADLINE).toISOString()),
			data: { trialEndsAt: DEADLINE },
		});
	});

	it("reports the resources nobody claimed next to the kept ones", async () => {
		const kept = await trial();
		await kept.apply({
			kind: "RecordProvisionedSubject",
			subjectRef: "resource://neon/extra",
			subjectKind: "resource",
			providerId: "neon",
			idempotencyKey: "extra",
		});
		await kept.claim("finalize", CREATED, "app");
		expect(await kept.claim("status", DEADLINE)).toMatchObject({
			status: "complete",
			message: expect.stringContaining(
				"1 other resource(s) that nobody claimed are requested for cleanup",
			),
			data: { access: "allowed" },
		});
	});

	it("keeps the address, the conversation and the file checksum", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hobo-keep-"));
		cleanups.push(() => rm(cwd, { recursive: true, force: true }));
		writeFileSync(join(cwd, "hobo.bindle.json"), JSON.stringify(HELLO_BINDLE));
		const upload = join(cwd, "upload.bin");
		writeFileSync(upload, "owner file");
		const runtime = createDefaultYardRuntime();
		cleanups.push(() => (runtime.store as RuntimeLocalEventStore).close());
		const cli = createComposedHoboCli({ yardRuntime: runtime });
		const run = async (...args: string[]) =>
			JSON.parse((await cli.run([...args, "--json"], { cwd })).stdout);
		await run("up");
		await runtime.store.append(
			"conversation:trial",
			[
				{ type: "chat.MessageSent", data: { text: "Remember the blue door." } },
				{ type: "chat.MessageSent", data: { text: "I will." } },
			],
			{
				expectedSeq: 0,
				actor: { kind: "user", id: "visitor" },
				tenant: "default",
			},
		);
		const observe = async () => {
			const { data } = await run("inspect");
			const conversation: unknown[] = [];
			for await (const { data: message } of runtime.store.read(
				"conversation:trial",
			))
				conversation.push(message);
			return {
				resources: data.resources,
				endpoints: data.endpoints,
				conversation,
				checksum: createHash("sha256")
					.update(readFileSync(upload))
					.digest("hex"),
			};
		};
		const before = await observe();
		expect(await run("claim", "acme")).toMatchObject({ status: "claimed" });
		expect(await observe()).toEqual(before);
		expect(before.conversation).toHaveLength(2);
		expect(before.resources).toBeDefined();
	});
});

describe("a trial nobody kept", () => {
	it("closes access and queues cleanup once at the deadline", async () => {
		const lost = await trial();
		for (let attempt = 0; attempt < 3; attempt += 1)
			expect(await lost.claim("status", DEADLINE)).toMatchObject({
				status: "expired",
				data: {
					access: "denied",
					cleanup: [
						{ subjectRef: APP, cleanupPolicy: "delete", dueAt: DEADLINE },
					],
				},
			});
		expect(count(await lost.facts(), "GuestLeaseExpired")).toBe(1);
		expect(await lost.cleanupQueue()).toEqual([APP]);
	});

	it.each(["open", "finalize"] as const)(
		"refuses %s after the deadline without asking the provider",
		async (subcommand) => {
			const lost = await trial();
			expect(await lost.claim(subcommand, DEADLINE, "app")).toMatchObject({
				ok: false,
				status: "expired",
				code: "CLAIM_EXPIRED",
			});
			expect(lost.verifyOwnership).not.toHaveBeenCalled();
			expect(count(await lost.facts(), "OwnershipVerified")).toBe(0);
		},
	);

	it("refuses to open an item without an action once the trial ended", async () => {
		const { oneTimeActionRef: _none, ...withoutAction } = item("app", APP);
		const lost = await trial([withoutAction]);
		expect(await lost.claim("open", DEADLINE, "app")).toMatchObject({
			code: "CLAIM_EXPIRED",
		});
	});

	it("refuses ownership the provider confirms only after the deadline", async () => {
		const lost = await trial();
		let clock = DEADLINE - 1;
		lost.verifyOwnership.mockImplementation(async () => {
			clock = DEADLINE;
			return { verified: true, evidenceRef: "evidence://neon/late" };
		});
		expect(await lost.claimAt(() => clock, "finalize", "app")).toMatchObject({
			code: "CLAIM_EXPIRED",
		});
		expect(count(await lost.facts(), "OwnershipVerified")).toBe(0);
		expect(count(await lost.facts(), "ClaimStatusObserved")).toBe(1);
	});

	it("cannot be finalized after it was destroyed", async () => {
		const lost = await trial();
		await lost.apply({
			kind: "DestroyGuestDeployment",
			deploymentRef: lost.deploymentRef,
		});
		expect(await lost.claim("finalize", CREATED, "app")).toMatchObject({
			code: "CLAIM_EXPIRED",
		});
		expect(lost.verifyOwnership).not.toHaveBeenCalled();
	});

	it("queues a resource that was provisioned again after destruction", async () => {
		const lost = await trial();
		await lost.claim("status", DEADLINE);
		await lost.apply({
			kind: "DestroyGuestDeployment",
			deploymentRef: lost.deploymentRef,
		});
		await lost.apply({
			kind: "RecordProvisionedSubject",
			subjectRef: APP,
			subjectKind: "resource",
			providerId: "neon",
			idempotencyKey: "again",
		});
		expect(await lost.cleanupQueue()).toEqual([APP, APP]);
	});

	it("queues nothing more after a restart", async () => {
		const lost = await trial();
		await lost.claim("status", DEADLINE);
		lost.restart();
		expect(await lost.claim("status", DEADLINE + 1)).toMatchObject({
			data: { access: "denied" },
		});
		expect(await lost.cleanupQueue()).toEqual([APP]);
	});

	it("expires once when two processes notice the deadline together", async () => {
		const lost = await trial();
		const seen = await rebuildClaimState(
			lost.runtime(),
			lost.deploymentRef,
			`${lost.deploymentRef}:0`,
		);
		const settled = await Promise.all([
			expireDueTrial(lost.runtime(), seen, DEADLINE),
			expireDueTrial(lost.runtime(), seen, DEADLINE),
		]);
		expect(settled.map(({ state }) => state.lease?.status)).toEqual([
			"expired",
			"expired",
		]);
		expect(count(await lost.facts(), "GuestLeaseExpired")).toBe(1);
		expect(await lost.cleanupQueue()).toEqual([APP]);
	});
});

describe("a trial kept only in part", () => {
	it("keeps the owned resource, cleans up the other and never reports complete", async () => {
		const split = await trial([item("app", APP), item("db", DATABASE)]);
		await split.claim("finalize", CREATED, "app");
		expect(await split.claim("status", DEADLINE)).toMatchObject({
			status: "expired",
			data: {
				access: "denied",
				bundleStatus: "partially-claimed",
				cleanup: [{ subjectRef: DATABASE }],
			},
		});
		expect(await split.cleanupQueue()).toEqual([DATABASE]);
	});
});

describe("ownership that was not proven", () => {
	it("is not reported as verified while obligations remain", async () => {
		const unproven = await trial([
			{ ...item("app", APP), postClaimActions: ["rotate-binding"] },
		]);
		unproven.verifyOwnership.mockResolvedValue({
			verified: false,
			evidenceRef: "evidence://neon/none",
		});
		expect(await unproven.claim("finalize", CREATED, "app")).toMatchObject({
			ok: false,
			code: "CLAIM_NOT_VERIFIED",
		});
	});
});

describe("hobo claim <account>", () => {
	it.each([
		["that has ended", DEADLINE, "CLAIM_EXPIRED"],
		["whose resources are unverified", CREATED, "CLAIM_NOT_VERIFIED"],
	])("cannot bind a trial %s", async (_state, at, code) => {
		const cwd = mkdtempSync(join(tmpdir(), "hobo-bind-"));
		cleanups.push(() => rm(cwd, { recursive: true, force: true }));
		writeFileSync(join(cwd, "hobo.bindle.json"), JSON.stringify(HELLO_BINDLE));
		const runtime = createDefaultYardRuntime();
		cleanups.push(() => (runtime.store as RuntimeLocalEventStore).close());
		const cli = createComposedHoboCli({ yardRuntime: runtime });
		const run = async (...args: string[]) =>
			JSON.parse((await cli.run([...args, "--json"], { cwd })).stdout);
		await run("up");
		const deploymentRef = deploymentIdFor(cwd);
		await applyClaimCommand(
			runtime,
			await rebuildClaimState(runtime, deploymentRef, `${deploymentRef}:0`),
			{ kind: "ReserveGuestLease", lease: leaseOf(deploymentRef) },
		);
		vi.useFakeTimers({ now: at, toFake: ["Date"] });
		cleanups.push(() => vi.useRealTimers());
		expect(await run("claim", "acme")).toMatchObject({
			ok: false,
			code,
		});
	});
});
