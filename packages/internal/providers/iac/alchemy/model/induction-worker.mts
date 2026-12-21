import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import type * as Aggregate from "@alchemy.run/domain/Aggregate";
import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { freshProver } from "./fresh-prover.mts";

export type ProofInput = {
	path: string;
	name: string;
	body: string;
	opaque: string[];
	rules: string[];
	transitions: string[];
};
async function prove({
	path,
	name,
	body,
	opaque,
	rules,
	transitions,
}: ProofInput) {
	const source = new URL(`${path}.${randomUUID()}.mjs`, import.meta.url);
	writeFileSync(source, body, { flag: "wx" });
	try {
		const library = await import(source.href);
		const cls: Aggregate.Any = library[name];
		const report = await Effect.runPromise(
			freshProver
				.report(cls, {
					source,
					suggest: false,
					opaque: opaque.map((k) => {
						ok(library[k] instanceof Function, k);
						return library[k];
					}),
				})
				.pipe(Effect.provide(NodeServices.layer)),
		);
		strictEqual(report.initial, true);
		deepStrictEqual(report.agreement.differs, []);
		strictEqual(report.agreement.unordered, 0);
		deepStrictEqual(
			report.invariants.map((r) => r.name),
			rules,
		);
		deepStrictEqual(
			report.transitions.map((r) => r.name),
			transitions,
		);
		for (const rule of report.invariants) strictEqual(rule.initial, true);
		strictEqual(report.commands.length, 1);
		const [row] = report.commands;
		ok(row);
		strictEqual(row.command, cls.definition.commands[0]?.tag);
		strictEqual(row.dies, undefined);
		if (row.accepted !== true) throw new Error(Prove.render(report));
		const verdicts = [row.schema];
		for (const rule of [...report.invariants, ...report.transitions]) {
			const [entry] = rule.commands;
			ok(entry && entry.command === row.command && entry.paths === row.paths);
			verdicts.push(entry.verdict);
		}
		for (const v of verdicts)
			if (v._tag !== "Proved" && v._tag !== "Bounded")
				throw new Error(Prove.render(report));
		return {
			paths: row.paths,
			results: [...new Set(verdicts.map((v) => v._tag))],
			bounds: [
				...new Set(verdicts.flatMap((v) => ("reason" in v ? [v.reason] : []))),
			],
			agreement: report.agreement,
			unkept: report.unkept,
			unread: report.unread,
			assumptions: report.assumptions,
		};
	} finally {
		unlinkSync(source);
	}
}

export type ProofResult = Awaited<ReturnType<typeof prove>>;
export type Batch = { jobs: ProofInput[]; cursor: Int32Array };
if (parentPort) {
	const { jobs, cursor }: Batch = workerData;
	for (;;) {
		const index = Atomics.add(cursor, 0, 1);
		const job = jobs[index];
		if (!job) break;
		const start = performance.now();
		const result = await prove(job);
		parentPort.postMessage({
			index,
			result,
			elapsed: performance.now() - start,
		});
	}
}
