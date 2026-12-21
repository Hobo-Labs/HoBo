import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import * as Effect from "effect/Effect";
import type { Scope } from "effect/Scope";
import { components, type Query, references } from "./proof-components.mts";

type Scalar = number | bigint | string | boolean | undefined;
type Fraction =
	| { readonly numerator: bigint; readonly denominator: bigint }
	| undefined;
type Model = {
	_tag: "Sat";
	values: readonly Scalar[];
	fractions: readonly Fraction[];
};
type Answer = Model | { _tag: "Unsat" } | { _tag: "Unknown"; reason: string };
type Solver = { check: (query: Query) => Effect.Effect<Answer, Error> };
type Term =
	| { _tag: "Atom"; text: string }
	| { _tag: "Text"; value: string }
	| { _tag: "List"; items: readonly Term[] };
const smt: {
	solver: Effect.Effect<Solver, Error, Scope>;
	parse: (text: string) => readonly Term[];
	valueOf: (term: Term) => Scalar;
	fractionOf: (term: Term) => Fraction;
} = await import(
	new URL(
		"./Prove/internal/Smt.js",
		import.meta.resolve("@alchemy.run/domain/Prove"),
	).href
);
function readModel(original: Solver, part: Query) {
	const [name] = part.values;
	if (
		part.assertions.length ||
		!name?.endsWith(".repository|") ||
		part.declarations.length !== 1 ||
		part.declarations[0] !== `(declare-const ${name} String)`
	)
		return original.check(part);
	return original
		.check({ ...part, assertions: [`(= ${name} "owner/repo")`] })
		.pipe(
			Effect.flatMap((answer) =>
				answer._tag === "Sat" ? Effect.succeed(answer) : original.check(part),
			),
		);
}
function decodeModel(
	output: string,
	reads: readonly string[],
): Model | undefined {
	const parsed = smt.parse(output);
	const rows = parsed[0];
	if (
		parsed.length !== 1 ||
		rows?._tag !== "List" ||
		rows.items.length !== reads.length
	)
		return;
	const values: Scalar[] = [],
		fractions: Fraction[] = [];
	for (const [index, term] of reads.entries()) {
		const row = rows.items[index];
		if (row?._tag !== "List" || row.items.length !== 2) return;
		const [name, value] = row.items;
		if (!value || !isDeepStrictEqual(smt.parse(term), [name])) return;
		const decoded = smt.valueOf(value);
		if (decoded === undefined) return;
		values.push(decoded);
		fractions.push(smt.fractionOf(value));
	}
	return { _tag: "Sat", values, fractions };
}
function session() {
	const child = spawn(process.env.HOBO_Z3 ?? "z3", ["-in"], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	let count = 0;
	let failed = false;
	const closed = new Promise<void>((resolve) =>
		child.once("close", () => resolve()),
	);
	function close() {
		failed = true;
		if (!child.killed) child.kill();
		return closed;
	}
	child.on("error", close);
	child.stdin.on("error", close);
	let busy = false;
	async function ask(query: Query, model = false) {
		if (failed || busy) return;
		busy = true;
		try {
			return await exchange(query, model);
		} catch {
			await close();
			return;
		} finally {
			busy = false;
		}
	}
	async function exchange(query: Query, model: boolean) {
		const reset =
			count++ % 256 === 0
				? "(reset)\n(set-option :timeout 500)\n(set-option :rlimit 40000000)\n"
				: "";
		const text = [
			...query.declarations,
			...query.assertions.map((a) => `(assert ${a})`),
		].join("\n");
		const pop = '(pop)\n(echo "done")\n';
		child.stdin.write(
			`${reset}(push)\n${text}\n(check-sat)\n${model ? '(echo "ready")\n' : pop}`,
		);
		const result = await lines.next();
		if (
			result.done ||
			(await lines.next()).value !== (model ? "ready" : "done")
		) {
			await close();
			return;
		}
		if (!model) {
			if (result.value === "sat") return "sat" as const;
			if (result.value === "unsat") return "unsat" as const;
			return;
		}
		const sat = result.value === "sat";
		child.stdin.write(
			sat ? `(get-value (${query.values.join(" ")}))\n${pop}` : pop,
		);
		const output: string[] = [];
		for (;;) {
			const line = await lines.next();
			if (line.done) {
				await close();
				return;
			}
			if (line.value === "done") break;
			output.push(line.value);
		}
		if (sat) return decodeModel(output.join("\n"), query.values);
	}
	return { close, ask };
}

export const solver = Effect.gen(function* () {
	const original: Solver = yield* smt.solver;
	const native = yield* Effect.acquireRelease(
		Effect.sync(session),
		(resource) => Effect.promise(resource.close),
	);
	const terms = new Map<string, string[]>();
	const answers = new Map<string, Answer>();
	const check = Effect.fn(function* (query: Query) {
		const needsWholeModel = query.values.some((v) => !v.startsWith("|"));
		const parts = components(
			needsWholeModel ? { ...query, values: [] } : query,
			terms,
		);
		if (!parts) return yield* original.check(query);
		const values: Scalar[] = [];
		const fractions: Fraction[] = [];
		for (const { declarations, assertions, indexes, values: reads } of parts) {
			const part = {
				declarations: declarations.sort(),
				assertions: assertions.sort(),
				values: reads,
			};
			const key = JSON.stringify(part);
			let answer = answers.get(key);
			if (!answer) {
				const result = yield* Effect.promise(() => native.ask(part));
				if (result === "unsat") answer = { _tag: "Unsat" };
				else if (result === "sat" && !indexes.length)
					answer = { _tag: "Sat", values: [], fractions: [] };
				else if (result === "sat") answer = yield* readModel(original, part);
				else return yield* original.check(query);
				if (answer._tag === "Unknown") return yield* original.check(query);
				if (answers.size >= 16384) answers.clear();
				answers.set(key, answer);
			}
			if (answer._tag !== "Sat") return answer;
			for (const [offset, index] of indexes.entries()) {
				values[index] = answer.values[offset];
				fractions[index] = answer.fractions[offset];
			}
		}
		if (needsWholeModel) {
			if (query.values.every((term) => references(term)?.length)) {
				const model = yield* Effect.promise(() => native.ask(query, true));
				if (model && model !== "sat" && model !== "unsat") return model;
			}
			return yield* original.check(query);
		}
		return { _tag: "Sat", values, fractions } as const;
	});
	return { check };
});
