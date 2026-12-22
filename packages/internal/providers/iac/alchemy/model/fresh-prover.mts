import { strictEqual } from "node:assert/strict";
import { registerHooks } from "node:module";

async function load() {
	const entry = `${import.meta.resolve("@alchemy.run/domain/Prove")}?components`;
	let loaded = false;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (
				context.parentURL !== entry ||
				specifier !== "./Prove/internal/Smt.js"
			)
				return next(specifier, context);
			loaded = true;
			return {
				shortCircuit: true,
				url: new URL("./fresh-solver.mts", import.meta.url).href,
			};
		},
	});
	try {
		const prover: typeof import("@alchemy.run/domain/Prove") = await import(
			entry
		);
		strictEqual(loaded, true);
		return prover;
	} finally {
		hooks.deregister();
	}
}
export const freshProver = await load();
