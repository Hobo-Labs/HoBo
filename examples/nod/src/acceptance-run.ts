import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
	type Challenge,
	createChallenge,
	type Expectation,
	gradeReply,
	type ReplyChecks,
} from "./acceptance-grader.ts";

type SessionStep =
	| "landing"
	| "review"
	| "server"
	| "access"
	| "model"
	| "prompt"
	| "reply"
	| "reopen"
	| "teardown";

type StepResult = "pass" | "fail" | "blocked" | "not run";

type FailureReason =
	| "anonymous-request-admitted"
	| "connected-app-present"
	| "conversation-not-preserved"
	| "credential-missing"
	| "installation-already-used"
	| "message-refused"
	| "model-failed"
	| "model-not-connected"
	| "reply-timeout"
	| "reused-reply"
	| "reused-turn"
	| "second-owner-admitted"
	| "server-offline"
	| "setup-incomplete"
	| "timeout"
	| "turn-cancelled"
	| "turn-missing"
	| "turn-needs-owner"
	| "turn-without-reply"
	| "unexpected-error"
	| "wrong-deadline"
	| "wrong-errands"
	| "wrong-label"
	| "wrong-order";

export class RunRejected extends Error {
	readonly reason: FailureReason;

	constructor(reason: FailureReason) {
		super(reason);
		this.reason = reason;
	}
}

function demand(condition: boolean, reason: FailureReason): asserts condition {
	if (!condition) throw new RunRejected(reason);
}

export interface NodMessage {
	id: string;
	role: "user" | "assistant";
	turnId: string | null;
	text: string;
	approval?: object;
	interaction?: object;
	answerChoicesPending?: boolean;
	retryable?: boolean;
}

export interface NodConversation {
	turns: {
		id: string;
		status:
			| "queued"
			| "running"
			| "succeeded"
			| "waiting"
			| "failed"
			| "cancelled";
		error?: string | null;
	}[];
	messages: NodMessage[];
}

export interface NodModels {
	selection: { connectionId: string; modelId: string } | null;
	connections: { id: string; status: string; models?: { id: string }[] }[];
	selectionIssue?: object;
	selectionChecking?: boolean;
}

interface MessageReceipt {
	messageId: string;
	turnId?: string | null;
}

export interface NodWindow {
	anonymousAccess(): Promise<{ statuses: number[]; visibleMessages: number }>;
	nextSignIn(limitMs: number): Promise<"accepted" | "refused" | "missing">;
	advanceSetup(
		modelConnected: boolean,
	): Promise<"complete" | "clicked" | "waiting">;
	models(): Promise<NodModels>;
	connectedApps(): Promise<number>;
	conversation(): Promise<NodConversation>;
	send(prompt: string): Promise<MessageReceipt>;
	visibleText(id: string, role: NodMessage["role"]): Promise<string>;
	reload(): Promise<void>;
	reopen(): Promise<NodWindow>;
	close(): Promise<void>;
}

export interface NodClient {
	readonly mode: "browser" | "simulated";
	serverState(): Promise<"ready" | "starting" | "unreachable">;
	openFreshWindow(owner: "first" | "second"): Promise<NodWindow>;
}

export const defaultLimits = {
	serverMs: 1_800_000,
	signInMs: 600_000,
	modelMs: 900_000,
	replyMs: 1_800_000,
	pageMs: 35_000,
};

export interface RunReport {
	runId: string;
	mode: NodClient["mode"];
	outcome: "passed" | "failed";
	failure?: { step: SessionStep; reason: FailureReason };
	steps: Record<SessionStep, StepResult>;
	timings: Partial<
		Record<
			| "serverReadyMs"
			| "signInMs"
			| "modelConnectionMs"
			| "firstReplyMs"
			| "followUpReplyMs",
			number
		>
	>;
	serverStartObserved: boolean;
	signInSteps: { credentialEntries: number; setupClicks: number };
	checks: { firstReply?: ReplyChecks; followUpReply?: ReplyChecks };
	connectedApps?: number;
}

const toleratedReadFailures = 5;

export const systemClock = {
	now: () => Date.now(),
	sleep: async (ms: number) => {
		await delay(ms);
	},
};

interface RunOptions {
	deployStartedAt: number;
	limits?: typeof defaultLimits;
	clock?: typeof systemClock;
	challenge?: Challenge;
	onStep?: (step: SessionStep) => void;
}

function modelIsConnected(models: NodModels) {
	const source = models.connections.find(
		({ id }) => id === models.selection?.connectionId,
	);
	return (
		source?.status === "connected" &&
		!models.selectionIssue &&
		!models.selectionChecking &&
		(source.models ?? []).some(({ id }) => id === models.selection?.modelId)
	);
}

