import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	assessMove,
	encodeSnapshot,
	localMoveAuthority,
	type MoveChecks,
	type MoveRequest,
	rehearseMove,
	type SnapshotObject,
} from "@hobo/trails/recovery";

import { parseMoveRecord } from "./_generated/cue/nod_move/parse.js";
import { reportMove } from "./move-evidence.mts";
import { reviewMoveReturn } from "./move-return.mts";

type Authority = ReturnType<typeof localMoveAuthority>;
type Decision = ReturnType<typeof reviewMoveReturn>;
type Interruption = "copy-check" | "last-check";
type Step =
	| "move-started"
	| "readiness-failed"
	| "source-reopened"
	| "destination-write-confirmed"
	| "destination-failed"
	| "operator-access-lost"
	| "operator-access-restored"
	| "decision"
	| "recovery-interrupted"
	| "recovery-completed";

interface TraceEvent {
	readonly atMs: number;
	readonly step: Step;
	readonly detail: string | null;
}

const historyFile = "history";
const workspaceFile = "workspace/notes";
const probeIntervalMs = 1_000;
const approvedDowntimeMs = 60_000;
const overlapLimitMs = 3_600_000;
const sourceMicrosPerHour = 7_000;
const destinationMicrosPerHour = 9_000;

const sha256 = (data: string | Uint8Array) =>
	createHash("sha256").update(data).digest("hex");
const digestOf = (data: string | Uint8Array) => `sha256:${sha256(data)}`;

class OperatorAccessLost extends Error {}

