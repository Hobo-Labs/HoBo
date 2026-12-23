import { describe, expect, it } from "vitest";

import {
	createChallenge,
	type Expectation,
	gradeReply,
} from "../src/acceptance-grader.ts";
import {
	defaultLimits,
	type NodClient,
	type NodConversation,
	type NodMessage,
	type NodWindow,
	type QualifyingRun,
	qualifyAcceptance,
	runAcceptance,
} from "../src/acceptance-run.ts";

function answer({ label, labeled, errands }: Expectation) {
	return [...errands]
		.sort((a, b) => a.hour - b.hour)
		.map(
			({ name, task, hour }) =>
				`${hour}:00 — ${task}${name === labeled ? ` ${label}` : ""}`,
		)
		.join("\n");
}

const challenge = createChallenge(() => 0);
const correctFirst = answer(challenge.original);
const correctFollowUp = answer(challenge.revised);

interface Behavior {
	replies: [string, string];
	online(elapsedMs: number): boolean;
	beforeReady: "starting" | "unreachable";
	readFails(read: number): boolean;
	signIn: Awaited<ReturnType<NodWindow["nextSignIn"]>>;
	secondSignIn: Awaited<ReturnType<NodWindow["nextSignIn"]>>;
	modelStatus: string;
	apps: number;
	anonymousStatus: number;
	survivesReopen: boolean;
	conversation(state: NodConversation): NodConversation;
}

async function simulate(overrides: Partial<Behavior> = {}) {
	const behavior: Behavior = {
		replies: [correctFirst, correctFollowUp],
		online: (elapsedMs) => elapsedMs >= 5000,
		beforeReady: "starting",
		readFails: () => false,
		signIn: "accepted",
		secondSignIn: "refused",
		modelStatus: "connected",
		apps: 0,
		anonymousStatus: 401,
		survivesReopen: true,
		conversation: (state) => state,
		...overrides,
	};
	let elapsedMs = 0;
	const state: NodConversation = {
		turns: [],
		messages: [{ id: "welcome", role: "assistant", turnId: null, text: "Hi" }],
	};
	let reads = 0;
	const demandOnline = () => {
		if (!behavior.online(elapsedMs) || behavior.readFails(++reads))
			throw new Error("connection refused");
	};
	const openWindow = (
		signIn: Behavior["signIn"],
		reopened = false,
	): NodWindow => ({
		anonymousAccess: async () => ({
			statuses: [behavior.anonymousStatus],
			visibleMessages: 0,
		}),
		nextSignIn: async () => {
			elapsedMs += 1000;
			return signIn;
		},
		advanceSetup: async (connected) => (connected ? "complete" : "waiting"),
		models: async () => ({
			selection: { connectionId: "local", modelId: "stub" },
			connections: [
				{
					id: "local",
					status: behavior.modelStatus,
					models: [{ id: "stub" }],
				},
			],
		}),
		connectedApps: async () => behavior.apps,
		conversation: async () => {
			demandOnline();
			return behavior.conversation(structuredClone(state));
		},
		send: async (text) => {
			const index = state.turns.length;
			const turnId = `turn-${index}`;
			const request = `request-${index}`;
			state.turns.push({ id: turnId, status: "succeeded" });
			state.messages.push(
				{ id: request, role: "user", turnId, text },
				{
					id: `reply-${index}`,
					role: "assistant",
					turnId,
					text: behavior.replies[index] ?? "",
				},
			);
			return { messageId: request, turnId };
		},
		visibleText: async (id) =>
			reopened && !behavior.survivesReopen
				? ""
				: (state.messages.find((message) => message.id === id)?.text ?? ""),
		reload: async () => {},
		reopen: async () => openWindow(signIn, true),
		close: async () => {},
	});
	const client: NodClient = {
		mode: "simulated",
		serverState: async () =>
			behavior.online(elapsedMs) ? "ready" : behavior.beforeReady,
		openFreshWindow: async (owner) =>
			openWindow(owner === "first" ? behavior.signIn : behavior.secondSignIn),
	};
	return runAcceptance(client, {
		deployStartedAt: 0,
		limits: defaultLimits,
		challenge,
		clock: {
			now: () => elapsedMs,
			sleep: async (ms) => {
				elapsedMs += ms;
			},
		},
	});
}

