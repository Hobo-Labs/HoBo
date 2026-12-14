import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardUnpricedQuote.tla"), "utf8");
const config = readFileSync(join(root, "YardUnpricedQuote.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-yard-unpriced-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("YardUnpricedQuote", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}

try {
	check("YardUnpricedQuote", model, config);
	const mutations = [
		[String.raw`/\ (~unknown \/ candidates = 1)`, "", "UniqueUnknown"],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ quote /\ workBound /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ workBound /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ quote /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ quote /\ workBound`,
			"IssuedAuthorized",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`YardUnpricedQuoteMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessIssuedUnknown",
		"WitnessAmbiguousReject",
		"WitnessUnboundReject",
	].entries())
		check(
			`YardUnpricedQuoteWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
