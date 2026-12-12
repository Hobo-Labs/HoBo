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
const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "WebSocketClose.tla"), "utf8");
const config = readFileSync(join(directory, "WebSocketClose.cfg"), "utf8");
const queueSource = readFileSync(
	join(directory, "WebSocketCloseQueue.tla"),
	"utf8",
);
const queueConfig = readFileSync(
	join(directory, "WebSocketCloseQueue.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-close-model-"));

function check(
	name: string,
	model: string,
	cfg: string,
	violation?: string,
	module = "WebSocketClose",
) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll(module, name));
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
	if (violation === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
	} else if (
		result.status === 0 ||
		!output.includes(`Invariant ${violation} is violated`)
	) {
		throw new Error(`${name} did not violate ${violation}:\n${output}`);
	}
	process.stdout.write(`${name}: checked\n`);
}

try {
	check("WebSocketClose", source, config);
	for (const [index, [before, after, invariant]] of [
		[
			'Send == /\\ state = "open" /\\ result = "none" /\\ sent < 1',
			"Send == /\\ sent < 1",
			"NoSendAfterDispatch",
		],
		[
			'Deny == /\\ state = "open" /\\ result = "none"',
			'Deny == /\\ state \\in {"open", "closing"} /\\ result \\in {"none", "pending"}',
			"NoFalseDenial",
		],
		[
			'CloseEvent == /\\ state = "closing"',
			'CloseEvent == /\\ state \\in {"open", "closing"}',
			"EventAfterDispatch",
		],
		[
			'CloseEvent == /\\ state = "closing" /\\ ~active',
			'CloseEvent == /\\ state = "closing"',
			"NoCloseWhileActive",
		],
		["/\\ (localSuccess \\/ externalEvidence)", "/\\ TRUE", "CloseHasEvidence"],
	].entries()) {
		if (source.split(before).length !== 2)
			throw new Error(`mutation target changed: ${before}`);
		check(
			`WebSocketCloseMutation${index}`,
			source.replace(before, after),
			config,
			invariant,
		);
	}
	for (const witness of [
		"WitnessUnknown",
		"WitnessClosedBeforeReply",
		"WitnessLateRecovery",
	])
		check(
			`WebSocketClose${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	check(
		"WebSocketCloseQueue",
		queueSource,
		queueConfig,
		undefined,
		"WebSocketCloseQueue",
	);
	const guard = "/\\ processed < Max";
	if (queueSource.split(guard).length !== 2)
		throw new Error("queue mutation target changed");
	check(
		"WebSocketCloseQueueMutation",
		queueSource.replace(guard, "/\\ TRUE"),
		queueConfig,
		"PassBound",
		"WebSocketCloseQueue",
	);
	for (const witness of [
		"WitnessResume",
		"WitnessArrivalDuringFlush",
		"WitnessOverflow",
	])
		check(
			`WebSocketCloseQueue${witness}`,
			queueSource,
			`${queueConfig}\nINVARIANT ${witness}\n`,
			witness,
			"WebSocketCloseQueue",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
