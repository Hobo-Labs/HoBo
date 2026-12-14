import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "MessagingScopeStartup.tla"), "utf8");
const config = readFileSync(join(root, "MessagingScopeStartup.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-messaging-scope-startup-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("MessagingScopeStartup", name),
	);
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
	check("MessagingScopeStartup", model, config);
	check(
		"MessagingScopeStartupBeginMutation",
		mutate(
			String.raw`Begin(h) == /\ stage[h] = "idle" /\ h \notin revoked`,
			String.raw`Begin(h) == /\ stage[h] = "idle"`,
		),
		config,
		"NoRevokedBegin",
	);
	check(
		"MessagingScopeStartupInvokeMutation",
		mutate(
			String.raw`Invoke(h) == /\ stage[h] = "pending" /\ h \notin revoked`,
			String.raw`Invoke(h) == /\ stage[h] = "pending"`,
		),
		config,
		"NoRevokedInvoke",
	);
	check(
		"MessagingScopeStartupCompleteMutation",
		mutate(
			String.raw`Complete(h) == /\ stage[h] = "running" /\ h \notin revoked`,
			String.raw`Complete(h) == /\ stage[h] = "running"`,
		),
		config,
		"NoRevokedComplete",
	);
	check(
		"MessagingScopeStartupMetadataMutation",
		mutate(
			String.raw`ReadMetadata(h) == /\ h \notin revoked`,
			String.raw`ReadMetadata(h) == /\ h \in Hosts`,
		),
		config,
		"NoRevokedMetadata",
	);
	check(
		"MessagingScopeStartupWitnessIndependentStart",
		model,
		`${config}\nINVARIANT WitnessIndependentStart\n`,
		"WitnessIndependentStart",
	);
	check(
		"MessagingScopeStartupWitnessIndependentMetadata",
		model,
		`${config}\nINVARIANT WitnessIndependentMetadata\n`,
		"WitnessIndependentMetadata",
	);
	check(
		"MessagingScopeStartupWitnessDeniedMetadata",
		model,
		`${config}\nINVARIANT WitnessDeniedMetadata\n`,
		"WitnessDeniedMetadata",
	);
	check(
		"MessagingScopeStartupWitnessRejectedStart",
		model,
		`${config}\nINVARIANT WitnessRejectedStart\n`,
		"WitnessRejectedStart",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
