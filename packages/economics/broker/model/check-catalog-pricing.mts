import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.HOBO_TLA_TOOLS;
if (!configured) throw new Error("Set HOBO_TLA_TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CatalogPricing.tla"), "utf8");
const config = readFileSync(join(root, "CatalogPricing.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-catalog-pricing-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("CatalogPricing", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedTlc(
		jar,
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
	assertTlcExited(result);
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
			String.raw`SdkPrice(s, p, u) == IF SdkStatus(s, p, u) = "unknown" THEN "absent" ELSE p`,
			String.raw`SdkPrice(s, p, u) == p`,
			"SdkUnknownPriceAbsent",
		],
		[
			String.raw`ELSE IF ~TermsAvailable(u) \/ UnitClass(u) = "unknown" \/ s = "unknown" THEN "unknown"`,
			String.raw`ELSE IF UnitClass(u) = "unknown" \/ s = "unknown" THEN "unknown"`,
			"SdkIncompleteUnknown",
		],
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
			String.raw`Usable(s, p, u) == /\ UnitClass(u) = "known"`,
			String.raw`Usable(s, p, u) == /\ u \in Units`,
			"UnitKnown",
		],
		[
			String.raw`Usable(s, p, u) == /\ UnitClass(u) = "known"`,
			String.raw`Usable(s, p, u) == /\ u # "unknown"`,
			"UnitKnown",
		],
		[
			String.raw`Usable(s, p, u) == /\ UnitClass(u) = "known"`,
			String.raw`Usable(s, p, u) == /\ (UnitClass(u) = "known" \/ u = "too-long")`,
			"UnitKnown",
		],
		[
			String.raw`/\ UnitClass(seenUnit) # "invalid" /\ phase' = "quoted"`,
			String.raw`/\ phase' = "quoted"`,
			"QuoteUnitBounded",
		],
		[
			String.raw`QuoteUnit(u) == IF UnitClass(u) = "unknown" THEN "unknown" ELSE u`,
			String.raw`QuoteUnit(u) == u`,
			"QuoteUnitCanonical",
		],
		[String.raw`/\ TermsAvailable(u)`, String.raw`/\ TRUE`, "SelectedComplete"],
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
		"WitnessUnknownUnitVariant",
		"WitnessOversizedUnit",
		"WitnessUnknownQuote",
		"WitnessMissingSkuQuote",
		"WitnessMissingPriceQuote",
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
