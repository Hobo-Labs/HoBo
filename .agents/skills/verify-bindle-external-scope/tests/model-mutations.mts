import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.TLA2TOOLS;
if (!configured) throw new Error("Set TLA2TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../models");
const model = readFileSync(join(root, "BindleExternalScope.tla"), "utf8");
const config = readFileSync(join(root, "BindleExternalScope.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-scope-model-"));
function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("BindleExternalScope", name));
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
	const stateViolation = output.includes(`Invariant ${invariant} is violated`);
	const staticViolation = output.includes(
		`The invariant of ${invariant} is equal to FALSE`,
	);
	if (result.status === 0 || (!stateViolation && !staticViolation))
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(
		`${name}: ${invariant} ${staticViolation ? "static violation" : "counterexample"} found\n`,
	);
}
try {
	check(
		"ExternalHostClaimsMutation",
		mutate(
			'ApplicationFields == {"external"}',
			'ApplicationFields == {"external", "claims"}',
		),
		config,
		"HostClaimsConfined",
	);
	check(
		"ExternalUnknownMutation",
		mutate(String.raw`/\ n = Bound`, String.raw`/\ TRUE`),
		config,
		"NoInvalidDisclosure",
	);
	check(
		"ExternalRevokeMutation",
		mutate(
			String.raw`/\ checking /\ active /\ ~quarantined /\ decision = "allow"`,
			String.raw`/\ checking /\ ~quarantined /\ decision = "allow"`,
		),
		config,
		"NoInvalidDisclosure",
	);
	check(
		"ExternalVerifyMutation",
		mutate(
			String.raw`/\ checking /\ active /\ ~quarantined /\ decision = "allow"`,
			String.raw`/\ checking /\ active /\ ~quarantined`,
		),
		config,
		"NoInvalidDisclosure",
	);
	check(
		"ExternalReentrantMutation",
		mutate("nestedDisclosed' = FALSE", "nestedDisclosed' = TRUE"),
		config,
		"NoNestedDisclosure",
	);
	check(
		"ExternalDisclosureWitness",
		model,
		`${config}\nINVARIANT WitnessDisclosure\n`,
		"WitnessDisclosure",
	);
	check(
		"ExternalNestedWitness",
		model,
		`${config}\nINVARIANT WitnessNested\n`,
		"WitnessNested",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