function capture(copy: string): SnapshotObject[] {
	return readdirSync(copy, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort()
		.map((file) => ({ path: relative(copy, file), bytes: readFileSync(file) }));
}

const checksum = (copy: string) => digestOf(encodeSnapshot(capture(copy)));

function records(copy: string) {
	return readFileSync(join(copy, historyFile), "utf8")
		.split("\n")
		.filter(Boolean);
}

function commits(copy: string) {
	let previous = "";
	return records(copy).map((record) => {
		previous = digestOf(`${previous}\n${record}`);
		return previous;
	});
}

function lastRecord(copy: string) {
	const history = commits(copy);
	return { number: history.length, digest: history.at(-1) ?? "none" };
}

function moveRequest(objects: readonly SnapshotObject[]): MoveRequest {
	const running = { bytes: null, supported: true };
	return {
		source: "current-copy",
		target: "next-copy",
		applicationDigest: sha256("nod-rehearsal-application"),
		routeDigest: sha256("nod-rehearsal-route"),
		snapshotDigest: sha256(encodeSnapshot(objects)),
		sourceSchema: "rehearsal",
		supportedSchemas: ["rehearsal"],
		resources: [
			{ id: "server", kind: "web", ...running },
			{ id: "scheduler", kind: "worker", ...running },
			...objects.map(({ path, bytes }) => ({
				id: path,
				kind: path === historyFile ? ("database" as const) : ("files" as const),
				bytes: bytes.length,
				supported: true,
			})),
		],
		capacityBytes: 1_000_000,
		availableSlots: 2,
		egressMicrosPerGB: 0,
		overlapMicrosPerHour: sourceMicrosPerHour + destinationMicrosPerHour,
		overlapMs: overlapLimitMs,
		dnsTtlMs: probeIntervalMs,
		freezeLimitMs: approvedDowntimeMs,
		budgetMicros: 1_000_000,
		validatedBackup: true,
	};
}

function openRehearsal(root: string) {
	const source = join(root, "source");
	mkdirSync(join(source, "workspace"), { recursive: true });
	writeFileSync(join(source, historyFile), "");
	writeFileSync(join(source, workspaceFile), "synthetic workspace file\n");

	const moveAuthority = localMoveAuthority(
		join(root, "move-authority"),
		source,
		join(root, "destination"),
	);
	const authorities: Authority[] = [moveAuthority];
	const running = new Set([source]);
	const acknowledged: string[] = [];
	const due: string[] = [];
	const ran: string[] = [];
	const trace: TraceEvent[] = [];
	const probes: string[] = [];
	let elapsedMs = 0;
	let operatorAccess = true;
	let current = source;
	let destination: string | undefined;
	let transferredHead: string | undefined;
	let transferredBytes = 0;
	let destinationConfirmedWrite = false;
	let recovered: string | undefined;
	let recoveryAuthority: Authority | undefined;
	let lastVerifiedRecord: ReturnType<typeof lastRecord> | null = null;
	let decision: Decision | undefined;

	const now = () => elapsedMs;
	const note = (step: Step, detail: string | null = null) =>
		trace.push({ atMs: elapsedMs, step, detail });
	const copies = () =>
		[source, destination, recovered].filter((copy) => copy !== undefined);

	async function writersFor(copy: string) {
		const writers: Authority[] = [];
		if (!running.has(copy)) return writers;
		for (const authority of authorities) {
			const opened = await authority
				.withWriter(async (routed) => routed === copy)
				.catch(() => false);
			if (opened) writers.push(authority);
		}
		return writers;
	}

	async function activeWriters() {
		let writers = 0;
		for (const copy of copies()) writers += (await writersFor(copy)).length;
		return writers;
	}

	async function probe() {
		const reachable = (await activeWriters()) > 0;
		probes.push(`${elapsedMs},${reachable ? "reachable" : "unreachable"}`);
		elapsedMs += probeIntervalMs;
	}

	async function write(copy: string, record: string) {
		const [writer] = await writersFor(copy);
		if (!writer) return false;
		await writer.withWriter(async (routed) =>
			appendFileSync(join(routed, historyFile), `${record}\n`),
		);
		acknowledged.push(lastRecord(copy).digest);
		return true;
	}

	async function runSchedules() {
		for (const copy of copies())
			for (const action of due) {
				if (records(copy).includes(`ran ${action}`)) continue;
				if (await write(copy, `ran ${action}`)) ran.push(action);
			}
	}

	function reopen(copy: string) {
		const record = lastRecord(copy);
		if (record.digest !== acknowledged.at(-1))
			throw new Error("The reopened copy lacks the last confirmed record");
		lastVerifiedRecord = record;
		current = copy;
		running.add(copy);
	}

	function destinationWrites(head: string) {
		if (destinationConfirmedWrite) return "observed";
		return head === transferredHead ? "none" : "unknown";
	}

	function inspect(copy: string) {
		if (!operatorAccess) throw new OperatorAccessLost();
		return lastRecord(copy).digest;
	}

	function review() {
		if (!destination) throw new Error("Rehearse the move before its recovery");
		const destinationSnapshot = inspect(destination);
		return reviewMoveReturn({
			fenced: running.size === 0,
			lastCommitted: acknowledged.at(-1) ?? "none",
			sourceSnapshot: inspect(source),
			destinationSnapshot,
			destinationWrites: destinationWrites(destinationSnapshot),
		});
	}

	function decide(next: Decision) {
		decision = next;
		note("decision", describeDecision());
		return next;
	}

	function describeDecision() {
		if (!decision) return "undecided";
		return decision.action === "hold" ? decision.reason : decision.action;
	}

	async function transfer(
		authority: Authority,
		from: string,
		checks: Pick<MoveChecks, "capture" | "readProbe" | "afterActivation">,
	) {
		const objects = capture(from);
		const request = moveRequest(objects);
		const head = lastRecord(from).digest;
		const verify = async (copy: string) =>
			lastRecord(copy).digest === head &&
			(copy !== source || decision?.action !== "hold");
		const proof = await rehearseMove(
			request,
			assessMove(request).digest,
			async () => objects,
			join(root, "trial"),
			{ verify, now },
		);
		const result = await authority.cutover(
			request,
			proof,
			authority.confirmation(proof),
			{
				...checks,
				now,
				verify,
				async drain() {
					running.delete(from);
					await probe();
					return running.size;
				},
			},
		);
		transferredBytes += result.transferBytes;
		return result;
	}

	async function move(failure: "readiness" | "after-write") {
		note("move-started");
		const { status } = await transfer(moveAuthority, source, {
			async capture(copy) {
				await probe();
				return capture(copy);
			},
			async readProbe(target) {
				destination = target;
				transferredHead = lastRecord(target).digest;
				await probe();
				if (failure !== "readiness") return true;
				note("readiness-failed");
				decide(review());
				return false;
			},
			async afterActivation() {
				if (!destination) return false;
				current = destination;
				running.add(destination);
				destinationConfirmedWrite = await write(
					destination,
					"destination record",
				);
				if (destinationConfirmedWrite)
					note("destination-write-confirmed", acknowledged.at(-1));
				await probe();
				running.delete(destination);
				return false;
			},
		});
		if (status === "returned") reopen(source);
		note(status === "returned" ? "source-reopened" : "destination-failed");
		await probe();
	}

	async function repair(failed: string, interruption?: Interruption) {
		if (!recoveryAuthority) {
			recoveryAuthority = localMoveAuthority(
				join(root, "recovery-authority"),
				failed,
				join(root, "recovered"),
			);
			authorities.push(recoveryAuthority);
		}
		const { status, target } = await transfer(recoveryAuthority, failed, {
			async capture(copy) {
				await probe();
				if (interruption === "copy-check" && copy !== failed)
					throw new Error("Rehearsed interruption");
				return capture(copy);
			},
			readProbe: async (_, percent) =>
				!(interruption === "last-check" && percent === 100),
			afterActivation: async () => true,
		});
		if (status !== "switched" || !target) return false;
		recovered = target;
		reopen(target);
		return true;
	}

	async function recover(interruption?: Interruption) {
		let next: Decision;
		try {
			next = decide(review());
		} catch (error) {
			if (!(error instanceof OperatorAccessLost)) throw error;
			note("operator-access-lost");
			await probe();
			return "held";
		}
		await probe();
		if (next.action !== "review-destination-recovery" || !destination)
			return "held";
		const completed = await repair(destination, interruption);
		note(completed ? "recovery-completed" : "recovery-interrupted");
		await probe();
		return completed ? "recovered" : "interrupted";
	}

	function setOperatorAccess(granted: boolean) {
		operatorAccess = granted;
		if (granted) note("operator-access-restored");
	}

	function inventory() {
		const names = ["source", "destination", "recovered"];
		return copies().map((copy, index) => ({
			copy: names[index],
			lastRecord: lastRecord(copy),
			checksum: checksum(copy),
		}));
	}

	async function summarize() {
		return {
			decision,
			lastVerifiedRecord,
			report: reportMove(
				probes.join("\n"),
				parseMoveRecord({
					approvedDowntimeMs,
					transferredBytes,
					writes: { acknowledged, readBack: commits(current) },
					workspace: {
						source: digestOf(readFileSync(join(source, workspaceFile))),
						destination: digestOf(readFileSync(join(current, workspaceFile))),
					},
					vaultReadable: null,
					activeSchedulers: await activeWriters(),
					actions: { due, ran },
					overlap: { elapsedMs, sourceMicrosPerHour, destinationMicrosPerHour },
				}),
			),
			remainingMicrosPerHour: sourceMicrosPerHour + destinationMicrosPerHour,
			trace,
		};
	}

	return {
		source,
		due,
		write,
		probe,
		move,
		recover,
		runSchedules,
		startByMistake: (copy: string) => running.add(copy),
		setOperatorAccess,
		inventory,
		summarize,
		describeDecision,
		contents: () => checksum(root),
		loseDestinationRecord() {
			if (!destination) return;
			writeFileSync(
				join(destination, historyFile),
				`${records(destination).slice(0, -1).join("\n")}\n`,
			);
		},
	};
}

type Rehearsal = ReturnType<typeof openRehearsal>;

const cases = {
	"failed-readiness": {
		failure: "readiness",
		expected: "review-source-return",
		finish: async (rehearsal) => rehearsal.describeDecision(),
	},
	"failed-after-write": {
		failure: "after-write",
		expected: "recovered",
		finish: (rehearsal) => rehearsal.recover(),
	},
	"interrupted-recovery": {
		failure: "after-write",
		expected: "interrupted, interrupted, recovered",
		finish: async (rehearsal) =>
			[
				await rehearsal.recover("copy-check"),
				await rehearsal.recover("last-check"),
				await rehearsal.recover(),
			].join(", "),
	},
	"operator-access-lost": {
		failure: "after-write",
		expected: "held unchanged, recovered",
		async finish(rehearsal) {
			rehearsal.setOperatorAccess(false);
			const held = await holdUnchanged(rehearsal);
			rehearsal.setOperatorAccess(true);
			return `${held}, ${await rehearsal.recover()}`;
		},
	},
	"unknown-state": {
		failure: "after-write",
		expected: "held unchanged, writer-or-snapshot-state-unverified",
		async finish(rehearsal) {
			rehearsal.loseDestinationRecord();
			const held = await holdUnchanged(rehearsal);
			return `${held}, ${rehearsal.describeDecision()}`;
		},
	},
} satisfies Record<
	string,
	{
		failure: "readiness" | "after-write";
		expected: string;
		finish: (rehearsal: Rehearsal) => Promise<string>;
	}
>;

async function holdUnchanged(rehearsal: Rehearsal) {
	const before = rehearsal.contents();
	const outcome = await rehearsal.recover();
	return `${outcome} ${rehearsal.contents() === before ? "unchanged" : "changed"}`;
}

async function rehearseCase(name: keyof typeof cases, root: string) {
	const { failure, expected, finish } = cases[name];
	const rehearsal = openRehearsal(root);
	const { source, due } = rehearsal;
	await rehearsal.write(source, "first source record");
	await rehearsal.write(source, "second source record");
	due.push("reminder-1");
	await rehearsal.runSchedules();
	await rehearsal.probe();
	const before = rehearsal.inventory();
	await rehearsal.move(failure);
	due.push("reminder-2");
	await rehearsal.runSchedules();
	const outcome = await finish(rehearsal);
	rehearsal.startByMistake(source);
	const sourceAcceptsWrites = await rehearsal.write(
		source,
		"late source record",
	);
	await rehearsal.runSchedules();
	const summary = await rehearsal.summarize();
	const held = name === "unknown-state";
	return {
		case: name,
		passed:
			outcome === expected &&
			sourceAcceptsWrites === (failure === "readiness") &&
			(held
				? summary.report.activeSchedulers === 0
				: summary.report.failures.length === 0),
		outcome,
		sourceAcceptsWrites,
		inventory: { before, after: rehearsal.inventory() },
		...summary,
	};
}

export async function rehearseMoveReturn() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nod-rehearsal-")));
	try {
		const results: Awaited<ReturnType<typeof rehearseCase>>[] = [];
		for (const name of Object.keys(cases) as (keyof typeof cases)[])
			results.push(await rehearseCase(name, join(root, name)));
		return {
			passed: results.every(({ passed }) => passed),
			clock: "simulated",
			cases: results,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const rehearsal = await rehearseMoveReturn();
	console.log(JSON.stringify(rehearsal, null, "\t"));
	process.exitCode = rehearsal.passed ? 0 : 1;
}
