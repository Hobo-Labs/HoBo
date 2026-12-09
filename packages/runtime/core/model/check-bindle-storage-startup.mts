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
const model = readFileSync(join(root, "BindleStorageStartup.tla"), "utf8");
const config = readFileSync(join(root, "BindleStorageStartup.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-storage-startup-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(
	name: string,
	source: string,
	cfg: string,
	invariant?: string,
	module = "BindleStorageStartup",
) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll(module, name));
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
	const named = readFileSync(join(root, "NamedComponentBindings.tla"), "utf8");
	const namedConfig = readFileSync(
		join(root, "NamedComponentBindings.cfg"),
		"utf8",
	);
	const checkNamed = (
		name: string,
		source: string,
		cfg: string,
		invariant?: string,
	) => check(name, source, cfg, invariant, "NamedComponentBindings");
	const mutateNamed = (before: string, after: string) => {
		if (named.split(before).length !== 2)
			throw new Error("named binding mutation target changed");
		return named.replace(before, after);
	};
	checkNamed("NamedComponentBindings", named, namedConfig);
	checkNamed(
		"NamedMissingBinding",
		mutateNamed(String.raw`/\ declared = Names`, String.raw`/\ TRUE`),
		namedConfig,
		"EveryImportBound",
	);
	checkNamed(
		"NamedAliasedHost",
		mutateNamed(
			String.raw`/\ \A a, b \in Names: a # b => binding[a] # binding[b]`,
			String.raw`/\ TRUE`,
		),
		namedConfig,
		"DistinctScopes",
	);
	checkNamed(
		"NamedWrongKind",
		mutateNamed(
			String.raw`/\ \A n \in Names: kind[n] = HostKind[binding[n]]`,
			String.raw`/\ TRUE`,
		),
		namedConfig,
		"MatchingKinds",
	);
	checkNamed(
		"NamedIncompleteRetirement",
		mutateNamed(
			String.raw`state' = "retired" /\ live' = {}`,
			String.raw`state' = "retired" /\ live' = live`,
		),
		namedConfig,
		"AllHostsRetired",
	);
	checkNamed(
		"NamedRetiredWitness",
		named,
		`${namedConfig}\nINVARIANT WitnessRetired\n`,
		"WitnessRetired",
	);
	checkNamed(
		"NamedStartedWitness",
		named,
		`${namedConfig}\nINVARIANT WitnessStarted\n`,
		"WitnessStarted",
	);
	check("BindleStorageStartup", model, config);
	const operations = config.replace(
		"Scopes = {kv, bucket, queue, topic}",
		"Scopes = {kv, job, notification, scheduler}",
	);
	if (operations === config)
		throw new Error("operation composition model configuration changed");
	check("BindleOperationStartup", model, operations);
	check(
		"BindleOperationStartupFenceMutation",
		mutate(
			String.raw`start' = "unknown" /\ active' = {}`,
			String.raw`start' = "unknown" /\ active' = selected`,
		),
		operations,
		"FailureFencesAll",
	);
	check(
		"BindleOperationStartupUnboundMutation",
		mutate(
			String.raw`/\ occupied = {} /\ requested = selected`,
			String.raw`/\ occupied = {}`,
		),
		operations,
		"PublishedOnlyBound",
	);
	check(
		"BindleStorageStartupFenceMutation",
		mutate(
			String.raw`start' = "unknown" /\ active' = {}`,
			String.raw`start' = "unknown" /\ active' = selected`,
		),
		config,
		"FailureFencesAll",
	);
	check(
		"BindleStorageStartupUnboundMutation",
		mutate(
			String.raw`/\ occupied = {} /\ requested = selected`,
			String.raw`/\ occupied = {}`,
		),
		config,
		"PublishedOnlyBound",
	);
	check(
		"BindleStorageStartupWitnessStarted",
		model,
		`${config}\nINVARIANT WitnessStarted\n`,
		"WitnessStarted",
	);
	check(
		"BindleStorageStartupWitnessFailure",
		model,
		`${config}\nINVARIANT WitnessFailure\n`,
		"WitnessFailure",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
