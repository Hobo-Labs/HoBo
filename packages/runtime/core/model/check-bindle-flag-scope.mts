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
const model = readFileSync(join(root, "BindleFlagScope.tla"), "utf8");
const config = readFileSync(join(root, "BindleFlagScope.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-flag-scope-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("BindleFlagScope", name));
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
	check("BindleFlagScope", model, config);
	for (const [index, [before, after, invariant]] of (
		[
			[String.raw`/\ active /\ granted`, String.raw`/\ active`, "OnlyGranted"],
			[
				String.raw`disclosed' = active /\ ~timedOut /\ (kind # "fallback" \/ returned = fallback)`,
				String.raw`disclosed' = active /\ ~timedOut`,
				"FallbackMatchesRequest",
			],
			[
				String.raw`disclosed' = active /\ ~timedOut /\ (kind # "fallback" \/ returned = fallback)`,
				String.raw`disclosed' = active /\ (kind # "fallback" \/ returned = fallback)`,
				"DisclosureIsCurrent",
			],
		] as const
	).entries())
		check(
			`BindleFlagScopeMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	const timeoutBefore = String.raw`/\ timedOut' = TRUE /\ outcome' = "unavailable"`;
	const timeoutAfter = String.raw`/\ timedOut' = TRUE /\ occupied' = FALSE /\ outcome' = "unavailable"`;
	const unchangedBefore = `<<granted, active, dispatched, occupied, settled, disclosed,
                          disclosureActive, quarantined, fallback, value, source>>`;
	const unchangedAfter = `<<granted, active, dispatched, settled, disclosed,
                          disclosureActive, quarantined, fallback, value, source>>`;
	const capacity = mutate(timeoutBefore, timeoutAfter);
	if (capacity.split(unchangedBefore).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"BindleFlagScopeTimeoutMutation",
		capacity.replace(unchangedBefore, unchangedAfter),
		config,
		"RetainsCapacity",
	);
	check(
		"BindleFlagScopeQuarantineMutation",
		mutate(
			String.raw`/\ occupied /\ ~settled /\ ~quarantined
  /\ kind \in`,
			String.raw`/\ occupied /\ ~settled
  /\ kind \in`,
		),
		config,
		"QuarantineRetainsCapacity",
	);
	for (const witness of [
		"WitnessEvaluated",
		"WitnessFallback",
		"WitnessTimeout",
		"WitnessQuarantine",
	])
		check(
			`BindleFlagScope${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
