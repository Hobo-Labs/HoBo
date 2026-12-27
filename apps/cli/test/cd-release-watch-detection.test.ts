import type { ReconcilerLease } from "@hobo/cd-core";
import {
	createReleaseIncidents,
	type ReleaseIncidentNotice,
	type ReleaseWatchOutcome,
} from "@hobo/cd-core/telemetry";
import { expect, it, vi } from "vitest";
import { DELIVERY_MODULE_TOPOLOGY_EXPORTS } from "../src/cd-delivery-module.js";
import { parseReleaseWatches } from "../src/cd-release-watch.js";
import {
	campId,
	canaryWorld,
	type Health,
	refusedTrial,
	trialSubject,
} from "./support/cd-canary-world.js";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

it("reports how long a regression, provider fault, blackout and worker restart take to detect and to recover from", async ({
	onTestFinished,
	annotate,
}) => {
	const w = await canaryWorld("shadow", onTestFinished, {});
	vi.useFakeTimers({
		toFake: ["Date"],
		now: Math.ceil(w.seededAtMs / MINUTE_MS) * MINUTE_MS,
	});
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const notices: ReleaseIncidentNotice[] = [];
	const outcomes: ReleaseWatchOutcome[] = [];
	let fence = 0n;
	async function start() {
		const host = await w.open(Date.now);
		fence += 1n;
		const lease = {
			reconcilerId: "conductor" as ReconcilerLease["reconcilerId"],
			campId,
			holderId: "stand-in",
			fence: fence as ReconcilerLease["fence"],
			expiresAtMs: Number.MAX_SAFE_INTEGER,
		};
		const [watch] = host.releaseWatches ?? [];
		if (!watch) throw new Error("No release watch.");
		const conductor = host.conductor([campId]);
		await conductor.reconcileOnce(campId, host.ctx);
		await trialSubject(host);
		const incidents = createReleaseIncidents(
			{
				...watch,
				notify: async (notice, ctx) => {
					await watch.notify(notice, ctx);
					notices.push(notice);
				},
				onOutcome: (outcome) => {
					watch.onOutcome?.(outcome);
					outcomes.push(outcome);
				},
			},
			{
				store: host.store,
				tenant: host.ctx.tenant,
				principal: host.ctx.principal,
				desired: host.cd.desired,
				lease: () => lease,
			},
		);
		return async () => {
			await conductor.reconcileOnce(campId, host.ctx);
			const { status } = await incidents.observe(host.ctx);
			await incidents.deliver(host.ctx);
			return status;
		};
	}
	let step = await start();
	async function until(done: () => boolean) {
		for (let tick = 0; tick < 120; tick++) {
			await step();
			if (done()) return Date.now();
			vi.setSystemTime(Date.now() + 10 * SECOND_MS);
		}
		throw new Error(`Still ${await step()} after twenty minutes`);
	}
	const minute = () => {
		vi.setSystemTime(Math.ceil(Date.now() / MINUTE_MS) * MINUTE_MS);
		return Date.now();
	};
	async function measured(health: Health, during?: () => Promise<void>) {
		const [told, ended] = [notices.length, outcomes.length];
		const from = minute();
		w.faults.push({ fromMs: from, health });
		await during?.();
		const detected = (await until(() => notices.length > told)) - from;
		const cleared = minute();
		w.faults.push({ fromMs: cleared, health: "healthy" });
		const recovered = (await until(() => outcomes.length > ended)) - cleared;
		expect(notices.length).toBe(told + 1);
		expect(outcomes.at(-1)?.result).toBe("recovered");
		return {
			signal: notices.at(-1)?.signal,
			detected: detected / SECOND_MS,
			recovered: recovered / SECOND_MS,
		};
	}

	const settled = Date.now() + 8 * MINUTE_MS;
	await until(() => Date.now() >= settled);
	expect(notices).toEqual([]);
	const report = {
		regression: await measured("regression"),
		providerFault: await measured("provider-fault"),
		blackout: await measured("blackout"),
		workerRestart: await measured("regression", async () => {
			vi.setSystemTime(Date.now() + 2 * MINUTE_MS);
			step = await start();
		}),
	};
	await annotate(JSON.stringify(report), "seconds");
	expect(report).toEqual({
		regression: { signal: "application", detected: 190, recovered: 550 },
		providerFault: { signal: "infrastructure", detected: 130, recovered: 490 },
		blackout: { signal: "telemetry-gap", detected: 10, recovered: 550 },
		workerRestart: { signal: "telemetry-gap", detected: 120, recovered: 550 },
	});
}, 60_000);

it.each([
	[
		"supervised response in production",
		{
			station: "production",
			watch: { camp: "edge/production", response: "supervised" as const },
		},
		"is not a staging Camp",
	],
	["a simulated host", { simulate: true, watch: {} }, "simulated host"],
	[
		"a Camp without a traffic route",
		{ watch: { camp: "other/staging" } },
		"no Station traffic route",
	],
	[
		"an undeclared Camp",
		{ watch: { camp: "edge/elsewhere" } },
		"is not declared",
	],
	[
		"a canary trial on the same Camp",
		{ trial: {}, watch: {} },
		"both a canary trial and a release watch",
	],
])("refuses to start a release watch with %s", async (_, change, message) => {
	const refused = await refusedTrial({ trial: null, ...change });
	expect(JSON.stringify(refused)).toContain("cd-topology-invalid");
	expect(JSON.stringify(refused)).toContain(message);
});

