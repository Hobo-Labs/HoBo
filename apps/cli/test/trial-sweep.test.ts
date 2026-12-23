import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaimCommand, GuestLease } from "@hobo/claims";
import type { YardRuntime } from "@hobo/commands";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	applyClaimCommand,
	loadClaimState,
	rebuildClaimState,
} from "../src/claim-plane.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { createServeControlCommand } from "../src/serve-control-command.js";
import {
	sweepTrials,
	type TrialResourceRemover,
	type TrialSweepInput,
	type TrialSweepReport,
	trialCleanupStatus,
} from "../src/trial-sweep.js";
import { parsedInput } from "./support/parsed-input.js";

const CREATED = Date.UTC(2026, 0, 5, 12);
const DEADLINE = CREATED + 3_600_000;
const APP = "yard://vercel/trial-1";
const TRIAL = "trial-app";
const RETRY = 900_000;

const runtimes: YardRuntime[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const runtime of runtimes.splice(0))
		await (runtime.store as RuntimeLocalEventStore).close();
});

const lease = (over: Partial<GuestLease>): GuestLease => ({
	schemaVersion: "hobo.guest-lease/v1",
	id: "lease-1",
	subjectRef: TRIAL,
	bootstrapStrategyRef: "bootstrap.vercel.sponsored/v1",
	bootstrapClass: "sponsor",
	createdAt: CREATED,
	expiresAt: DEADLINE,
	claimBy: DEADLINE,
	renewable: false,
	renewalCount: 0,
	costCapRef: "cost-cap://sponsor/trials",
	cleanupPolicy: "delete",
	status: "active",
	fencingToken: `${TRIAL}:0`,
	...over,
});

const claimItem = {
	id: "app",
	subjectRef: APP,
	subjectKind: "resource",
	providerId: "vercel",
	claimStrategyRef: "claim.vercel.transfer/v1",
	mode: "resource-claim",
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "rotated",
	},
	creatorAuthorityAfterClaim: "absent",
	verificationRef: "verify.vercel.ownership/v1",
	postClaimActions: [],
	completedPostClaimActions: [],
	status: "pending",
} as const;

const provision = (key: string): ClaimCommand => ({
	kind: "RecordProvisionedSubject",
	subjectRef: APP,
	subjectKind: "resource",
	providerId: "vercel",
	idempotencyKey: key,
});

const observe = (observedStatus: "claimed"): ClaimCommand => ({
	kind: "ObserveClaimItem",
	itemId: "app",
	observedStatus,
	at: CREATED,
});

async function collectSweep(input: Omit<TrialSweepInput, "report">) {
	const reports: TrialSweepReport[] = [];
	await sweepTrials({ ...input, report: (report) => reports.push(report) });
	return reports;
}

async function trial(over: Partial<GuestLease> = {}) {
	const runtime = createDefaultYardRuntime();
	runtimes.push(runtime);
	const apply = async (command: ClaimCommand) =>
		applyClaimCommand(
			runtime,
			await rebuildClaimState(runtime, TRIAL, `${TRIAL}:0`),
			command,
		);
	await apply({ kind: "ReserveGuestLease", lease: lease(over) });
	await apply(provision("first"));
	await apply({
		kind: "AttachClaimBundle",
		bundle: {
			schemaVersion: "hobo.claim-bundle/v1",
			id: "bundle-1",
			deploymentRef: TRIAL,
			items: [claimItem],
			dependencyEdges: [],
			atomicity: "single-resource",
			compensation: {
				onTimeout: "destroy",
				onPartialClaim: "continue-and-repair",
			},
			status: "pending",
		},
	});
	const vercel = vi.fn<TrialResourceRemover>(async () => "removed");
	return {
		runtime,
		apply,
		vercel,
		sweep: (at: number, removers = { vercel }) =>
			collectSweep({ runtime, now: () => at, removers }),
		status: async () =>
			trialCleanupStatus(
				runtime,
				(await loadClaimState(runtime, TRIAL, DEADLINE)).state,
			),
	};
}

