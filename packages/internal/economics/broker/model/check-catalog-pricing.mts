import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CatalogPricing.tla"), "utf8");
const config = readFileSync(join(root, "CatalogPricing.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-catalog-pricing-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("CatalogPricing", name));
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
	check("CatalogPricing", model, config);
	const mutations = [
		[
			String.raw`Select == /\ phase = "observed" /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit`,
			String.raw`Select == /\ phase = "observed"`,
			"SelectedFresh",
		],
		[
			String.raw`/\ s = "verified-zero"`,
			String.raw`/\ s \in {"verified-zero", "missing"}`,
			"ZeroVerified",
		],
		[
			String.raw`s \in {"missing", "estimate"}`,
			String.raw`s \in {"missing", "estimate", "unknown"}`,
			"SelectedKnown",
		],
		[
			String.raw`Usable(s, p, u) == /\ u = "known"`,
			String.raw`Usable(s, p, u) == /\ u \in Units`,
			"UnitKnown",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`CatalogPricingMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessZero",
		"WitnessPositive",
		"WitnessUnknown",
		"WitnessUnknownVariant",
		"WitnessOversized",
	].entries())
		check(
			`CatalogPricingWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