const changeTurn =
	(index: number, change: Partial<NodConversation["turns"][number]>) =>
	({ turns, messages }: NodConversation) => ({
		turns: turns.map((turn, at) =>
			at === index ? { ...turn, ...change } : turn,
		),
		messages,
	});

const changeMessage =
	(id: string, change: Partial<NodMessage>) =>
	({ turns, messages }: NodConversation) => ({
		turns,
		messages: messages.map((message) =>
			message.id === id ? { ...message, ...change } : message,
		),
	});

describe("simulated Nod acceptance", () => {
	it("completes the harness path without counting as acceptance", async () => {
		const report = await simulate();
		expect(report).toMatchObject({
			mode: "simulated",
			outcome: "passed",
			steps: {
				landing: "not run",
				review: "not run",
				server: "pass",
				access: "pass",
				model: "pass",
				prompt: "pass",
				reply: "pass",
				reopen: "pass",
				teardown: "not run",
			},
			serverStartObserved: true,
			timings: {
				serverReadyMs: 5000,
				signInMs: 1000,
				modelConnectionMs: 0,
				firstReplyMs: 0,
				followUpReplyMs: 0,
			},
			signInSteps: { credentialEntries: 1, setupClicks: 0 },
		});
		expect(qualifyAcceptance(threeRuns(report))).toEqual({
			accepted: false,
			gaps: ["simulated-run"],
		});
	});

	it("survives a brief read failure while waiting for a reply", async () => {
		const report = await simulate({ readFails: (read) => read === 2 });
		expect(report.outcome).toBe("passed");
	});

	it("does not count a closed tunnel as a server start", async () => {
		const report = await simulate({ beforeReady: "unreachable" });
		expect(report.serverStartObserved).toBe(false);
		expect(
			qualifyAcceptance(threeRuns({ ...report, mode: "browser" })).gaps,
		).toEqual(["timing-missing"]);
	});

	it("qualifies only three complete browser runs", async () => {
		const report = await simulate();
		const [first, second, third] = threeRuns({ ...report, mode: "browser" });
		if (!first || !second || !third) throw new Error("Expected three runs");
		const gaps = (...runs: QualifyingRun[]) => qualifyAcceptance(runs).gaps;
		const operator = (change: Partial<QualifyingRun["operator"]>) => ({
			...third,
			operator: { ...third.operator, ...change },
		});
		expect(qualifyAcceptance([first, second, third])).toEqual({
			accepted: true,
			gaps: [],
		});
		expect(gaps()).toEqual(["three-runs-required"]);
		expect(gaps(first, second)).toEqual(["three-runs-required"]);
		expect(gaps(first, second, second)).toEqual([
			"distinct-deployments-required",
		]);
		expect(
			gaps(first, second, {
				...third,
				report: { ...third.report, outcome: "failed", timings: {} },
			}),
		).toEqual(["failed-run", "timing-missing"]);
		expect(
			gaps(
				first,
				second,
				operator({
					permittedRealModel: false,
					separateMachine: false,
					secondOwnerHasOwnInstallation: false,
					terminalCommandsByOwner: 1,
					cleanupVerified: false,
				}),
			),
		).toEqual([
			"real-model-unconfirmed",
			"separate-machine-unconfirmed",
			"second-owner-unconfirmed",
			"owner-terminal-commands-present",
			"cleanup-unconfirmed",
		]);
	});

	it.each<[string, string, string, Partial<Behavior>]>([
		["offline server", "server", "server-offline", { online: () => false }],
		[
			"server lost during the conversation",
			"reply",
			"server-offline",
			{
				online: (elapsedMs) => elapsedMs >= 5000 && elapsedMs < 7000,
				conversation: changeTurn(0, { status: "running" }),
			},
		],
		[
			"reads that keep failing",
			"reply",
			"unexpected-error",
			{ readFails: (read) => read > 1 },
		],
		[
			"public session",
			"access",
			"anonymous-request-admitted",
			{ anonymousStatus: 200 },
		],
		["no credential", "access", "credential-missing", { signIn: "missing" }],
		[
			"refused credential",
			"access",
			"credential-missing",
			{ signIn: "refused" },
		],
		[
			"disconnected model",
			"model",
			"model-not-connected",
			{ modelStatus: "error" },
		],
		["connected app", "model", "connected-app-present", { apps: 1 }],
		[
			"used installation",
			"prompt",
			"installation-already-used",
			{ conversation: changeMessage("welcome", { role: "user" }) },
		],
		[
			"green health check and no reply",
			"reply",
			"reply-timeout",
			{ conversation: changeTurn(0, { status: "running" }) },
		],
		[
			"missing turn",
			"reply",
			"reply-timeout",
			{ conversation: ({ messages }) => ({ turns: [], messages }) },
		],
		[
			"failed model",
			"reply",
			"model-failed",
			{ conversation: changeTurn(0, { status: "failed" }) },
		],
		[
			"cancelled turn",
			"reply",
			"turn-cancelled",
			{ conversation: changeTurn(0, { status: "cancelled" }) },
		],
		[
			"question back to the owner",
			"reply",
			"turn-needs-owner",
			{
				conversation: changeMessage("reply-0", { answerChoicesPending: true }),
			},
		],
		[
			"empty reply",
			"reply",
			"turn-without-reply",
			{ replies: ["", correctFollowUp] },
		],
		[
			"reply seeded before the prompt",
			"reply",
			"reused-reply",
			{ conversation: changeMessage("reply-0", { id: "welcome" }) },
		],
		[
			"reply reused for the follow-up",
			"reply",
			"reused-reply",
			{ conversation: changeMessage("reply-1", { id: "reply-0" }) },
		],
		[
			"both requests in one turn",
			"reply",
			"reused-turn",
			{
				conversation: (state) =>
					state.turns.length === 2
						? changeMessage("request-0", { turnId: "turn-1" })(state)
						: state,
			},
		],
		[
			"stale deadline",
			"reply",
			"wrong-deadline",
			{ replies: [correctFirst, correctFirst] },
		],
		[
			"wrong label",
			"reply",
			"wrong-label",
			{ replies: [correctFirst.replace("SAGE-1", "SAGE-2"), correctFollowUp] },
		],
		[
			"missing errand",
			"reply",
			"wrong-errands",
			{ replies: [correctFirst.replace(/\n.*$/, ""), correctFollowUp] },
		],
		[
			"wrong order",
			"reply",
			"wrong-order",
			{
				replies: [
					correctFirst.split("\n").reverse().join("\n"),
					correctFollowUp,
				],
			},
		],
		[
			"lost conversation",
			"reopen",
			"conversation-not-preserved",
			{ survivesReopen: false },
		],
		[
			"second owner admitted",
			"reopen",
			"second-owner-admitted",
			{ secondSignIn: "accepted" },
		],
		[
			"no second owner",
			"reopen",
			"credential-missing",
			{ secondSignIn: "missing" },
		],
	])("rejects %s at %s", async (_name, step, reason, behavior) => {
		const report = await simulate(behavior);
		expect(report).toMatchObject({
			mode: "simulated",
			outcome: "failed",
			failure: { step, reason },
		});
	});
});