describe("sweeping trials", () => {
	it("does nothing before the deadline", async () => {
		const { sweep, vercel } = await trial();
		expect(await sweep(DEADLINE - 1)).toEqual([]);
		expect(vercel).not.toHaveBeenCalled();
	});

	it("expires a due trial nobody asked about and removes its resource once", async () => {
		const { sweep, vercel, runtime } = await trial();
		expect(await sweep(DEADLINE)).toMatchObject([
			{ deploymentRef: TRIAL, outcome: "removed" },
		]);
		expect(await sweep(DEADLINE + 1)).toEqual([]);
		expect(vercel).toHaveBeenCalledTimes(1);
		const { state } = await loadClaimState(runtime, TRIAL, DEADLINE);
		expect(state.lease?.status).toBe("expired");
	});

	it("never asks to remove a resource the claim records as claimed", async () => {
		const { apply, sweep, vercel } = await trial();
		await apply(observe("claimed"));
		expect(await sweep(DEADLINE)).toEqual([]);
		expect(vercel).not.toHaveBeenCalled();
	});

	it("leaves a resource alone for good once the provider says it is claimed", async () => {
		const { runtime, sweep, vercel } = await trial();
		vercel.mockResolvedValueOnce("claimed");
		expect(await sweep(DEADLINE)).toMatchObject([{ outcome: "claimed" }]);
		const { state } = await loadClaimState(runtime, TRIAL, DEADLINE);
		expect(state.bundle?.items).toMatchObject([
			{ status: "expired", providerReportedClaim: true },
		]);
		expect(await sweep(DEADLINE + 2 * RETRY)).toEqual([]);
		expect(vercel).toHaveBeenCalledTimes(1);
	});

	it("keeps cleaning up after one resource cannot be recorded", async () => {
		const { apply, runtime, vercel } = await trial();
		await apply(provision("retry"));
		const store: YardRuntime["store"] = {
			...runtime.store,
			append: async (stream, events, options) => {
				if (JSON.stringify(events).includes('"provisioningKey":"first"'))
					throw new Error("disk full");
				return runtime.store.append(stream, events, options);
			},
		};
		expect(
			await collectSweep({
				runtime: { ...runtime, store },
				now: () => DEADLINE,
				removers: { vercel },
			}),
		).toMatchObject([
			{ provisioningKey: "first", outcome: "failed" },
			{ provisioningKey: "retry", outcome: "removed" },
		]);
		expect(vercel).toHaveBeenCalledTimes(1);
	});

	it("skips a resource whose claim is reported after the trial expired", async () => {
		const { apply, runtime, sweep, vercel } = await trial();
		await loadClaimState(runtime, TRIAL, DEADLINE);
		await apply(observe("claimed"));
		expect(await sweep(DEADLINE)).toEqual([]);
		expect(vercel).not.toHaveBeenCalled();
	});

	it("reports a failed removal once, without provider text, and retries it later", async () => {
		const { sweep, vercel, status } = await trial();
		vercel.mockRejectedValue(new TypeError("token abc123 refused"));
		expect(await sweep(DEADLINE)).toMatchObject([{ outcome: "failed" }]);
		expect(await sweep(DEADLINE + 1)).toEqual([]);
		expect(vercel).toHaveBeenCalledTimes(1);
		expect(await status()).toMatchObject([{ outcome: "failed" }]);
		expect(JSON.stringify(await status())).not.toContain("abc123");
		expect(await sweep(DEADLINE + RETRY)).toEqual([]);
		vercel.mockResolvedValue("removed");
		expect(await sweep(DEADLINE + 2 * RETRY)).toMatchObject([
			{ outcome: "removed" },
		]);
		expect(vercel).toHaveBeenCalledTimes(3);
	});

	it("lets one of two sweeps running at once remove a resource", async () => {
		const { sweep, vercel } = await trial();
		await sweep(DEADLINE - 1);
		const reports = await Promise.all([sweep(DEADLINE), sweep(DEADLINE)]);
		expect(vercel).toHaveBeenCalledTimes(1);
		expect(reports.flat()).toHaveLength(1);
	});

	it("stops waiting for a provider when it is told to stop, without calling that a failure", async () => {
		const { runtime, status } = await trial();
		const stop = new AbortController();
		const hung: TrialResourceRemover = () => {
			stop.abort();
			return new Promise(() => {});
		};
		expect(
			await collectSweep({
				runtime,
				now: () => DEADLINE,
				removers: { vercel: hung },
				signal: stop.signal,
			}),
		).toEqual([]);
		expect(await status()).toMatchObject([{ outcome: "pending" }]);
	});

	it("says when HoBo cannot remove a provider's resource", async () => {
		const { runtime, status } = await trial();
		expect(await status()).toMatchObject([{ outcome: "pending" }]);
		await collectSweep({ runtime, now: () => DEADLINE, removers: {} });
		expect(await status()).toMatchObject([
			{
				outcome: "unsupported",
				reason:
					"HoBo cannot remove vercel trial resources yet; confirm at the provider that nobody claimed it before removing it there",
			},
		]);
	});

	it("removes every resource provisioned for one subject", async () => {
		const { apply, sweep, vercel } = await trial();
		await apply(provision("retry"));
		await sweep(DEADLINE);
		expect(
			vercel.mock.calls.map(([{ provisioningKey }]) => provisioningKey),
		).toEqual(["first", "retry"]);
	});

	it("expires every due trial even when no time is left for removals", async () => {
		const { runtime, vercel } = await trial();
		let reads = 0;
		expect(
			await collectSweep({
				runtime,
				now: () => DEADLINE + 60_000 * Math.max(0, reads++ - 1),
				removers: { vercel },
			}),
		).toEqual([]);
		expect(vercel).not.toHaveBeenCalled();
		expect(
			(await rebuildClaimState(runtime, TRIAL, `${TRIAL}:0`)).state.lease
				?.status,
		).toBe("expired");
	});

	it("does not delete what the provider retains", async () => {
		const { sweep, vercel } = await trial({
			cleanupPolicy: "retain-until-provider-expiry",
		});
		expect(await sweep(DEADLINE)).toMatchObject([{ outcome: "held" }]);
		expect(vercel).not.toHaveBeenCalled();
	});
});

