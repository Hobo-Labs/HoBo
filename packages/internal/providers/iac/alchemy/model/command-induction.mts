import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { budgetGuard } from "./check-domain-frames.mts";
import {
	arrow,
	events,
	type Handler,
	load,
	visit,
	writes,
} from "./domain-frames.mts";
import type { Batch, ProofInput, ProofResult } from "./induction-worker.mts";
import { symbolicKeys } from "./provider-keys.mts";
import { routeWitness } from "./relay-frames.mts";
import { parse, read } from "./routing-syntax.mts";

type Definition = Awaited<ReturnType<typeof load>>;
type Slice = {
	rules: string[];
	fields: string[];
};
const fleetSlices: Slice[] = [
	{ rules: ["uniqueSlots", "uniqueJobs"], fields: [] },
	{ rules: ["uniqueSlots", "uniquePools", "poolOccupancy"], fields: ["pools"] },
	{
		rules: [
			"uniqueSlots",
			"uniquePayers",
			"fundedReservations",
			"payerBalance",
		],
		fields: ["payerExposure"],
	},
];
const routes = [
	"relayDistinctDeliveries",
	"relayUniqueOrders",
	"relayUniqueRetryJobs",
];

function admission(event: string, slice?: Slice) {
	if (event === "GhRouteDecisionRecorded") return routeWitness;
	if (event !== "BalancedSlotReserved") return "";
	ok(slice);
	return [
		`const costMicros=cmd.reservedMicros;if(${budgetGuard})return [];`,
		slice.rules.includes("uniqueJobs")
			? "if(state.reservations.some(item=>item.jobId===cmd.jobId||item.slotId===cmd.slotId))return [];"
			: "",
		slice.fields.includes("pools")
			? "if(!state.pools.some(pool=>pool.poolId===cmd.poolId))return [];"
			: "",
	].join("\n");
}
function project(fn: Handler, fields: Set<string>) {
	const node = arrow(fn);
	let result: string | undefined;
	visit(node, (n) => {
		if (
			!ts.isObjectLiteralExpression(n) ||
			n.properties[0]?.getText() !== "...state"
		)
			return;
		strictEqual(result, undefined);
		const updates = writes(n);
		for (const field of fields)
			if (field !== "nextSlotSeq" && field !== "ceilingMicros")
				ok(updates.has(field), field);
		const retained = n.properties.filter(
			(p) => ts.isSpreadAssignment(p) || fields.has(p.name.getText()),
		);
		result = node
			.getText()
			.replace(
				n.getText(),
				() => `{${retained.map((p) => p.getText()).join(",")}}`,
			);
	});
	ok(result);
	return result;
}
function completion(def: Definition) {
	const body = arrow(def.decide.CompleteStagePromotion).body;
	ok(ts.isBlock(body));
	const prefix = body.statements
		.slice(0, 5)
		.map((s) => s.getText())
		.join("\n");
	return `(state,cmd)=>{${prefix}\nreturn events;}`;
}
function extract(path: string, name: string) {
	const text = read(path);
	const cls = parse(text).statements.find(
		(s) => ts.isClassDeclaration(s) && s.name?.text === name,
	);
	ok(cls && ts.isClassDeclaration(cls));
	const baseType = cls.heritageClauses?.[0]?.types[0];
	ok(baseType && ts.isExpressionWithTypeArguments(baseType));
	const args = baseType.expression;
	ok(
		args &&
			ts.isCallExpression(args) &&
			args.expression.getText() === "Domain.Aggregate",
	);
	const definition = args.arguments[1];
	ok(definition && ts.isObjectLiteralExpression(definition));
	const props = writes(definition);
	const base = ["id", "state", "initial", "keyOf"].map((k) => {
		const value = props.get(k);
		ok(value, k);
		return `${k}:${value}`;
	});
	return { prefix: text.slice(0, cls.getStart()), base, id: props.get("id") };
}

