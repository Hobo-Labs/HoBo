import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	type BotComment,
	ESCALATION_HEADING,
	type Outcome,
	type QueueClient,
	type QueueEntry,
	RECOVERY_HEADING,
	RECOVERY_WINDOW_MS,
	type Result,
	recoverQueueHead,
	STUCK_AFTER_MS,
} from "../ci/merge-queue-head.mts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-20T05:58:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

type Entry = { number: number; headOid: string; enqueuedMs: number };
type Call =
	| Readonly<{ kind: "dequeue"; pullId: string }>
	| Readonly<{ kind: "enqueue"; pullId: string; headOid: string }>;

class FakeGitHub implements QueueClient {
	now = START;
	queue: Entry[] = [];
	runs = new Set<string>();
	comments = new Map<number, BotComment[]>();
	issues: string[] = [];
	calls: Call[] = [];
	canEnqueue = true;
	dequeueAnswer: Outcome = "ok";
	enqueueAnswer: Outcome = "ok";
	commentAnswer: Outcome = "ok";
	changeOnSecondRead = false;
	reads = 0;

	add(number: number, headOid: string, enqueuedMs = this.now): void {
		this.queue.push({ number, headOid, enqueuedMs });
	}
	runKey(entry: Entry): string {
		return `${entry.number}@${entry.enqueuedMs}`;
	}
	async entries(): Promise<readonly QueueEntry[]> {
		this.reads += 1;
		if (this.reads === 2 && this.changeOnSecondRead && this.queue[0]) {
			const head = this.queue[0];
			head.headOid = `${head.headOid}f`;
		}
		return this.queue.map((entry, index) => ({
			position: index + 1,
			enqueuedAt: iso(entry.enqueuedMs),
			pullId: `PR_${entry.number}`,
			number: entry.number,
			headOid: entry.headOid,
			canEnqueue: this.canEnqueue,
		}));
	}
	async hasRunSince(pull: number, since: string): Promise<boolean> {
		return this.runs.has(`${pull}@${Date.parse(since)}`);
	}
	async botComments(pull: number): Promise<readonly BotComment[]> {
		return this.comments.get(pull) ?? [];
	}
	async dequeue(pullId: string): Promise<Outcome> {
		this.calls.push({ kind: "dequeue", pullId });
		if (this.dequeueAnswer !== "ok") return this.dequeueAnswer;
		this.queue = this.queue.filter((entry) => `PR_${entry.number}` !== pullId);
		return "ok";
	}
	async enqueue(pullId: string, headOid: string): Promise<Outcome> {
		this.calls.push({ kind: "enqueue", pullId, headOid });
		if (this.enqueueAnswer !== "ok") return this.enqueueAnswer;
		this.add(Number(pullId.slice(3)), headOid);
		return "ok";
	}
	async comment(pull: number, body: string): Promise<Outcome> {
		if (this.commentAnswer !== "ok") return this.commentAnswer;
		this.comments.set(pull, [
			...(this.comments.get(pull) ?? []),
			{ body, createdAt: iso(this.now) },
		]);
		return "ok";
	}
	async escalate(_title: string, body: string): Promise<Outcome> {
		this.issues.push(body);
		return "ok";
	}
	async tick(dryRun = false): Promise<Result> {
		this.reads = 0;
		this.calls = [];
		const lines: string[] = [];
		const result = await recoverQueueHead(this, this.now, dryRun, (line) =>
			lines.push(line),
		);
		this.changeOnSecondRead = false;
		return result;
	}
}

function stuckQueue(): FakeGitHub {
	const github = new FakeGitHub();
	github.add(6293, "aaaaaaaaaaaaaaaa");
	github.add(6322, "bbbbbbbbbbbbbbbb", START + 7 * MINUTE);
	github.now = START + STUCK_AFTER_MS;
	return github;
}