function completedReply(
	{ turns, messages }: NodConversation,
	request: { messageId: string; turnId: string },
) {
	const turn = turns.find(({ id }) => id === request.turnId);
	if (!turn || turn.status === "queued" || turn.status === "running")
		return undefined;
	demand(turn.status !== "cancelled", "turn-cancelled");
	demand(turn.status !== "waiting", "turn-needs-owner");
	demand(turn.status === "succeeded" && !turn.error, "model-failed");
	const exchange = messages.filter(({ turnId }) => turnId === turn.id);
	const requests = exchange.filter(({ role }) => role === "user");
	const [asked] = requests;
	demand(
		requests.length === 1 && asked?.id === request.messageId,
		"reused-turn",
	);
	const reply = exchange
		.slice(exchange.indexOf(asked) + 1)
		.filter(({ role }) => role === "assistant")
		.at(-1);
	demand(Boolean(reply?.text.trim()), "turn-without-reply");
	demand(
		!reply?.approval &&
			!reply?.interaction &&
			!reply?.answerChoicesPending &&
			!reply?.retryable,
		"turn-needs-owner",
	);
	return reply;
}

function demandCorrect(checks: ReplyChecks) {
	demand(checks.errands, "wrong-errands");
	demand(checks.label, "wrong-label");
	demand(checks.deadlines, "wrong-deadline");
	demand(checks.order, "wrong-order");
}

export async function runAcceptance(
	client: NodClient,
	{
		deployStartedAt,
		limits = defaultLimits,
		clock = systemClock,
		challenge = createChallenge(),
		onStep,
	}: RunOptions,
) {
	const report: RunReport = {
		runId: randomUUID(),
		mode: client.mode,
		outcome: "passed",
		steps: {
			landing: "not run",
			review: "not run",
			server: "not run",
			access: "not run",
			model: "not run",
			prompt: "not run",
			reply: "not run",
			reopen: "not run",
			teardown: "not run",
		},
		timings: {},
		serverStartObserved: false,
		signInSteps: { credentialEntries: 0, setupClicks: 0 },
		checks: {},
	};
	const { steps, timings, signInSteps, checks } = report;
	const windows = new Set<NodWindow>();
	const knownReplies = new Set<string>();
	const exchanges: {
		messageId: string;
		turnId: string;
		replyId: string;
		text: string;
	}[] = [];

	const waitFor = async <T>(
		limitMs: number,
		reason: () => FailureReason,
		probe: () => Promise<T | undefined | false>,
	) => {
		const deadline = clock.now() + limitMs;
		let readFailures = 0;
		for (;;) {
			let value: T | undefined | false;
			try {
				value = await probe();
				readFailures = 0;
			} catch (error) {
				if (
					error instanceof RunRejected ||
					++readFailures > toleratedReadFailures
				)
					throw error;
			}
			demand(clock.now() <= deadline, reason());
			if (value) return value;
			await clock.sleep(1000);
		}
	};
	const open = async (owner: "first" | "second") => {
		const window = await client.openFreshWindow(owner);
		windows.add(window);
		return window;
	};
	const demandDenied = async (window: NodWindow, reason: FailureReason) => {
		const { statuses, visibleMessages } = await window.anonymousAccess();
		demand(
			statuses.length > 0 &&
				statuses.every((status) => status === 401) &&
				visibleMessages === 0,
			reason,
		);
	};
	const send = async (window: NodWindow, prompt: string) => {
		const sentAt = clock.now();
		const { messageId, turnId } = await window.send(prompt);
		demand(Boolean(turnId), "turn-missing");
		return { messageId, turnId: turnId ?? "", sentAt };
	};
	const receive = async (
		window: NodWindow,
		request: Awaited<ReturnType<typeof send>>,
	) => {
		demand(
			exchanges.every(({ turnId }) => turnId !== request.turnId),
			"reused-turn",
		);
		const reply = await waitFor(
			limits.replyMs,
			() => "reply-timeout",
			async () => {
				const settled = completedReply(await window.conversation(), request);
				if (!settled) return undefined;
				demand(!knownReplies.has(settled.id), "reused-reply");
				const text = await window.visibleText(settled.id, "assistant");
				return text ? { id: settled.id, text } : undefined;
			},
		);
		knownReplies.add(reply.id);
		exchanges.push({
			messageId: request.messageId,
			turnId: request.turnId,
			replyId: reply.id,
			text: reply.text,
		});
		return { text: reply.text, elapsedMs: clock.now() - request.sentAt };
	};
	const grade = (
		turn: keyof typeof checks,
		text: string,
		expected: Expectation,
	) => {
		const result = gradeReply(text, expected);
		checks[turn] = result;
		demandCorrect(result);
	};
	const demandPreserved = (window: NodWindow) =>
		waitFor(
			limits.pageMs,
			() => "conversation-not-preserved",
			async () => {
				for (const { messageId, replyId, text } of exchanges) {
					if (!(await window.visibleText(messageId, "user"))) return false;
					if ((await window.visibleText(replyId, "assistant")) !== text)
						return false;
				}
				return true;
			},
		);
	const failureReason = async (error: Error): Promise<FailureReason> => {
		if (error instanceof RunRejected) return error.reason;
		if ((await client.serverState()) !== "ready") return "server-offline";
		return error.name === "TimeoutError" ? "timeout" : "unexpected-error";
	};
	const perform = async <T>(step: SessionStep, action: () => Promise<T>) => {
		onStep?.(step);
		try {
			const result = await action();
			steps[step] = "pass";
			return result;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			const reason = await failureReason(error);
			steps[step] = reason === "credential-missing" ? "blocked" : "fail";
			report.outcome = "failed";
			report.failure = { step, reason };
			throw error;
		}
	};

	const converse = async () => {
		await perform("server", async () => {
			await waitFor(
				limits.serverMs,
				() => "server-offline",
				async () => {
					const state = await client.serverState();
					if (state === "starting") report.serverStartObserved = true;
					return state === "ready";
				},
			);
			timings.serverReadyMs = clock.now() - deployStartedAt;
		});
		const window = await perform("access", async () => {
			const opened = await open("first");
			await demandDenied(opened, "anonymous-request-admitted");
			const startedAt = clock.now();
			for (;;) {
				const remaining = startedAt + limits.signInMs - clock.now();
				demand(remaining > 0, "credential-missing");
				const attempt = await opened.nextSignIn(remaining);
				demand(attempt !== "missing", "credential-missing");
				signInSteps.credentialEntries++;
				if (attempt === "accepted") break;
			}
			timings.signInMs = clock.now() - startedAt;
			return opened;
		});
		await perform("model", async () => {
			const startedAt = clock.now();
			let connected = false;
			await waitFor(
				limits.modelMs,
				() => (connected ? "setup-incomplete" : "model-not-connected"),
				async () => {
					connected = modelIsConnected(await window.models());
					if (connected) timings.modelConnectionMs ??= clock.now() - startedAt;
					const setup = await window.advanceSetup(connected);
					if (setup === "clicked") signInSteps.setupClicks++;
					return connected && setup === "complete";
				},
			);
			report.connectedApps = await window.connectedApps();
			demand(report.connectedApps === 0, "connected-app-present");
		});
		const request = await perform("prompt", async () => {
			const { messages } = await window.conversation();
			demand(
				messages.every(({ role }) => role !== "user"),
				"installation-already-used",
			);
			for (const { id } of messages) knownReplies.add(id);
			return send(window, challenge.firstPrompt);
		});
		await perform("reply", async () => {
			const first = await receive(window, request);
			timings.firstReplyMs = first.elapsedMs;
			grade("firstReply", first.text, challenge.original);
			const followUp = await receive(
				window,
				await send(window, challenge.followUpPrompt),
			);
			timings.followUpReplyMs = followUp.elapsedMs;
			grade("followUpReply", followUp.text, challenge.revised);
		});
		await perform("reopen", async () => {
			await window.reload();
			await demandPreserved(window);
			const reopened = await window.reopen();
			windows.add(reopened);
			await demandPreserved(reopened);
			const other = await open("second");
			const attempt = await other.nextSignIn(limits.signInMs);
			demand(attempt !== "missing", "credential-missing");
			demand(attempt === "refused", "second-owner-admitted");
			await demandDenied(other, "second-owner-admitted");
		});
	};

	try {
		await converse();
	} catch (error) {
		if (!report.failure) throw error;
	} finally {
		await Promise.allSettled([...windows].map((window) => window.close()));
	}
	return report;
}

