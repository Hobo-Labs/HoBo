import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ProofRun } from "./z3-proof.mts";

export type ProofEngine = "default" | "incremental" | "yices";

export function proofBatchKey(runs: readonly ProofRun[]): string {
	const files = new Map<string, string>();
	const batch = runs.map(({ proof, env, expect, fails }) => {
		let digest = files.get(proof);
		if (!digest) {
			digest = createHash("sha256").update(readFileSync(proof)).digest("hex");
			files.set(proof, digest);
		}
		return [basename(proof), digest, env, expect, fails];
	});
	return createHash("sha256").update(JSON.stringify(batch)).digest("hex");
}

export function measuredProofEngine(runs: readonly ProofRun[]): ProofEngine {
	if (process.platform !== "linux" || process.arch !== "x64") return "default";
	const key = proofBatchKey(runs);
	const rows = readFileSync(
		new URL("./measured-proofs.tsv", import.meta.url),
		"utf8",
	);
	const engine = rows
		.split("\n")
		.find((row) => row.startsWith(`${key}\t`))
		?.split("\t")[1];
	return engine === "incremental" || engine === "yices" ? engine : "default";
}