describe("the merge queue head recovery", () => {
	it("dequeues a head that went ten minutes without a run and queues it again at the same head", async () => {
		const github = stuckQueue();
		assert.equal(await github.tick(), "recovered");
		assert.deepEqual(github.calls, [
			{ kind: "dequeue", pullId: "PR_6293" },
			{ kind: "enqueue", pullId: "PR_6293", headOid: "aaaaaaaaaaaaaaaa" },
		]);
		assert.deepEqual(
			github.queue.map((entry) => entry.number),
			[6322, 6293],
		);
		assert.ok(
			github.comments.get(6293)?.[0]?.body.startsWith(RECOVERY_HEADING),
		);
	});

	it("leaves a head alone one minute before the ten minutes are up", async () => {
		const github = stuckQueue();
		github.now -= MINUTE;
		assert.equal(await github.tick(), "fresh");
		assert.deepEqual(github.calls, []);
	});

	it("leaves a head that has a merge-group run", async () => {
		const github = stuckQueue();
		github.runs.add(`6293@${START}`);
		assert.equal(await github.tick(), "running");
		assert.deepEqual(github.calls, []);
	});

	it("does nothing when the head's commit changed between reading the queue and acting", async () => {
		const github = stuckQueue();
		github.changeOnSecondRead = true;
		assert.equal(await github.tick(), "changed");
		assert.deepEqual(github.calls, []);
	});

	it("opens the ci-health issue instead of recovering the same pull request twice in an hour", async () => {
		const github = stuckQueue();
		assert.equal(await github.tick(), "recovered");
		github.queue.reverse();
		github.now += STUCK_AFTER_MS;
		assert.equal(await github.tick(), "repeat");
		assert.deepEqual(github.calls, []);
		assert.equal(github.issues.length, 1);
		assert.ok(
			github.comments
				.get(6293)
				?.some((comment) => comment.body.startsWith(ESCALATION_HEADING)),
		);
	});

	it("degrades to an issue and a comment when the token may not queue pull requests", async () => {
		const github = stuckQueue();
		github.canEnqueue = false;
		assert.equal(await github.tick(), "denied");
		assert.deepEqual(github.calls, []);
		assert.equal(github.issues.length, 1);
	});

	it("degrades to an issue when the dequeue mutation is refused, leaving the entry queued", async () => {
		const github = stuckQueue();
		github.dequeueAnswer = "forbidden";
		assert.equal(await github.tick(), "denied");
		assert.equal(github.queue[0]?.number, 6293);
		assert.equal(github.issues.length, 1);
	});

	it("reports in the issue that a refused enqueue left the pull request out of the queue", async () => {
		const github = stuckQueue();
		github.enqueueAnswer = "forbidden";
		assert.equal(await github.tick(), "denied");
		assert.match(github.issues[0] ?? "", /it is out of the queue/u);
	});

	it("only reports on a manual dry run", async () => {
		const github = stuckQueue();
		assert.equal(await github.tick(true), "dry-run");
		assert.deepEqual(github.calls, []);
		assert.equal(github.comments.size, 0);
	});
});

type Model = { pulls: number };

class Advance implements fc.AsyncCommand<Model, FakeGitHub> {
	readonly minutes: number;
	constructor(minutes: number) {
		this.minutes = minutes;
	}
	check() {
		return true;
	}
	async run(_model: Model, github: FakeGitHub) {
		github.now += this.minutes * MINUTE;
	}
	toString() {
		return `advance(${this.minutes}m)`;
	}
}

class Enqueue implements fc.AsyncCommand<Model, FakeGitHub> {
	check() {
		return true;
	}
	async run(model: Model, github: FakeGitHub) {
		model.pulls += 1;
		github.add(7000 + model.pulls, `${model.pulls}`.padStart(16, "c"));
	}
	toString() {
		return "enqueue";
	}
}

class StartRun implements fc.AsyncCommand<Model, FakeGitHub> {
	check() {
		return true;
	}
	async run(_model: Model, github: FakeGitHub) {
		const head = github.queue[0];
		if (head) github.runs.add(github.runKey(head));
	}
	toString() {
		return "startRun(head)";
	}
}

class SetAnswers implements fc.AsyncCommand<Model, FakeGitHub> {
	readonly canEnqueue: boolean;
	readonly dequeueAnswer: Outcome;
	readonly enqueueAnswer: Outcome;
	constructor(
		canEnqueue: boolean,
		dequeueAnswer: Outcome,
		enqueueAnswer: Outcome,
	) {
		this.canEnqueue = canEnqueue;
		this.dequeueAnswer = dequeueAnswer;
		this.enqueueAnswer = enqueueAnswer;
	}
	check() {
		return true;
	}
	async run(_model: Model, github: FakeGitHub) {
		github.canEnqueue = this.canEnqueue;
		github.dequeueAnswer = this.dequeueAnswer;
		github.enqueueAnswer = this.enqueueAnswer;
	}
	toString() {
		return `answers(canEnqueue=${this.canEnqueue}, dequeue=${this.dequeueAnswer}, enqueue=${this.enqueueAnswer})`;
	}
}

