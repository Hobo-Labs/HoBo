import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { globSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { diagnosticKey } from "./diagnostic-inputs.mts";
import { freshProver } from "./fresh-prover.mts";

import { withProviderKeys } from "./provider-keys.mts";

const args = process.argv.slice(2);
const receipts = new Map(
	Object.entries(
		JSON.parse(
			readFileSync(
				new URL("./diagnostic-receipts.json", import.meta.url),
				"utf8",
			),
		),
	),
);
const expected = new Map<string, ReturnType<typeof review>>(
	Object.entries(
		JSON.parse(
			readFileSync(
				new URL("./aggregate-coverage.json", import.meta.url),
				"utf8",
			),
		),
	),
);
const sources = new Map<string, URL>();
for (const root of ["../", "../../../ci/gh-actions/"]) {
	const cwd = new URL(root, import.meta.url);
	for (const path of globSync("src/domain/**/*.aggregate.ts", { cwd })) {
		const name = basename(path, ".aggregate.ts");
		if (["JobDispatch", "ProviderConnection", "RoutingSignal"].includes(name))
			continue;
		ok(!sources.has(name), name);
		sources.set(
			name,
			new URL(path.replace(/^src/, "dist").replace(/\.ts$/, ".js"), cwd),
		);
	}
}
deepStrictEqual([...sources.keys()].sort(), [...expected.keys()].sort());

type Group = { tags: readonly string[]; opaque: readonly string[] };
const retryChecks = ["relayDistinctDeliveries", "relayUniqueRetryJobs"];
const orderChecks = ["relayUniqueOrders"];
const accountingChecks = [
	"stationFundedReservations",
	"stationPayerBalance",
	"stationUniqueJobs",
	"stationUniquePayers",
	"stationUniqueSlots",
];
const groups = new Map<string, readonly Group[]>(
	Object.entries({
		StationFleet: [
			{
				tags: ["ConfigureStationBudget"],
				opaque: [
					...accountingChecks,
					"stationPoolOccupancy",
					"stationUniquePools",
				],
			},
			{
				tags: ["RegisterRunnerPool", "SetRunnerPoolHealth"],
				opaque: accountingChecks,
			},
			{ tags: ["ReserveBalancedSlot", "ReleaseBalancedSlot"], opaque: [] },
		],
		GhRelayRouter: [
			{ tags: ["ConfigureGhRunnerOrder"], opaque: retryChecks },
			{
				tags: [
					"SyncGhMinutesUsage",
					"SyncGhProviderSpend",
					"RecordGhProviderMiss",
					"ClearGhProviderHealth",
				],
				opaque: [...orderChecks, ...retryChecks],
			},
			{ tags: ["RouteGhJob"], opaque: [...orderChecks, ...retryChecks] },
			{ tags: ["RequestGhJobAutoRetry"], opaque: orderChecks },
		],
	}),
);
async function check(name: string) {
	const stored = expected.get(name);
	ok(stored, name);
	const pending = unresolved(stored.commands);
	if (!pending.length) return direct(name);
	const { checkInduction } = await import("./command-induction.mts");
	const results = await Promise.allSettled([
		direct(name),
		checkInduction(name, pending),
	]);
	for (const result of results)
		if (result.status === "rejected") throw result.reason;
}
async function direct(name: string) {
	const source = sources.get(name);
	ok(source, name);
	const library = await import(source.href);
	const aggregate: Aggregate.Any = library[name];
	strictEqual(aggregate.aggregateName, name);
	const { commands, events } = aggregate.definition;
	const all = commands.map((c) => c.tag);
	const plan = groups.get(name) ?? [{ tags: all, opaque: [] }];
	deepStrictEqual(
		plan.flatMap((g) => g.tags),
		all,
		name,
	);
	const recorded = new Set(commands.flatMap((c) => c.events.map((e) => e.tag)));
	deepStrictEqual(
		events.filter((e) => !recorded.has(e.tag)),
		[],
		name,
	);
	const key = diagnosticKey(name, source, JSON.stringify(expected.get(name)));
	if (key && !args.includes("--fresh") && key === receipts.get(name)) {
		const stored = expected.get(name);
		ok(stored, name);
		console.log(
			name,
			"Reusing verified whole-command diagnostics",
			key,
			stored.commands,
		);
		return;
	}
	const results: ReturnType<typeof review>[] = [];
	for (const { tags, opaque } of plan) {
		async function group(file: URL) {
			const module = await import(file.href);
			const target: Aggregate.Any = module[name];
			const selected = target.definition.commands.filter((c) =>
				tags.includes(c.tag),
			);
			const scoped: Aggregate.Any =
				plan.length === 1
					? aggregate
					: Object.create(target, {
							definition: {
								value: { ...target.definition, commands: selected },
							},
						});
			const predicates = [...opaque].sort().map((key) => {
				const fn = module[key];
				ok(fn instanceof Function, key);
				return fn;
			});
			const report: Prove.Report = await Effect.runPromise(
				freshProver
					.report(scoped, {
						source: file,
						suggest: false,
						opaque: predicates,
					})
					.pipe(Effect.provide(NodeServices.layer)),
			);
			const emitted = new Set(
				selected.flatMap((c) => c.events.map((e) => e.tag)),
			);
			deepStrictEqual(
				report.outside,
				events.map((e) => e.tag).filter((tag) => !emitted.has(tag)),
			);
			const result = review(scoped, report);
			if (plan.length === 1) console.log(Prove.render(report));
			else
				console.log(
					name,
					result.commands,
					report.assumptions,
					report.agreement,
				);
			results.push(result);
		}
		if (tags.includes("RecordGhProviderMiss"))
			await withProviderKeys(source, group);
		else await group(source);
	}
	const first = results[0];
	ok(first);
	const combined =
		plan.length === 1
			? first
			: {
					invariants: first.invariants,
					transitions: first.transitions,
					commands: results.flatMap((r) => r.commands),
					compared: results.reduce((n, r) => n + r.compared, 0),
					uncompared: results.reduce((n, r) => n + r.uncompared, 0),
					unread: [...new Set(results.flatMap((r) => r.unread))],
					unkept: [...new Set(results.flatMap((r) => r.unkept))],
					assumptions: [...new Set(results.flatMap((r) => r.assumptions))],
					groups: results.map((r) => ({
						commands: r.commands.map((c) => c.command),
						compared: r.compared,
						uncompared: r.uncompared,
						assumptions: r.assumptions.filter(
							(a) => !results.every((group) => group.assumptions.includes(a)),
						),
					})),
				};
	deepStrictEqual(combined, expected.get(name), name);
	if (key) console.log(name, "Verified whole-command diagnostics", key);
}
function unresolved(commands: ReturnType<typeof review>["commands"]) {
	return commands
		.filter((c) =>
			[c.results].flat().some((v) => v === "Unknown" || v === "NotTranslated"),
		)
		.map((c) => c.command);
}
function review(aggregate: Aggregate.Any, report: Prove.Report) {
	const definition = aggregate.definition;
	strictEqual(report.initial, true);

	deepStrictEqual(report.agreement.differs, []);
	strictEqual(report.agreement.unordered, 0);
	deepStrictEqual(
		report.invariants.map((i) => i.name),
		Object.keys(definition.invariants ?? {}),
	);
	deepStrictEqual(
		report.transitions.map((t) => t.name),
		Object.keys(definition.transitions ?? {}),
	);
	deepStrictEqual(
		report.commands.map((c) => c.command),
		definition.commands.map((c) => c.tag),
	);
	for (const invariant of report.invariants)
		strictEqual(invariant.initial, true, invariant.name);
	const rules = [...report.invariants, ...report.transitions];
	const commands = report.commands.map(
		({ command, schema, paths, dies, accepted }, index) => {
			strictEqual(dies, undefined, command);
			const verdicts = rules.map((rule) => {
				const result = rule.commands[index];
				ok(result);
				strictEqual(result.command, command);
				strictEqual(result.paths, paths);
				return result.verdict;
			});
			const checks = [schema, ...verdicts];
			for (const verdict of checks)
				ok(
					["Proved", "Bounded", "NotTranslated", "Unknown"].includes(
						verdict._tag,
					),
					command,
				);
			return {
				command,
				paths,
				accepted: accepted ?? null,
				results:
					[...new Set(checks.map((v) => v._tag))].length === 1
						? schema._tag
						: checks.map((v) => v._tag),
				limits: [
					...new Set(checks.flatMap((v) => ("reason" in v ? [v.reason] : []))),
				],
			};
		},
	);
	return {
		invariants: report.invariants.map((i) => i.name),
		transitions: report.transitions.map((t) => t.name),
		commands,
		compared: report.agreement.compared,
		uncompared: report.agreement.uncompared,
		unread: report.unread,
		unkept: report.unkept,
		assumptions: report.assumptions,
	};
}
async function runGroup(names: string[]) {
	const child = spawn(
		process.execPath,
		[fileURLToPath(import.meta.url), "--fresh", ...names],
		{
			stdio: ["ignore", "pipe", "inherit"],
			env: { ...process.env, HOBO_PROOF_WORKERS: "1" },
		},
	);
	const [[code], output] = await Promise.all([
		once(child, "close"),
		text(child.stdout),
	]);
	process.stdout.write(output);
	strictEqual(code, 0, names.join(", "));
}
const selected = args.filter((arg) => arg !== "--fresh");
if (
	!selected.length &&
	args.includes("--fresh") &&
	availableParallelism() >= 4 &&
	process.env.HOBO_PROOF_WORKERS === undefined
) {
	const fleet = ["StationFleet"];
	const stages = ["CdStage", "GhRelayRouter"];
	const other = [...sources.keys()].filter(
		(name) => !fleet.includes(name) && !stages.includes(name),
	);
	const batches = [fleet, stages, other].filter((batch) => batch.length);
	deepStrictEqual(batches.flat().sort(), [...sources.keys()].sort());
	const results = await Promise.allSettled(batches.map(runGroup));
	for (const result of results)
		if (result.status === "rejected") throw result.reason;
} else {
	for (const name of selected.length ? selected : sources.keys())
		await check(name);
}