async function runBatch(jobs: Step[]) {
	const limit = Number(process.env.HOBO_PROOF_WORKERS ?? 3);
	ok(
		Number.isSafeInteger(limit) && limit > 0,
		"HOBO_PROOF_WORKERS must be a positive integer",
	);
	const count = Math.min(jobs.length, availableParallelism(), limit, 4);
	const cursor = new Int32Array(
		new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
	);
	const results = new Map<Step, ProofResult>();
	const workerData: Batch = { jobs, cursor };
	async function runWorker() {
		const worker = new Worker(
			new URL("./induction-worker.mts", import.meta.url),
			{ workerData },
		);
		worker.on(
			"message",
			({
				index,
				result,
				elapsed,
			}: {
				index: number;
				result: ProofResult;
				elapsed: number;
			}) => {
				const job = jobs[index];
				ok(job);
				results.set(job, result);
				if (process.env.HOBO_PROOF_TIMING === "1")
					console.error(
						`[${results.size}/${jobs.length}] ${job.name}.${job.command} ${job.tags.join(",")} ${job.rules.join(",")} ${Math.round(elapsed)} ms`,
					);
			},
		);
		const [code] = await once(worker, "exit");
		strictEqual(code, 0, "Induction worker failed");
	}
	const workers = await Promise.allSettled(
		Array.from({ length: count }, runWorker),
	);
	for (const worker of workers)
		if (worker.status === "rejected") throw worker.reason;
	strictEqual(results.size, jobs.length);
	return results;
}
const plans = new Map([
	[
		"StationFleet",
		{
			dir: "../dist/domain/ci",
			commands: ["ReserveBalancedSlot", "ReleaseBalancedSlot"],
		},
	],
	[
		"GhRelayRouter",
		{ dir: "../../../ci/gh-actions/dist/domain", commands: ["RouteGhJob"] },
	],
	[
		"CdStage",
		{
			dir: "../dist/domain/cd",
			commands: [
				"ConfigureCdStage",
				"RequestStagePromotion",
				"CompleteStagePromotion",
			],
		},
	],
]);
type Step = ProofInput & { command: string; tags: string[] };
async function prepare(name: string, dir: string, commands: string[]) {
	const path = `${dir}/${name}.aggregate.js`;
	const def = await load(dir, name);
	const library = await import(new URL(path, import.meta.url).href);
	const { prefix, base, id } = extract(path, name);
	const transitions = Object.keys(def.transitions);
	const pending: Step[] = [];
	for (const command of commands) {
		const covered = new Set<string>();
		const release = command === "ReleaseBalancedSlot";
		const cases = release
			? [events(def, [command])]
			: events(def, [command]).map((tag) => [tag]);
		for (const tags of cases) {
			const event = tags[0];
			ok(event);
			const handler = def.evolve[event];
			ok(handler);
			const configuring = event === "CdStageConfigured";
			const sourcePrefix =
				event === "GhProviderTrialStarted"
					? symbolicKeys(prefix)
					: configuring
						? prefix.replace(
								'Domain.Event("CdStageConfigured", {',
								'Domain.Event("CdStageConfigured", {slotConfig:OriginSlotConfig,previous:Schema.optional(OriginSlotStatus),',
							)
						: prefix;
			if (configuring) ok(sourcePrefix !== prefix);
			const complete = event === "StagePromotionCompleted";
			const fields = Object.keys(library[event].fields).filter(
				(k) => k !== "_tag",
			);
			if (configuring) fields.push("slotConfig", "previous");
			const extra =
				event === "GhRouteDecisionRecorded"
					? ",context:GhJobContext,machines:Schema.Array(GhMachineSnapshot)"
					: "";
			const tag =
				command === "CompleteStagePromotion" && !complete
					? `Tail${event}`
					: command;
			for (const slice of name === "StationFleet" ? fleetSlices : [undefined]) {
				const rules = slice
					? slice.rules.filter(
							(k) =>
								release ||
								k !== "uniqueSlots" ||
								slice.rules.includes("uniqueJobs"),
						)
					: Object.keys(def.invariants);
				const keep = new Set([
					"reservations",
					"nextSlotSeq",
					"exposureMicros",
					"ceilingMicros",
					...(slice?.fields ?? []),
				]);
				const invariants = rules.map((k) => {
					const fn = arrow(def.invariants[k]);
					if (slice)
						visit(fn, (n) => {
							if (
								ts.isPropertyAccessExpression(n) &&
								n.expression.getText() === "state"
							)
								ok(keep.has(n.name.text), k);
						});
					covered.add(k);
					return `${k}:${fn.getText()}`;
				});
				const payload = name === "CdStage" && !configuring;
				const inputFields = fields
					.map((k) => `${k}:${event}.fields.${k}`)
					.join(",");
				const input = payload
					? `payload:Schema.Struct({${inputFields}})`
					: inputFields;
				const object = payload
					? "cmd.payload"
					: `{${fields.map((k) => `${k}:cmd.${k}`).join(",")}}`;
				const ctor = release || complete ? command : "Apply";
				const schema =
					ctor === command
						? ""
						: `class Apply extends Domain.Command("${tag}",{input:{aggregateId:${id},${input}${extra}},events:[${event}]}){}`;
				const decide = release
					? String(def.decide[command])
					: complete
						? completion(def)
						: `(state,cmd)=>{${admission(event, slice)}return [new ${event}(${object})];}`;
				const evolve = tags.map((t) => {
					const fn = def.evolve[t];
					ok(fn);
					if (configuring)
						return `${t}:${String(fn).replaceAll(/syncSlotsForConfig\(event.config, (?:\[\]|state.slots)\)/g, "[syncSlotForConfig(event.slotConfig,event.previous)]")}`;
					return (
						t +
						":" +
						(slice && t !== "BalancedSlotReleaseSkipped"
							? project(fn, keep)
							: String(fn))
					);
				});
				const body = `${sourcePrefix}
 ${schema}
 export class ${name} extends Domain.Aggregate("${name}",{
 ${base.join(",")},commands:[${ctor}],
 invariants:{${invariants.join(",")}},
 transitions:{${transitions.map((k) => `${k}:${def.transitions[k]}`).join(",")}},
 decide:{${tag}:${decide}},evolve:{${evolve.join(",")}}
 }){}`;
				pending.push({
					command,
					tags,
					path,
					name,
					body,
					opaque: name === "GhRelayRouter" ? routes : [],
					rules,
					transitions,
				});
			}
		}
		deepStrictEqual(covered, new Set(Object.keys(def.invariants)));
	}
	return pending;
}
const expected = new Map<string, { steps: { paths: number }[] }>(
	Object.entries(JSON.parse(read("./induction-coverage.json"))),
);
deepStrictEqual(new Set(expected.keys()), new Set(plans.keys()));
function verify(
	name: string,
	pending: Step[],
	reports: Map<Step, ProofResult>,
) {
	let assumptions: ProofResult["assumptions"] | undefined;
	const steps = [];
	const unread = new Set<string>();
	const unkept = new Set<string>();
	for (const item of pending) {
		const { command, tags, rules } = item;
		const result = reports.get(item);
		ok(result);

		assumptions ??= result.assumptions;
		deepStrictEqual(result.assumptions, assumptions);
		for (const item of result.unread) unread.add(item);
		for (const item of result.unkept) unkept.add(item);
		const step = {
			command,
			events: tags,
			rules,
			paths: result.paths,
			verdicts: result.results,
			bounds: result.bounds,
			compared: result.agreement.compared,
			uncompared: result.agreement.uncompared,
		};

		steps.push(step);
		console.log("Induction", name, step);
	}
	deepStrictEqual(
		{ assumptions, unread: [...unread], unkept: [...unkept], steps },
		expected.get(name),
		name,
	);
}

async function checkPlans(names: string[]) {
	const batches = await Promise.all(
		names.map(async (name) => {
			const plan = plans.get(name);
			ok(plan, name);
			return { name, steps: await prepare(name, plan.dir, plan.commands) };
		}),
	);
	const jobs = batches.flatMap(({ name, steps }) => {
		const recorded = expected.get(name);
		ok(recorded, name);
		strictEqual(recorded.steps.length, steps.length, name);
		return steps.map((input, i) => ({
			input,
			paths: recorded.steps[i]?.paths ?? 0,
		}));
	});
	jobs.sort((a, b) => b.paths - a.paths);
	const results = await runBatch(jobs.map((job) => job.input));
	for (const { name, steps } of batches) verify(name, steps, results);
}
export async function checkInduction(name: string, commands: string[]) {
	const plan = plans.get(name);
	deepStrictEqual(commands, plan?.commands ?? []);
	if (plan) await checkPlans([name]);
}
if (import.meta.main)
	await checkPlans(
		process.argv.length > 2 ? process.argv.slice(2) : [...plans.keys()],
	);
