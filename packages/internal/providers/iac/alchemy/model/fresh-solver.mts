import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import * as Effect from "effect/Effect";
import type { Scope } from "effect/Scope";
import { components, type Query } from "./proof-components.mts";

type Model = {
	_tag: "Sat";
	values: readonly unknown[];
	fractions: readonly unknown[];
};
type Answer = Model | { _tag: "Unsat" } | { _tag: "Unknown"; reason: string };
type Solver = { check: (query: Query) => Effect.Effect<Answer, Error> };
const smt: { solver: Effect.Effect<Solver, Error, Scope> } = await import(
	new URL(
		"./Prove/internal/Smt.js",
		import.meta.resolve("@alchemy.run/domain/Prove"),
	).href
);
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
	async function ask(query: Query) {
		if (failed || busy) return;
		busy = true;
		try {
			return await exchange(query);
		} catch {
			await close();
			return;
		} finally {
			busy = false;
		}
	}
	async function exchange(query: Query) {
		const reset =
			count++ % 256 === 0
				? "(reset)\n(set-option :timeout 500)\n(set-option :rlimit 40000000)\n"
				: "";
		const text = [
			...query.declarations,
			...query.assertions.map((a) => `(assert ${a})`),
		].join("\n");
		child.stdin.write(
			`${reset}(push)\n${text}\n(check-sat)\n(pop)\n(echo "done")\n`,
		);
		const result = await lines.next();
		if (result.done || (await lines.next()).value !== "done") {
			close();
			return;
		}
		return result.value;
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
		const values: unknown[] = [];
		const fractions: unknown[] = [];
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
				else if (result === "sat") answer = yield* original.check(part);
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
		if (needsWholeModel) return yield* original.check(query);
		return { _tag: "Sat", values, fractions } as const;
	});
	return { check };
});