it("starts an observing release watch on a production Camp", async () => {
	expect(
		await refusedTrial({
			trial: null,
			station: "production",
			watch: { camp: "edge/production" },
		}),
	).toEqual([]);
});

it("needs on-call paging on the host, but not to answer from another shell", async () => {
	const watch = { notify: "on-call" as const };
	expect(await refusedTrial({ trial: null, watch })).toEqual([]);
	expect(await refusedTrial({ trial: null, watch, host: true })).toMatchObject([
		{ message: expect.stringContaining("on-call paging is not configured") },
	]);
});

it("applies a pipeline from a module that also declares a release watch", () => {
	expect(DELIVERY_MODULE_TOPOLOGY_EXPORTS).toContain("releaseWatches");
});

it("refuses a release watch that is not declared fully", () => {
	const availability = {
		baseline: "https://checkout.example.test/",
		candidate: "https://checkout.example.test/new",
	};
	const watch = {
		camp: "edge/staging",
		errors: {
			endpoint: "http://127.0.0.1:9090",
			rate: 'errors{build="$build"}[1m]',
			requests: 'requests{build="$build"}[1m]',
			limit: 0.05,
			minRequests: 100,
		},
		availability,
		reconciliation: { maxLagSeconds: 120 },
	};
	expect(parseReleaseWatches([watch])).toHaveLength(1);
	expect(() => parseReleaseWatches([watch, watch])).toThrow("repeats a Camp");
	for (const change of [
		{ response: "automatic" },
		{ availability: { ...availability, candidate: availability.baseline } },
		{
			availability: {
				...availability,
				candidate: "https://checkout.example.test:443/",
			},
		},
		{
			availability: {
				...availability,
				candidate: "https://checkout.example.test:99999/",
			},
		},
		{
			availability: { ...availability, candidate: "http://checkout.example/" },
		},
		{ errors: { ...watch.errors, rate: "errors[1m]" } },
	])
		expect(() => parseReleaseWatches([{ ...watch, ...change }])).toThrow(
			"releaseWatches[0]",
		);
});

it("keeps a release watch from stopping another Camp or a completed split", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("manual", onTestFinished, {
		response: "supervised",
	});
	const host = await w.open(w.clock);
	const { cd, ctx } = host;
	const [watch] = host.releaseWatches ?? [];
	if (!watch?.actions) throw new Error("No supervised watch.");
	const { promotionId } = await trialSubject(host);
	const promotion = await cd.promotions.get(promotionId);
	if (!promotion) throw new Error("No promotion.");
	const proposal = {
		verb: "abort",
		id: promotionId,
		reason: "Release watch incident in staging",
	} as const;
	const requester = { ...ctx, principal: watch.agent };
	const get = vi.spyOn(cd.promotions, "get");
	try {
		get.mockResolvedValueOnce({
			...promotion,
			targetCampIds: [campId, "edge/production"],
		});
		expect(await watch.actions.propose(proposal, requester)).toMatchObject({
			ok: false,
		});
	} finally {
		get.mockRestore();
	}
	expect(await cd.deliveryActions.proposals()).toEqual([]);
	const result = await watch.actions.propose(proposal, requester);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	const live = vi.spyOn(cd.rollouts.trials, "live");
	try {
		live.mockResolvedValue(undefined);
		expect(
			await cd.deliveryActions.dispatch(
				{ verb: "approve", id: result.value.id },
				ctx,
			),
		).toMatchObject({ ok: false });
		expect(await cd.deliveryActions.proposals()).toMatchObject([
			{ state: "awaiting-approval" },
		]);
		expect(
			await watch.actions.propose(
				{ ...proposal, reason: "No traffic split" },
				requester,
			),
		).toMatchObject({ ok: false });
	} finally {
		live.mockRestore();
	}
	expect(await cd.deliveryActions.proposals()).toHaveLength(1);
}, 60_000);

it("finishes an approved abort that a crash interrupted", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("manual", onTestFinished, {
		response: "supervised",
	});
	const host = await w.open(w.clock);
	const { cd, ctx } = host;
	const [watch] = host.releaseWatches ?? [];
	if (!watch?.actions) throw new Error("No supervised watch.");
	const { promotionId } = await trialSubject(host);
	const asked = await watch.actions.propose(
		{ verb: "abort", id: promotionId, reason: "Release watch incident" },
		{ ...ctx, principal: watch.agent },
	);
	if (!asked.ok) throw new Error(JSON.stringify(asked.reasons));
	const { id } = asked.value;
	const approve = () =>
		cd.deliveryActions.dispatch({ verb: "approve", id }, ctx);
	const append = host.store.append.bind(host.store);
	const crash = vi
		.spyOn(host.store, "append")
		.mockImplementation(async (stream, events, options) => {
			if (events.some(({ type }) => type === "delivery.ActionSettled"))
				throw new Error("crash");
			return append(stream, events, options);
		});
	try {
		expect(await approve()).toMatchObject({
			reasons: [{ code: "delivery-action-unrecorded" }],
		});
	} finally {
		crash.mockRestore();
	}
	expect(await cd.deliveryActions.proposals()).toMatchObject([
		{ state: "approved" },
	]);
	expect(await approve()).toMatchObject({ ok: true });
	expect(await cd.deliveryActions.proposals()).toMatchObject([
		{ state: "settled" },
	]);
}, 60_000);
