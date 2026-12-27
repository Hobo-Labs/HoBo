import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BOX_ISOLATED_RUNNER_LABEL,
	DEFAULT_FLEET_MIN_FREE_RUNNERS,
	DEFAULT_ROUTING_STALL_MS,
	DEFAULT_SELF_UPDATE_INTERVAL_HOURS,
	DEFAULT_TRUNK_HEADROOM_FLEET_DEFER_MS,
	parseCiRunnerRouting,
	parseRunnerRouting as parseWithZod,
	ROUTING_HOLD_ENTER_MS,
	ROUTING_HOLD_EXIT_MS,
	readBoxRoutingPolicy,
	resolveWorkerSlotConfig,
	resolveWorkerStorePlan,
} from "#hobo/ci-gh-actions";
import {
	DEFAULT_GITHUB_MACHINE_TYPE,
	LOCAL_HOST_RUNNER_LABEL,
} from "#hobo/ci-runner-catalog/runner-tiers";
import { DEFAULT_REUSE_MERGE_QUEUE } from "../ci/merge-queue-reuse.mts";
import { mainWorkspaceParallelCap } from "../ci/plan-main-workspace-shards.mts";
import { fleetLabelFor, parseRouteMode } from "../ci/route-runner.mts";
import {
	parseRunnerRouting,
	readRunnerRouting,
} from "../ci/runner-routing.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { withFields } from "./support/json-overlay.ts";

readsLiveTree(
	"packages/internal/providers/ci/gh-actions/data-models/fixtures/**",
);

const repoFile = (path: string) =>
	readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const FIXTURES =
	"packages/internal/providers/ci/gh-actions/data-models/fixtures";
const fixtureNames = (kind: "valid" | "invalid", prefix: string) =>
	readdirSync(new URL(`../../${FIXTURES}/${kind}`, import.meta.url))
		.filter((name) => name.startsWith(prefix))
		.sort();
const fixture = (kind: "valid" | "invalid", name: string) =>
	repoFile(`${FIXTURES}/${kind}/${name}`);

const committedText = repoFile(".hobo/ci.json");
const committed = readRunnerRouting(committedText);
describe("the dependency-free routing reader", () => {
	it("uses Node's built-ins only, so the route job's sparse checkout can run it", () => {
		const imports = [
			...repoFile("scripts/ci/runner-routing.mts").matchAll(
				/^import .* from "([^"]+)";$/gmu,
			),
		].map((match) => match[1]);
		assert.deepEqual(
			imports.filter((name) => !name?.startsWith("node:")),
			[],
		);
	});

	it("reads the committed runnerRouting and its labels", () => {
		assert.ok(committed);
		assert.deepEqual(Object.values(committed.labels).sort(), [
			"hobo",
			"hobo-box",
			"hobo-local-host",
			"hobo-trunk",
			"ubuntu-24.04",
		]);
	});

	it("agrees with the zod parser on every policy fixture and the committed file", () => {
		for (const kind of ["valid", "invalid"] as const)
			for (const name of fixtureNames(kind, "runner-routing")) {
				const value = JSON.parse(fixture(kind, name));
				const mine = parseRunnerRouting(value);
				assert.deepEqual(mine, parseWithZod(value), name);
				assert.equal(mine !== undefined, kind === "valid", name);
			}
		assert.deepEqual(committed, parseCiRunnerRouting(committedText));
	});

	it("refuses a policy the zod parser refuses", () => {
		const base = JSON.parse(fixture("valid", "runner-routing.json"));
		assert.ok(parseRunnerRouting(withFields(base, {})));
		assert.ok(parseWithZod(withFields(base, {})));
		const variants = [
			withFields(base, { extra: true }),
			withFields(base, { localRunner: "false" }),
			withFields(base, { queue: { ...base.queue, maxQueued: 0 } }),
			withFields(base, { queue: { ...base.queue, maxQueued: 1001 } }),
			withFields(base, { queue: { ...base.queue, maxWaitSeconds: 1.5 } }),
			withFields(base, { labels: { ...base.labels, github: "Ubuntu-24.04" } }),
			withFields(base, { box: { ...base.box, trunkLend: true } }),
			withFields(base, { box: { ...base.box, jobAdmission: "poll" } }),
			withFields(base, { box: { ...base.box, slots: 65 } }),
			withFields(base, { mainWorkspaceParallelCap: 33 }),
			withFields(base, {
				mergeGroup: { reusePrFabric: "false", minPoolHealth: "healthy" },
			}),
			withFields(base, { mergeGroup: { reusePrFabric: false } }),
			withFields(base, {
				mergeGroup: { reusePrFabric: false, minPoolHealth: "down" },
			}),
			withFields(base, { mergeGroup: null }),
			withFields(base, {
				mergeGroup: {
					reusePrFabric: true,
					minPoolHealth: "healthy",
					extra: true,
				},
			}),
			withFields(base, {
				externalPools: [{ labels: [], runnerNamePrefix: "a", maxRunners: 1 }],
			}),
			withFields(base, { verdict: { ...base.verdict, stallMs: 1000 } }),
			null,
			[],
		];
		for (const variant of variants) {
			assert.equal(parseRunnerRouting(variant), undefined);
			assert.equal(parseWithZod(variant), undefined);
		}
		assert.equal(readRunnerRouting("{}"), undefined);
		assert.equal(readRunnerRouting("not json"), undefined);
		assert.equal(readRunnerRouting(undefined), undefined);
	});

	it("requires complete routing policies in both parsers", () => {
		for (const sample of [
			{},
			{ mergeGroup: {} },
			{ box: { slots: 1 } },
			{ queue: { maxQueued: 64 } },
		]) {
			assert.equal(parseRunnerRouting(sample), undefined);
			assert.equal(parseWithZod(sample), undefined);
		}
		const fixturePolicy = JSON.parse(fixture("valid", "runner-routing.json"));
		const { mergeGroup: _omitted, ...absent } = fixturePolicy;
		assert.equal(parseRunnerRouting(absent), undefined);
		assert.deepEqual(
			parseRunnerRouting(
				withFields(fixturePolicy, {
					mergeGroup: { reusePrFabric: false, minPoolHealth: "degraded" },
				}),
			)?.mergeGroup,
			{ reusePrFabric: false, minPoolHealth: "degraded" },
		);
	});
});

