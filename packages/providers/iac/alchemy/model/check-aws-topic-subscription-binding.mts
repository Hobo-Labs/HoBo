import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.HOBO_TLA_TOOLS;
if (!configured) throw new Error("Set HOBO_TLA_TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "AwsTopicSubscriptionBinding.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "AwsTopicSubscriptionBinding.cfg"),
	"utf8",
);
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-aws-topic-subscription-model-"),
);

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("AwsTopicSubscriptionBinding", name),
	);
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
	check("AwsTopicSubscriptionBinding", model, config);
	for (const witness of [
		"WitnessCommitted",
		"WitnessUnknown",
		"WitnessCapturedEdit",
		"WitnessCapturedDestinationEdit",
		"WitnessEnsure",
		"WitnessConsume",
		"WitnessAck",
		"WitnessNack",
	])
		check(
			`AwsTopicSubscription${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const dispatch = String.raw`/\ state = "captured" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant`;
	if (model.split(dispatch).length !== 2)
		throw new Error("dispatch mutation target changed");
	for (const [index, guard] of [
		"allowed",
		"authorized",
		"active",
		'capturedGroup = "granted"',
		"DestinationGrant",
	].entries()) {
		const changed = model.replace(
			dispatch,
			dispatch.replace(` /\\ ${guard}`, ""),
		);
		check(
			`AwsTopicSubscriptionDispatch${index}`,
			changed,
			config,
			"AuthorizedDispatch",
		);
	}
	check(
		"AwsTopicSubscriptionSnapshotMutation",
		model.replace(
			dispatch,
			dispatch.replace('capturedGroup = "granted"', 'inputGroup = "granted"'),
		),
		config,
		"AuthorizedDispatch",
	);
	check(
		"AwsTopicSubscriptionDestinationSnapshotMutation",
		model.replace(
			'DestinationGrant == method # "ensure" \\/ capturedDestination = "granted"',
			'DestinationGrant == method # "ensure" \\/ inputDestination = "granted"',
		),
		config,
		"AuthorizedDispatch",
	);
	const accept = String.raw`/\ state = "pending" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant`;
	if (model.split(accept).length !== 2)
		throw new Error("accept mutation target changed");
	for (const [index, guard] of ["authorized", "active"].entries()) {
		const changed = model.replace(accept, accept.replace(` /\\ ${guard}`, ""));
		check(
			`AwsTopicSubscriptionAccept${index}`,
			changed,
			config,
			"NoDisclosureAfterRevocation",
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
