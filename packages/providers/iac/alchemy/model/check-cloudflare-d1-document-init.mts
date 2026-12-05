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
const model = readFileSync(join(root, "CloudflareD1DocumentInit.tla"), "utf8");
const config = readFileSync(join(root, "CloudflareD1DocumentInit.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-cloudflare-d1-document-init-model-"),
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
		source.replaceAll("CloudflareD1DocumentInit", name),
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
	check("CloudflareD1DocumentInit", model, config);
	check(
		"CloudflareD1DocumentEarlyReadyMutation",
		mutate("ready' = (authority /\\ ~expired)", "ready' = TRUE"),
		config,
		"ReadyAfterDisclosure",
	);
	check(
		"CloudflareD1DocumentTimeoutMutation",
		mutate(
			String.raw`/\ phase' = "timedout" /\ response' = "unknown"
  /\ UNCHANGED <<pending, ready, applied, authority, started, slot, expired,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>`,
			String.raw`/\ phase' = "timedout" /\ response' = "unknown" /\ pending' = FALSE
  /\ UNCHANGED <<ready, applied, authority, started, slot, expired,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>`,
		),
		config,
		"TimedOutStillPending",
	);
	const cases = [
		[
			String.raw`/\ phase' = "authorizing" /\ slot' = TRUE`,
			String.raw`/\ phase' = "authorizing" /\ slot' = FALSE`,
			"SlotWhileActive",
		],
		[
			String.raw`/\ phase = "authorizing" /\ slot /\ authority /\ ~expired`,
			String.raw`/\ phase = "authorizing" /\ slot /\ authority`,
			"DispatchBeforeDeadline",
		],
		[
			String.raw`/\ ready' = (authority /\ ~expired)
  /\ response' = IF authority /\ ~expired THEN "ready" ELSE "unknown"`,
			String.raw`/\ ready' = authority
  /\ response' = IF authority THEN "ready" ELSE "unknown"`,
			"DisclosureBeforeDeadline",
		],
		[
			`slot' = IF phase = "waiting" THEN slot ELSE FALSE`,
			`slot' = FALSE`,
			"SlotWhileActive",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`CloudflareD1DocumentInitMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	check(
		"CloudflareD1DocumentLateCommitWitness",
		model,
		`${config}\nINVARIANT NoLateCommit\n`,
		"NoLateCommit",
	);
	for (const [index, invariant] of [
		"NoBlockedReentry",
		"NoPreDispatchExpiry",
		"NoTimerFailureBeforeWall",
		"NoFrozenClockLateDispatch",
	].entries())
		check(
			`CloudflareD1DocumentInitWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	check(
		"CloudflareD1DocumentAdvancingClock",
		mutate(
			"expired' = IF clockReliable THEN TRUE ELSE expired",
			"expired' = TRUE",
		),
		`${config}\nINVARIANT NoFrozenClockLateDispatch\n`,
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