describe("committed runnerRouting across the box, relay and runner workflow", () => {
	const daemon = repoFile(
		"packages/internal/providers/ci/gh-actions/scripts/isolated-worker-daemon-main.mts",
	);

	it("box: the daemon reads the exact policy committed in its checkout", () => {
		assert.ok(committed);
		assert.match(daemon, /readBoxRoutingPolicy\(checkoutRoot\)/u);
		assert.deepEqual(
			committed,
			readBoxRoutingPolicy(fileURLToPath(new URL("../..", import.meta.url)))
				.policy,
		);
	});

	it("uses the committed pin and class labels", () => {
		assert.ok(committed);
		assert.equal(committed.pin, parseRouteMode(undefined));
		assert.equal(fleetLabelFor("pull_request", committed.labels), "hobo");
		assert.equal(fleetLabelFor("push", committed.labels), "hobo-trunk");
		assert.equal(committed.labels.github, DEFAULT_GITHUB_MACHINE_TYPE);
		assert.equal(committed.labels.local, LOCAL_HOST_RUNNER_LABEL);
		assert.equal(committed.labels.box, BOX_ISOLATED_RUNNER_LABEL);
		assert.equal(committed.boxRunner, false);
		assert.deepEqual(committed.queue, { maxWaitSeconds: 120, maxQueued: 32 });
	});

	it("main gate: the plan's parallel cap and merge-queue reuse", () => {
		assert.ok(committed);
		assert.equal(committed.mainGate.reuseMergeQueue, DEFAULT_REUSE_MERGE_QUEUE);
		assert.equal(committed.mainWorkspaceParallelCap, 4);
		assert.equal(
			mainWorkspaceParallelCap(committed),
			committed.mainWorkspaceParallelCap,
		);
	});

	it("verdict: the reporter's free-runner floor, hysteresis and pools", () => {
		assert.ok(committed);
		assert.equal(
			committed.verdict.minFreeRunners,
			DEFAULT_FLEET_MIN_FREE_RUNNERS,
		);
		assert.equal(committed.verdict.enterMs, ROUTING_HOLD_ENTER_MS);
		assert.equal(committed.verdict.exitMs, ROUTING_HOLD_EXIT_MS);
		assert.deepEqual(committed.externalPools, [
			{
				labels: ["hobo-agent37"],
				runnerNamePrefix: "hobo-a37-",
				maxRunners: 8,
			},
			{
				labels: ["hobo-arc"],
				runnerNamePrefix: "hobo-arc-",
				maxRunners: 4,
			},
		]);
		assert.equal(committed.verdict.stallMs, DEFAULT_ROUTING_STALL_MS);
		assert.equal(committed.verdict.stallMs, 10 * 60_000);
	});

	it("box: two merge-group leases, and otherwise the daemon's own slot split and admission", () => {
		assert.ok(committed);
		const slots = resolveWorkerSlotConfig({});
		assert.deepEqual(
			{
				slots: committed.box.slots,
				trunkSlots: committed.box.trunkSlots,
				mergeGroupLeases: committed.box.mergeGroupLeases,
				prCapWithTrunk: committed.box.prCapWithTrunk,
			},
			{ ...slots, mergeGroupLeases: 2 },
		);
		assert.equal(
			committed.box.jobAdmission,
			resolveWorkerStorePlan({}, "/home/box").admission,
		);
		assert.equal(committed.box.capacityVolatilityMb, 1024);
		assert.equal(committed.box.trunkLend, 0);
		assert.equal(
			committed.box.trunkHeadroomFleetDeferMs,
			DEFAULT_TRUNK_HEADROOM_FLEET_DEFER_MS,
		);
	});

	it("self-update: on, every three hours (ADR-0181, 3.8)", () => {
		assert.ok(committed);
		assert.deepEqual(committed.selfUpdate, {
			enabled: true,
			intervalHours: DEFAULT_SELF_UPDATE_INTERVAL_HOURS,
		});
		assert.equal(DEFAULT_SELF_UPDATE_INTERVAL_HOURS, 3);
	});
});
