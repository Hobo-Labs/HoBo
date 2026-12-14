import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "NotificationDispatch.tla"), "utf8");
const config = readFileSync(join(root, "NotificationDispatch.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-notification-dispatch-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("NotificationDispatch", name));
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
	check("NotificationDispatch", model, config);
	const mutations = [
		[
			"valid /\\ entry /\\ capacity /\\ dispatchAuth)",
			"valid /\\ entry /\\ capacity /\\ TRUE)",
			"BeforeDispatch",
		],
		[
			"valid /\\ entry /\\ capacity /\\ dispatchAuth)",
			"valid /\\ entry /\\ TRUE /\\ dispatchAuth)",
			"BeforeDispatch",
		],
		[
			"ELSE IF sentOk /\\ receiptOk /\\ completionAuth\n",
			"ELSE IF sentOk /\\ receiptOk /\\ TRUE\n",
			"AcceptedEvidence",
		],
		[
			'THEN "accepted" ELSE "unknown"',
			'THEN "accepted" ELSE "accepted"',
			"AcceptedEvidence",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`NotificationDispatchMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"InvalidWitness",
		"CapacityWitness",
		"RevokedWitness",
		"AcceptedWitness",
		"UnknownWitness",
	])
		check(
			`NotificationDispatch${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