it("grades every generated schedule by its whole message", () => {
	const seen = new Set<string>();
	for (let seed = 0; seed < 500; seed++) {
		let value = seed;
		const generated = createChallenge((max) => {
			value = (value * 48_271 + 11) % 2_147_483_647;
			return value % max;
		});
		seen.add(generated.firstPrompt);
		const { original, revised, firstPrompt, followUpPrompt } = generated;
		const passes = (text: string, expected: Expectation) =>
			Object.values(gradeReply(text, expected)).every(Boolean);
		expect(followUpPrompt).not.toContain(original.label);
		expect(passes(answer(original), original)).toBe(true);
		expect(passes(answer(revised), revised)).toBe(true);
		expect(passes(answer(original), revised)).toBe(false);
		expect(passes(firstPrompt, original)).toBe(false);
		for (const extra of [
			answer(original),
			"Also walk the dog.",
			"Let me know!",
		])
			expect(passes(`${answer(original)}\n${extra}`, original)).toBe(false);
		expect(passes(answer({ ...original, labeled: "bread" }), original)).toBe(
			original.labeled === "bread",
		);
	}
	expect(seen.size).toBeGreaterThan(400);
});

function threeRuns(report: QualifyingRun["report"]): QualifyingRun[] {
	return [1, 2, 3].map((run) => ({
		report: { ...report, runId: `run-${run}` },
		operator: {
			deploymentReceipt: `receipt-${run}`,
			permittedRealModel: true,
			separateMachine: true,
			secondOwnerHasOwnInstallation: true,
			terminalCommandsByOwner: 0,
			cleanupVerified: true,
		},
	}));
}