describe("hobo serve control", () => {
	const serve = async (args: { home: string; HOBO_HOME: string }) => {
		const lines: string[] = [];
		const sweeps = vi.fn(
			async (
				_signal: AbortSignal,
				report: (report: TrialSweepReport) => void,
			) =>
				report({
					deploymentRef: TRIAL,
					subjectRef: APP,
					provisioningKey: "first",
					outcome: "failed",
					reason: "the vercel removal failed (TypeError)",
				}),
		);
		const listening = createServeControlCommand({
			env: { HOBO_HOME: args.HOBO_HOME },
			port: 0,
			log: (line) => lines.push(line),
			sweepTrials: sweeps,
		}).run(parsedInput("serve", ["control"], { home: args.home }) as never);
		await vi.waitFor(() =>
			expect(lines.some((line) => line.startsWith("hobo trials:"))).toBe(true),
		);
		process.emit("SIGTERM");
		expect(await listening).toMatchObject({ ok: true });
		return { lines, sweeps };
	};
	const withHomes = async (
		run: (home: string, other: string) => Promise<void>,
	) => {
		const root = mkdtempSync(join(tmpdir(), "hobo-sweep-"));
		try {
			await run(join(root, "home"), join(root, "other"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	it("sweeps while it serves, reports what failed and stops cleanly", () =>
		withHomes(async (home) => {
			const { lines } = await serve({ home, HOBO_HOME: home });
			expect(lines).toContain(
				`hobo trials: ${TRIAL} cleanup failed for ${APP}: the vercel removal failed (TypeError)`,
			);
		}));

	it.each([
		["another home", (other: string) => other],
		["a default home that cannot be resolved", () => "./relative"],
	])("does not sweep when HOBO_HOME is %s", (_case, defaultHome) =>
		withHomes(async (home, other) => {
			const { sweeps } = await serve({ home, HOBO_HOME: defaultHome(other) });
			expect(sweeps).not.toHaveBeenCalled();
		}),
	);
});