class Tick implements fc.AsyncCommand<Model, FakeGitHub> {
	readonly changeBetweenReads: boolean;
	constructor(changeBetweenReads: boolean) {
		this.changeBetweenReads = changeBetweenReads;
	}
	check() {
		return true;
	}
	async run(_model: Model, github: FakeGitHub) {
		const head = github.queue[0];
		const stuck =
			head !== undefined &&
			github.now - head.enqueuedMs >= STUCK_AFTER_MS &&
			!github.runs.has(github.runKey(head));
		const recoveredRecently =
			head !== undefined &&
			(github.comments.get(head.number) ?? []).some(
				(comment) =>
					comment.body.startsWith(RECOVERY_HEADING) &&
					github.now - Date.parse(comment.createdAt) < RECOVERY_WINDOW_MS,
			);
		const permitted =
			github.canEnqueue &&
			github.dequeueAnswer === "ok" &&
			github.enqueueAnswer === "ok";
		const issuesBefore = github.issues.length;
		github.changeOnSecondRead = this.changeBetweenReads;
		const result = await github.tick();
		const mutated = github.calls.length > 0;

		if (!stuck)
			assert.ok(!mutated, `mutated a head that was not stuck: ${result}`);
		if (recoveredRecently || this.changeBetweenReads || !github.canEnqueue)
			assert.ok(!mutated, `mutated against a guard: ${result}`);
		for (const call of github.calls)
			assert.equal(call.pullId, `PR_${head?.number}`);
		const enqueued = github.calls.find((call) => call.kind === "enqueue");
		if (enqueued?.kind === "enqueue")
			assert.equal(enqueued.headOid, head?.headOid);
		if (stuck && !recoveredRecently && !this.changeBetweenReads && permitted)
			assert.equal(result, "recovered");
		if (stuck && !recoveredRecently && !this.changeBetweenReads && !permitted) {
			const refusal = !github.canEnqueue
				? "forbidden"
				: github.dequeueAnswer !== "ok"
					? github.dequeueAnswer
					: github.enqueueAnswer;
			assert.equal(result, refusal === "forbidden" ? "denied" : "failed");
			assert.ok(
				github.issues.length > issuesBefore ||
					(github.comments.get(head.number) ?? []).some((comment) =>
						comment.body.startsWith(ESCALATION_HEADING),
					),
			);
		}
		if (stuck && recoveredRecently) assert.equal(result, "repeat");
	}
	toString() {
		return `tick(changeBetweenReads=${this.changeBetweenReads})`;
	}
}

function recoveriesWithinAnHour(github: FakeGitHub): boolean {
	for (const comments of github.comments.values()) {
		const times = comments
			.filter((comment) => comment.body.startsWith(RECOVERY_HEADING))
			.map((comment) => Date.parse(comment.createdAt));
		for (let index = 1; index < times.length; index += 1) {
			const current = times[index];
			const previous = times[index - 1];
			if (
				current !== undefined &&
				previous !== undefined &&
				current - previous < RECOVERY_WINDOW_MS
			)
				return true;
		}
	}
	return false;
}

const outcome = fc.constantFrom<Outcome>("ok", "ok", "forbidden", "failed");
const commands = [
	fc.integer({ min: 1, max: 30 }).map((minutes) => new Advance(minutes)),
	fc.constant(new Enqueue()),
	fc.constant(new StartRun()),
	fc
		.tuple(fc.boolean(), outcome, outcome)
		.map(
			([canEnqueue, dequeue, enqueue]) =>
				new SetAnswers(canEnqueue, dequeue, enqueue),
		),
	fc.boolean().map((change) => new Tick(change)),
];

describe("the merge queue head recovery, against a fake merge queue", () => {
	it("acts only on a runless head past ten minutes that did not change, at most once an hour per pull request, and degrades when refused", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.commands(commands, { maxCommands: 60 }),
				async (sequence) => {
					const github = new FakeGitHub();
					github.add(7000, "0000000000000000");
					await fc.asyncModelRun(
						() => ({ model: { pulls: 0 }, real: github }),
						sequence,
					);
					assert.ok(!recoveriesWithinAnHour(github));
				},
			),
			{ numRuns: 300 },
		);
	});
});