export interface QualifyingRun {
	report: RunReport;
	operator: {
		deploymentReceipt: string;
		permittedRealModel: boolean;
		separateMachine: boolean;
		secondOwnerHasOwnInstallation: boolean;
		terminalCommandsByOwner: number;
		cleanupVerified: boolean;
	};
}

export function qualifyAcceptance(runs: readonly QualifyingRun[]) {
	const gaps = new Set<string>();
	const need = (condition: boolean, gap: string) => {
		if (!condition) gaps.add(gap);
	};
	const distinct = (values: string[]) =>
		new Set(values).size === values.length && values.every(Boolean);
	need(runs.length === 3, "three-runs-required");
	need(
		distinct(runs.map(({ report }) => report.runId)) &&
			distinct(runs.map(({ operator }) => operator.deploymentReceipt)),
		"distinct-deployments-required",
	);
	for (const { report, operator } of runs) {
		need(report.mode === "browser", "simulated-run");
		need(report.outcome === "passed", "failed-run");
		need(
			report.serverStartObserved &&
				[
					report.timings.serverReadyMs,
					report.timings.signInMs,
					report.timings.modelConnectionMs,
					report.timings.firstReplyMs,
				].every(Number.isFinite),
			"timing-missing",
		);
		need(report.connectedApps === 0, "connected-app-present");
		need(operator.permittedRealModel === true, "real-model-unconfirmed");
		need(operator.separateMachine === true, "separate-machine-unconfirmed");
		need(
			operator.secondOwnerHasOwnInstallation === true,
			"second-owner-unconfirmed",
		);
		need(
			operator.terminalCommandsByOwner === 0,
			"owner-terminal-commands-present",
		);
		need(operator.cleanupVerified === true, "cleanup-unconfirmed");
	}
	return { accepted: gaps.size === 0, gaps: [...gaps] };
}
