/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-chained-type-assertions, anti-slop/no-runtime-typeof, eslint/no-unsafe-optional-chaining -- SAFETY: tests read recorded call arguments of a fake facade; casts select the member under test. */
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import {
	CD_DEFAULTS,
	type ContinuousDelivery,
	FanoutState,
	PipelineRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcilerMode,
	RolloutStrategy,
	TaintEffect,
	VerificationVerdict,
} from "@hobo/cd-core";
import { promotionIdFor } from "@hobo/cd-core/promotion";
import { assertToolSurfaceParity } from "@hobo/mcp";
import { describe, expect, it } from "vitest";
import { createCdDeliveryCommand } from "../src/cd-delivery-command.js";
import {
	CD_DEPLOY_ACTIONS,
	CD_DEPLOY_SUBCOMMANDS,
	matchCdSubcommand,
	runCdDeploySubcommand,
} from "../src/cd-deploy.js";
import { stageCamps } from "../src/cd-pipeline-status.js";
import { isCdReleaseCommand } from "../src/cd-release-command.js";
import { createIncidentCommand } from "../src/incident-command.js";
import {
	BUILD,
	type Call,
	ctx,
	FLEET_GRAPH,
	fakeCd,
	fleetGraphCd,
	host,
	promotion,
	refusal,
	runInput,
} from "./support/cd-fakes.js";

const REQUIRED = [
	"build record",
	"build list",
	"build show",
	"build yank",
	"build bypass",
	"source define",
	"source list",
	"source poll",
	"pipeline apply",
	"pipeline show",
	"pipeline graph",
	"pipeline list",
	"window define",
	"window list",
	"window override",
	"promote",
	"approve",
	"reject",
	"abort",
	"status",
	"logs",
	"rollback",
	"reconcile",
	"preview create",
	"preview list",
	"verify show",
	"verify rerun",
	"verify stop",
	"agent token",
	"agent enroll",
	"agent run",
	"agent revoke",
	"publisher define",
	"metrics",
	"campset define",
	"campset list",
	"camp list",
	"camp show",
	"camp enroll",
	"camp taint",
	"camp untaint",
	"camp manage",
	"placement define",
	"placement decide",
	"placement show",
	"scores report",
	"fanout show",
	"fanout halt",
	"fanout resume",
	"fanout rollback",
	"failover list",
	"failover approve",
	"rebalance",
	"compliance show",
	"agent approve-key",
	"agent accept",
] as const;

async function nodeOf(cd: ContinuousDelivery, name: string) {
	const pipeline = await cd.pipelines.get("web");
	const node = pipeline?.nodes.find((candidate) => candidate.name === name);
	if (!node) throw new Error(`No node ${name}`);
	return node;
}

function applied(verb: string, id: string) {
	return { status: "applied", verb, id };
}

describe("hobo cd CD subcommands (WP18)", () => {
	it("pipeline graph lists the fleet Camps one Placement selects, each with its build", async () => {
		const calls: Call[] = [];
		const out = await runCdDeploySubcommand(
			host(fleetGraphCd(calls)),
			["pipeline", "graph", "web"],
			{ format: "json" },
		);
		expect(out).toMatchObject({ ok: true, code: "HOBO_CD_PIPELINE_GRAPH" });
		expect(out.data).toEqual({
			command: "cd",
			subcommand: "pipeline graph",
			simulated: false,
			...FLEET_GRAPH,
		});
		expect(calls).toContainEqual({
			module: "pipelines",
			method: "available",
			args: [{ pipeline: "web", node: "preview" }],
		});
	});

	it.each([
		{ state: FanoutState.RUNNING, completed: false },
		{ state: FanoutState.HALTED, completed: false },
		{ state: FanoutState.SUPERSEDED, completed: true },
	])(
		"pipeline graph and status keep the fleet's Camps when the newest fan-out has not completed: %o",
		async ({ state, completed }) => {
			const cd = fleetGraphCd(
				[],
				{
					list: () => [{ state, decisionId: "decision-2" }],
					...(!completed && {
						qualified: () => ({ qualifiedCampIds: [] }),
					}),
				},
				{
					decision: (id) =>
						id === "decision-2"
							? { decisionId: id, groups: [{ campIds: ["ap/web-1"] }] }
							: undefined,
				},
			);
			const camps = completed
				? ["ap/web-1", "eu/web-1", "us/web-1"]
				: ["ap/web-1"];
			const graph = await runCdDeploySubcommand(
				host(cd),
				["pipeline", "graph", "web"],
				{ format: "json" },
			);
			expect(graph.data).toMatchObject({
				nodes: [
					{ name: "preview" },
					{
						decisionId: "decision-2",
						camps: camps.map((campId) => ({ campId })),
						qualified: { campIds: completed ? ["eu/web-1"] : [] },
					},
				],
			});
			for (const node of ["preview", "fleet"])
				expect(
					(await stageCamps(cd, "web", await nodeOf(cd, node))).campIds,
				).toEqual(node === "fleet" ? camps : ["preview-a"]);
		},
	);

	it.each([
		{ reason: "drift-proposed", proposed: true },
		{ reason: "drift-escalated", proposed: false },
	])(
		"camp show reports out-of-sync resources when the observation says $reason",
		async ({ reason, proposed }) => {
			const observed = create(ReconcileObservationRecordSchema, {
				campId: "eu/web-1",
				setId: "set-1",
				resources: [
					{ resource: "api", kind: "service", driftKind: "" },
					{
						resource: "worker",
						kind: "service",
						driftKind: "modified:replicas,image",
						classification: "modified",
					},
				],
				reasons: [{ code: reason }],
			});
			const out = await runCdDeploySubcommand(
				host(
					fakeCd({
						inventory: { status: () => ({ campId: "eu/web-1" }) },
						desired: { status: () => observed },
					}),
				),
				["camp", "show", "eu/web-1"],
				{ format: "json" },
			);
			const finding = expect.objectContaining({
				resource: "worker",
				fields: ["image", "replicas"],
			});
			expect(out.data).toMatchObject({
				drift: {
					resources: [finding],
					proposedDiff: proposed ? [finding] : [],
				},
			});
		},
	);

	it("build show includes older promotions and sorts entries chronologically", async () => {
		const calls: Call[] = [];
		const target = promotion({ requestedAt: "2026-01-03T00:00:00Z" });
		const unrelated = promotion({ buildId: `sha256:${"a".repeat(64)}` });
		const cd = fakeCd(
			{
				build: {
					getByAlias: () => ({
						...BUILD,
						recordedAt: "2026-01-01T00:00:00Z",
					}),
					qualifications: () => [
						{ qualifiedAt: "2026-01-02T00:00:00Z", campId: "yard/prod" },
					],
				},
				promotions: {
					list: (query) => {
						const rows = [
							...Array.from({ length: 500 }, () => unrelated),
							target,
						];
						return query ? rows.slice(0, 500) : rows;
					},
				},
			},
			calls,
		);
		const out = await runCdDeploySubcommand(
			host(cd),
			["build", "show", "brave-otter"],
			{ format: "json" },
		);
		expect(out.ok).toBe(true);
		expect(out.data?.timeline).toMatchObject([
			{ kind: "recorded" },
			{ kind: "qualified", campId: "yard/prod" },
			{
				kind: "promotion",
				campId: "yard/prod",
				detail: { promotionId: "prm-1" },
			},
		]);
		expect(calls).toContainEqual({
			module: "promotions",
			method: "list",
			args: [],
		});
	});

	it("build show orders entries by instant across UTC offsets, not by text", async () => {
		const cd = fakeCd(
			{
				build: {
					getByAlias: () => ({
						...BUILD,
						recordedAt: "2026-01-01T01:30:00+01:00",
					}),
					qualifications: () => [
						{ qualifiedAt: "2026-01-01T01:00:00Z", campId: "yard/prod" },
					],
				},
				promotions: {
					list: () => [promotion({ requestedAt: "2026-01-01T00:45:00Z" })],
				},
			},
			[],
		);
		const out = await runCdDeploySubcommand(
			host(cd),
			["build", "show", "brave-otter"],
			{ format: "json" },
		);
		expect(out.ok).toBe(true);
		expect(out.data?.timeline).toMatchObject([
			{ kind: "recorded" },
			{ kind: "promotion" },
			{ kind: "qualified" },
		]);
	});

	it("provides every subcommand the plan names, each with a usage line", () => {
		for (const name of REQUIRED) {
			expect(CD_DEPLOY_SUBCOMMANDS[name]?.usage, name).toMatch(/^hobo cd /);
		}
		// Every mutating subcommand maps to a governed CdAction (D15).
		for (const sub of Object.keys(CD_DEPLOY_ACTIONS))
			expect(CD_DEPLOY_SUBCOMMANDS[sub], sub).toBeDefined();
	});

	it("rejects malformed or delegated Yard enrollment before opening the host", async () => {
		const openCd = async () => {
			throw new Error("Unexpected host open");
		};
		const command = createCdDeliveryCommand({ openCd, env: {} });
		for (const parts of [
			["missing"],
			["restore", "bad"],
			["restore", "one", "two"],
		])
			expect(
				await command.run(runInput(["camp", "enroll", ...parts])),
			).toMatchObject({ status: "usage" });
		for (const env of [
			{ HOBO_AGENT_ID: "delegated" },
			{ HOBO_CD_TOPOLOGY: "untrusted.mjs" },
			{ HOBO_CD_APPLICATION_TARGETS: "external" },
		])
			expect(
				await createCdDeliveryCommand({ openCd, env }).run(
					runInput(["camp", "enroll", "restore"]),
				),
			).toMatchObject({ status: "usage" });
	});

	it("matches two-word groups before single words", () => {
		expect(matchCdSubcommand(["build", "show", "x"])).toEqual({
			name: "build show",
			rest: ["x"],
		});
		expect(matchCdSubcommand(["promote", "x"])).toEqual({
			name: "promote",
			rest: ["x"],
		});
		expect(matchCdSubcommand(["nope"])).toBeUndefined();
	});

	it("promotes a source candidate and keeps pending decisions distinct from lineage exceptions", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				deliveryActions: {
					dispatch: (action) =>
						(action as { verb: string }).verb === "promote-origin"
							? { ok: true, value: applied("promote-origin", BUILD.buildId) }
							: isDeepStrictEqual(action, { verb: "approve", id: "prm-1" })
								? { ok: true, value: applied("approve", "prm-1") }
								: refusal("promotion-unauthorized", "Ask a human"),
				},
			},
			calls,
		);
		const runtime = host(cd);
		const flags = { pipeline: "web", node: "preview" };
		const command = createCdDeliveryCommand({
			env: {},
			hoboHome: "/tmp/h",
			openCd: async () => ({
				ok: true,
				value: { host: runtime, close: async () => {} },
			}),
		});
		const selected = await command.run(
			runInput(["promote", "origin", "ci"], {
				...flags,
				cwd: "/work",
			}),
		);
		expect(selected.ok).toBe(true);
		expect(calls[0]).toEqual({
			module: "deliveryActions",
			method: "dispatch",
			args: [{ verb: "promote-origin", ...flags, origin: "ci" }, ctx],
		});
		for (const args of [
			["reject", "prm-1"],
			["reject"],
			["approve", "prm-1", "other"],
			["approve"],
			["promote", "approve", "prm-1"],
		])
			expect((await runCdDeploySubcommand(runtime, args, {})).ok).toBe(false);
		expect(
			(
				await runCdDeploySubcommand(runtime, ["promote", "origin", "ci"], {
					...flags,
					propose: true,
				})
			).ok,
		).toBe(false);
		expect(
			(await runCdDeploySubcommand(runtime, ["approve", "prm-1"], {})).ok,
		).toBe(true);
		const denied = await runCdDeploySubcommand(runtime, ["reject", "prm-1"], {
			reason: "smoke test failed",
		});
		expect(denied.ok).toBe(false);
		expect(calls.slice(1)).toEqual([
			{
				module: "deliveryActions",
				method: "dispatch",
				args: [{ verb: "approve", id: "prm-1" }, ctx],
			},
			{
				module: "deliveryActions",
				method: "dispatch",
				args: [
					{ verb: "reject", id: "prm-1", reason: "smoke test failed" },
					ctx,
				],
			},
		]);
	});
	it.each([
		[PromotionState.FAILED, "HOBO_CD_PROMOTION_ABORTED"],
		[PromotionState.VERIFYING, "HOBO_CD_PROMOTION_ABORTING"],
	])("abort in state %s reports %s", async (state, code) => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				deliveryActions: {
					dispatch: () => ({
						ok: true,
						value: {
							...applied("abort", "prm-1"),
							promotion: promotion({ state }),
						},
					}),
				},
			},
			calls,
		);
		const abort = (flags: Readonly<Record<string, string>>) =>
			runCdDeploySubcommand(host(cd), ["abort", "prm-1"], flags);
		expect(await abort({})).toMatchObject({ status: "usage" });
		expect(await abort({ reason: "bad release" })).toMatchObject({
			ok: true,
			code,
		});
		expect(calls).toEqual([
			{
				module: "deliveryActions",
				method: "dispatch",
				args: [{ verb: "abort", id: "prm-1", reason: "bad release" }, ctx],
			},
		]);
	});
	it("says how a person decides what an agent proposed, and reports the decision", async () => {
		const id = "proposal_1";
		const waiting = { status: "proposed", id, proposal: { state: "x" } };
		const agent = fakeCd({
			deliveryActions: {
				dispatch: (action) => ({
					ok: true,
					value: { ...waiting, verb: (action as { verb: string }).verb },
				}),
			},
		});
		for (const [words, flags] of [
			[["abort", "prm-1"], {}],
			[["reject", "prm-1"], {}],
			[["rollback"], { camp: "prod" }],
			[["verify", "rerun", "ver-1"], {}],
		] as const) {
			const out = await runCdDeploySubcommand(host(agent), words, {
				...flags,
				reason: "bad release",
			});
			expect(out).toMatchObject({ ok: true, code: "HOBO_CD_ACTION_PROPOSED" });
			expect(out.message).toContain(`hobo cd approve ${id}`);
		}
		const person = fakeCd({
			deliveryActions: {
				dispatch: () => ({
					ok: true,
					value: { ...applied("abort", "prm-1"), proposal: {} },
				}),
			},
		});
		const approved = await runCdDeploySubcommand(
			host(person),
			["approve", id],
			{},
		);
		expect(approved).toMatchObject({ code: "HOBO_CD_PROPOSAL_APPROVED" });
		expect(approved.message).toContain("abort prm-1");
		expect(
			await runCdDeploySubcommand(host(person), ["reject", id], {
				reason: "no",
			}),
		).toMatchObject({ code: "HOBO_CD_PROPOSAL_REJECTED" });
	});
	it.each([
		[["approve", "prm-1"], false],
		[["reject", "prm-1", "--reason", "smoke test failed"], false],
		[["reject", "--reason", "smoke test failed", "prm-1"], false],
		[["approve", "prm-1", "--format", "json"], false],
		[["approve"], true],
		[["reject", "--help"], true],
		[["approve", "--app", "web", "--plan-digest", "sha256:0"], true],
		[["reject", "--subject-id", "sha256:0", "--reason", "slow"], true],
		[["execute", "prm-1"], true],
		[["promote", "brave-otter"], false],
	])("routes %j to the reviewed-plan commands: %s", (words, reviewed) => {
		expect(isCdReleaseCommand(words)).toBe(reviewed);
	});
	it("promote calls PromotionService with a deterministic idempotency key (I12)", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				build: { getByAlias: () => BUILD },
				promotions: { promote: () => ({ ok: true, value: promotion() }) },
			},
			calls,
		);
		const flags = {
			camp: "yard/b,yard/a",
			strategy: "canary",
			pipeline: "web",
			node: "prod",
		};
		const one = await runCdDeploySubcommand(
			host(cd),
			["promote", "brave-otter"],
			flags,
		);
		await runCdDeploySubcommand(host(cd), ["promote", "brave-otter"], {
			...flags,
			camp: "yard/a,yard/b",
		});
		expect(one.ok).toBe(true);
		expect(one.code).toBe("HOBO_CD_PROMOTION_REQUESTED");
		const requests = calls
			.filter((c) => c.method === "promote")
			.map((c) => c.args[0] as Record<string, unknown>);
		expect(requests).toHaveLength(2);
		expect(requests[0]?.idempotencyKey).toBe(requests[1]?.idempotencyKey);
		expect(requests[0]).toMatchObject({
			buildId: BUILD.buildId,
			targets: ["yard/b", "yard/a"],
			pipeline: "web",
			node: "prod",
			strategy: RolloutStrategy.CANARY,
		});
		expect(requests[0]).not.toHaveProperty("proposal");
	});

	it.each([
		PromotionState.REJECTED,
		PromotionState.ROLLED_BACK,
		PromotionState.SUPERSEDED,
		PromotionState.PROMOTED,
	])(
		"promote names a new key when the promotion already ended in state %s",
		async (state) => {
			const ended = promotion({ state });
			const calls: Call[] = [];
			const cd = fakeCd(
				{
					build: { getByAlias: () => BUILD },
					promotions: {
						get: () => ended,
						promote: () => ({ ok: true, value: ended }),
					},
				},
				calls,
			);
			const out = await runCdDeploySubcommand(
				host(cd),
				["promote", "brave-otter"],
				{ camp: "yard/prod" },
			);
			expect(out).toMatchObject({
				ok: true,
				code: "HOBO_CD_PROMOTION_ALREADY_ENDED",
				message: expect.stringContaining("pass a new --idempotency-key"),
			});
			const request = calls.find((c) => c.method === "promote")?.args[0] as {
				idempotencyKey: string;
			};
			expect(
				calls.find((c) => c.module === "promotions" && c.method === "get")
					?.args,
			).toEqual([promotionIdFor(ctx.tenant, request.idempotencyKey)]);
		},
	);

	it.each([
		{ state: PromotionState.REJECTED, named: true },
		{ state: PromotionState.PROMOTED, named: false },
		{ state: PromotionState.ROLLING_OUT, named: false },
	])(
		"promote names a new key only when its own request stopped short: %o",
		async ({ state, named }) => {
			const cd = fakeCd({
				build: { getByAlias: () => BUILD },
				promotions: {
					promote: () => ({ ok: true, value: promotion({ state }) }),
				},
			});
			const out = await runCdDeploySubcommand(
				host(cd),
				["promote", "brave-otter"],
				{ camp: "yard/prod" },
			);
			expect(out.code).toBe("HOBO_CD_PROMOTION_REQUESTED");
			expect(out.message.includes("--idempotency-key")).toBe(named);
		},
	);

	it("promote --propose records a proposal", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				build: { getByAlias: () => BUILD },
				promotions: {
					promote: () => ({ ok: true, value: promotion({ proposal: true }) }),
				},
			},
			calls,
		);
		const out = await runCdDeploySubcommand(
			host(cd),
			["promote", "brave-otter"],
			{ camp: "c", propose: true },
		);
		expect(out.code).toBe("HOBO_CD_PROMOTION_PROPOSED");
		expect(
			(
				calls.find((c) => c.method === "promote")?.args[0] as
					| {
							proposal?: boolean;
					  }
					| undefined
			)?.proposal,
		).toBe(true);
	});

	it("verify rerun starts one new verification per request", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				deliveryActions: {
					dispatch: () => ({
						ok: true,
						value: applied("retry-verification", "ver-2"),
					}),
				},
			},
			calls,
		);
		const rerun = (flags: Readonly<Record<string, string>>) =>
			runCdDeploySubcommand(host(cd), ["verify", "rerun", "ver-1"], flags);
		const reason = `source restored\n${"x".repeat(900)}`;
		expect(await rerun({ reason })).toMatchObject({
			ok: true,
			code: "HOBO_CD_VERIFICATION_RERUN",
			data: { verificationId: "ver-2", rerunOf: "ver-1" },
		});
		await rerun({ reason });
		await rerun({ reason: "another reason" });
		await rerun({ reason, "idempotency-key": "again" });
		const inputs = calls
			.filter((call) => call.method === "dispatch")
			.map(
				(call) =>
					call.args[0] as {
						id: string;
						reason: string;
						idempotencyKey: string;
					},
			);
		expect(inputs[0]).toMatchObject({ id: "ver-1", reason });
		expect(inputs[0]?.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
		expect(inputs[1]).toEqual(inputs[0]);
		expect(inputs[2]?.idempotencyKey).not.toBe(inputs[0]?.idempotencyKey);
		expect(inputs[3]?.idempotencyKey).toBe("again");
		expect(calls[0]?.args[1]).toBe(ctx);
	});

	it.each([
		[VerificationVerdict.UNSPECIFIED, "HOBO_CD_VERIFICATION_RERUN"],
		[VerificationVerdict.INCONCLUSIVE, "HOBO_CD_VERIFICATION_ALREADY_RERUN"],
	])("verify rerun with verdict %s reports %s", async (verdict, code) => {
		const cd = fakeCd({
			deliveryActions: {
				dispatch: () => ({
					ok: true,
					value: applied("retry-verification", "ver-2"),
				}),
			},
			verification: { get: () => ({ verificationId: "ver-2", verdict }) },
		});
		expect(
			await runCdDeploySubcommand(host(cd), ["verify", "rerun", "ver-1"], {
				reason: "source restored",
			}),
		).toMatchObject({ ok: true, code, data: { verificationId: "ver-2" } });
	});

	it("verify stop reports the stopped result or the refusal", async () => {
		const calls: Call[] = [];
		const stopped = { verificationId: "ver-1", verdict: "INCONCLUSIVE" };
		const cd = fakeCd(
			{ verificationCommands: { stop: () => ({ ok: true, value: stopped }) } },
			calls,
		);
		expect(
			await runCdDeploySubcommand(host(cd), ["verify", "stop", "ver-1"], {
				reason: "wrong thresholds",
			}),
		).toMatchObject({
			ok: true,
			code: "HOBO_CD_VERIFICATION_STOPPED",
			data: { verification: stopped },
		});
		expect(calls[0]).toMatchObject({
			module: "verificationCommands",
			method: "stop",
			args: [{ verificationId: "ver-1", reason: "wrong thresholds" }, ctx],
		});
		const finished = fakeCd({
			verificationCommands: {
				stop: () => refusal("verification-already-finished", "Read it."),
			},
		});
		expect(
			await runCdDeploySubcommand(host(finished), ["verify", "stop", "ver-1"], {
				reason: "late",
			}),
		).toMatchObject({ ok: false, code: "verification-already-finished" });
	});

	it.each(["rerun", "stop"])(
		"verify %s asks for a reason before it calls CD",
		async (command) => {
			const calls: Call[] = [];
			const out = await runCdDeploySubcommand(
				host(fakeCd({}, calls)),
				["verify", command, "ver-1"],
				{},
			);
			expect(out).toMatchObject({ status: "usage", code: "HOBO_CD_USAGE" });
			expect(out.message).toMatch(/missing --reason/);
			expect(calls).toEqual([]);
		},
	);

	it("every refusal carries the module's code and a next step", async () => {
		const cd = fakeCd({
			build: { getByAlias: () => BUILD },
			promotions: {
				promote: () =>
					refusal("lineage-unsatisfied", "Qualify the build in staging first."),
			},
		});
		const out = await runCdDeploySubcommand(
			host(cd),
			["promote", "brave-otter"],
			{ camp: "prod" },
		);
		expect(out.ok).toBe(false);
		expect(out.status).toBe("refused");
		expect(out.code).toBe("lineage-unsatisfied");
		expect(out.remediation).toEqual(["Qualify the build in staging first."]);
		expect((out.data?.reasons as unknown[] | undefined)?.length).toBe(1);
	});

	it("usage errors name the missing flag and the usage line as the next step", async () => {
		const out = await runCdDeploySubcommand(
			host(fakeCd()),
			["promote", "x"],
			{},
		);
		expect(out).toMatchObject({
			ok: false,
			status: "usage",
			code: "HOBO_CD_USAGE",
		});
		expect(out.message).toMatch(/missing --camp/);
		expect(out.remediation?.[0]).toMatch(/^hobo cd promote/);
		const unknown = await runCdDeploySubcommand(
			host(fakeCd()),
			["build", "explode"],
			{},
		);
		expect(unknown.status).toBe("usage");
		expect(
			unknown.remediation?.every((u) => u.startsWith("hobo cd build")),
		).toBe(true);
	});

	it("not-found refusals name a next step", async () => {
		const out = await runCdDeploySubcommand(
			host(
				fakeCd({
					build: { get: () => undefined, getByAlias: () => undefined },
				}),
			),
			["build", "show", "ghost"],
			{},
		);
		expect(out).toMatchObject({
			ok: false,
			code: "cd-not-found",
			remediation: ["hobo cd build list"],
		});
	});

	it("--format json|text changes only the message, never the data", async () => {
		const cd = fakeCd({ build: { list: () => [BUILD] } });
		const json = await runCdDeploySubcommand(host(cd), ["build", "list"], {
			format: "json",
		});
		const text = await runCdDeploySubcommand(host(cd), ["build", "list"], {
			format: "text",
		});
		expect(json.data).toEqual(text.data);
		expect(json.message).toBe("1 build");
		expect(text.message).toContain("brave-otter");
		const bad = await runCdDeploySubcommand(host(cd), ["build", "list"], {
			format: "yaml",
		});
		expect(bad.status).toBe("usage");
	});

	it("records leave as canonical protobuf JSON (enum names, 64-bit as strings)", async () => {
		const cd = fakeCd({ build: { list: () => [BUILD] } });
		const out = await runCdDeploySubcommand(host(cd), ["build", "list"], {
			format: "json",
		});
		const build = (
			out.data?.builds as Record<string, unknown>[] | undefined
		)?.[0];
		expect(build?.alias).toBe("brave-otter");
		expect(build?.buildId).toBe(BUILD.buildId);
		expect(out.data?.simulated).toBe(false);
	});

	it("agent and human sessions get identical structures", async () => {
		const stubs = {
			promotions: { list: () => [promotion()] },
			inventory: { list: () => [] },
		};
		const human = await runCdDeploySubcommand(host(fakeCd(stubs)), ["status"], {
			camp: "yard/prod",
		});
		const agent = await runCdDeploySubcommand(
			host(fakeCd(stubs), {
				ctx: { ...ctx, principal: { kind: "agent", id: "agent:sre" } },
			}),
			["status"],
			{ camp: "yard/prod" },
		);
		expect(Object.keys(agent)).toEqual(Object.keys(human));
		expect(agent.data).toEqual(human.data);
	});

	it("status shows what each environment runs and what is moving through the pipeline", async () => {
		const next = `sha256:${"a".repeat(64)}`;
		const later = `sha256:${"b".repeat(64)}`;
		const aliases = new Map<unknown, string>([
			[BUILD.buildId, "brave-otter"],
			[next, "calm-fox"],
			[later, "new-owl"],
		]);
		const cd = fakeCd({
			inventory: {
				list: () =>
					["yard/staging", "yard/prod", "yard/other"].map((campId) => ({
						topology: { campId },
					})),
			},
			desired: {
				current: (campId) =>
					campId === "yard/other"
						? undefined
						: {
								setId: `set-${campId}`,
								buildId: campId === "yard/prod" ? BUILD.buildId : next,
							},
			},
			build: { get: (id) => ({ alias: aliases.get(id) }) },
			pipelines: {
				get: (name) => (name === "web" ? {} : undefined),
				list: () => [
					create(PipelineRecordSchema, {
						name: "web",
						bindle: "acme/web",
						nodes: [
							{ name: "staging", campIds: ["yard/staging"] },
							{
								name: "prod",
								campIds: ["yard/prod"],
								fromNodes: ["staging"],
							},
						],
					}),
				],
				available: (input) =>
					isDeepStrictEqual(input, { pipeline: "web", node: "prod" })
						? [{ buildId: next }, { buildId: later }]
						: [],
				candidates: (input) =>
					isDeepStrictEqual(input, { pipeline: "web", node: "prod" })
						? [
								{
									buildId: later,
									alias: "new-owl",
									lineage: "soaking",
									availableAtMs: 0,
									remainingSoakMs: 90 * 60_000,
									exemptions: [
										{
											buildId: later,
											campId: "yard/prod",
											approvedBy: "user:lead",
											approvedAt: "2026-11-12T00:00:00.000Z",
											expiresAt: "2026-11-13T00:00:00.000Z",
											reason: "security fix",
										},
									],
								},
							]
						: [],
			},
			verification: {
				list: (input) =>
					(input as { campId: string }).campId === "yard/prod"
						? [
								{
									result: {
										verificationId: `ver-${(input as { buildId: string }).buildId.slice(-1)}`,
										campId: "yard/prod",
										buildId: next,
										verdict: VerificationVerdict.FAIL,
										startedAt: "",
										finishedAt: "",
										reasons: [{ code: "slo", message: "error rate doubled" }],
									},
								},
							]
						: [],
			},
			deliveryActions: {
				proposals: () =>
					["acme/web", "acme/other"].map((app, index) => ({
						state: "awaiting-approval",
						proposal: {
							proposalId: `proposal_${index + 1}`,
							app,
							action: { verb: "abort", id: "prm-2", reason: "bad release" },
							proposedBy: "agent:sre",
						},
					})),
			},
			promotions: {
				list: (query) =>
					[
						promotion({
							promotionId: "prm-2",
							buildId: next,
							pipeline: "web",
							node: "prod",
							state: PromotionState.AWAITING_APPROVAL,
						}),
						promotion({
							promotionId: "prm-1",
							pipeline: "web",
							node: "prod",
							state: PromotionState.PROMOTED,
						}),
					].filter(
						({ targetCampIds }) =>
							query === undefined ||
							targetCampIds.some((campId) =>
								JSON.stringify(query).includes(campId),
							),
					),
			},
		});
		const all = await runCdDeploySubcommand(host(cd), ["status"], {});
		expect(all.message).toBe(
			[
				"3 environment(s), 1 pipeline(s), 1 promotion(s) in flight",
				"Environments",
				"  yard/staging: calm-fox",
				"  yard/prod: brave-otter; prm-2 awaiting approval",
				"  yard/other: nothing",
				"Pipeline web",
				"  staging: calm-fox",
				"  prod: brave-otter",
				"    calm-fox -> yard/prod: awaiting approval (prm-2)",
				"    ready to promote: new-owl",
				"    new-owl is soaking: 1h 30m left",
				"    new-owl may skip earlier stages in yard/prod until 2026-11-13T00:00:00.000Z: security fix (user:lead)",
				`    verification in yard/prod: fail, error rate doubled (ver-${BUILD.buildId.slice(-1)})`,
				"Proposed actions",
				"  abort prm-2: bad release (proposal_1 by agent:sre)",
				"  abort prm-2: bad release (proposal_2 by agent:sre)",
			].join("\n"),
		);
		const one = await runCdDeploySubcommand(host(cd), ["status"], {
			camp: "yard/prod",
			format: "json",
		});
		expect(one.data).toMatchObject({
			camps: [
				{
					campId: "yard/prod",
					build: { alias: "brave-otter" },
					promotions: [{ promotionId: "prm-2" }, { promotionId: "prm-1" }],
				},
			],
			pipelines: [{ name: "web" }],
			proposals: [{ proposalId: "proposal_1" }],
		});
		const elsewhere = await runCdDeploySubcommand(host(cd), ["status"], {
			camp: "yard/other",
		});
		expect(elsewhere.data?.pipelines).toEqual([]);
		const unknown = await runCdDeploySubcommand(host(cd), ["status"], {
			pipeline: "nope",
		});
		expect(unknown).toMatchObject({
			ok: false,
			code: "cd-not-found",
			remediation: ["hobo cd pipeline list"],
		});
	});

	it("build bypass clamps the hotfix TTL to CD_DEFAULTS.hotfixApprovalMaxMs", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				build: {
					getByAlias: () => BUILD,
					bypass: () => ({ ok: true, value: { expiresAt: "later" } }),
				},
			},
			calls,
		);
		await runCdDeploySubcommand(host(cd), ["build", "bypass", "brave-otter"], {
			camp: "prod",
			reason: "hotfix",
			"ttl-ms": String(10 * CD_DEFAULTS.hotfixApprovalMaxMs),
		});
		const input = calls.find((c) => c.method === "bypass")?.args[0] as {
			expiresAtMs: number;
		};
		expect(input.expiresAtMs).toBe(ctx.now() + CD_DEFAULTS.hotfixApprovalMaxMs);
	});

	it("rollback passes the target Set and a deterministic key (D12, I7)", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				deliveryActions: {
					dispatch: () => ({ ok: true, value: applied("rollback", "rb-1") }),
				},
			},
			calls,
		);
		const out = await runCdDeploySubcommand(host(cd), ["rollback"], {
			camp: "prod",
			reason: "slo",
			to: "set-9",
		});
		expect(out.code).toBe("HOBO_CD_ROLLBACK_REQUESTED");
		expect(calls.find((c) => c.method === "dispatch")?.args[0]).toMatchObject({
			verb: "rollback",
			campId: "prod",
			toSetId: "set-9",
			reason: "slo",
		});
	});

	it("reconcile without a composed conductor refuses with compose-realizer-missing", async () => {
		const out = await runCdDeploySubcommand(host(fakeCd()), ["reconcile"], {
			camp: "prod",
		});
		expect(out).toMatchObject({ ok: false, code: "compose-realizer-missing" });
		expect(out.remediation?.[0]).toMatch(/--simulate/);
	});

	it("reconcile runs one bounded conductor pass", async () => {
		const passes: string[] = [];
		const out = await runCdDeploySubcommand(
			host(fakeCd(), {
				conductor: () => ({
					reconcilerId: "r" as never,
					mode: ReconcilerMode.CONDUCTOR,
					run: async () => {},
					reconcileOnce: async (campId) => {
						passes.push(campId);
						return { campId } as never;
					},
				}),
			}),
			["reconcile"],
			{ camp: "prod" },
		);
		expect(out.code).toBe("HOBO_CD_RECONCILED");
		expect(passes).toEqual(["prod"]);
	});

	it("camp taint parses the effect; an unknown effect is a usage error", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{ inventory: { taint: () => ({ ok: true, value: {} }) } },
			calls,
		);
		await runCdDeploySubcommand(host(cd), ["camp", "taint", "prod"], {
			key: "region-down",
			effect: "no-run",
			reason: "outage",
		});
		const taint = (
			calls[0]?.args[0] as
				| { taint: { effect: TaintEffect; source: number } }
				| undefined
		)?.taint;
		expect(taint?.effect).toBe(TaintEffect.NO_RUN);
		const bad = await runCdDeploySubcommand(
			host(cd),
			["camp", "taint", "prod"],
			{ key: "k", effect: "evict", reason: "r" },
		);
		expect(bad.status).toBe("usage");
		expect(bad.message).toMatch(/NO_PLACE\|NO_RUN/);
	});

	it("passes a CI job's publisher token to the service and never prints it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cd-publisher-token-"));
		await writeFile(join(dir, "id-token"), "header.claims.signature\n");
		await writeFile(
			join(dir, "build.json"),
			JSON.stringify({
				schemaVersion: "hobo.cd.build-manifest/v1",
				bindle: "acme/shop",
			}),
		);
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				ingest: {
					manifest: () => ({ ok: true, value: BUILD }),
					poll: () => ({ ok: true, value: [] }),
				},
			},
			calls,
		);
		const deploy = createCdDeliveryCommand({
			env: {},
			openCd: async () => ({
				ok: true,
				value: { host: host(cd, { cwd: dir }), close: async () => {} },
			}),
		});
		const outputs = [
			await deploy.run(
				runInput(["build", "record"], {
					file: "build.json",
					"publisher-token-file": "id-token",
				}),
			),
			await deploy.run(
				runInput(["source", "poll", "billing"], {
					"publisher-token-file": "id-token",
				}),
			),
		];
		expect(outputs.map((output) => output.ok)).toEqual([true, true]);
		expect(JSON.stringify(outputs)).not.toContain("header.claims.signature");
		expect(
			calls.map(({ module, method, args: [input] }) => ({
				module,
				method,
				input,
			})),
		).toEqual([
			{
				module: "ingest",
				method: "manifest",
				input: expect.objectContaining({
					publisherToken: "header.claims.signature",
				}),
			},
			{
				module: "ingest",
				method: "poll",
				input: {
					source: "billing",
					publisherToken: "header.claims.signature",
				},
			},
		]);
	});

	it("refuses an unreadable publisher token instead of polling without it", async () => {
		const calls: Call[] = [];
		const deploy = createCdDeliveryCommand({
			env: {},
			openCd: async () => ({
				ok: true,
				value: { host: host(fakeCd({}, calls)), close: async () => {} },
			}),
		});
		const dir = await mkdtemp(join(tmpdir(), "cd-publisher-token-"));
		expect(
			await deploy.run(
				runInput(["source", "poll", "billing"], {
					"publisher-token-file": join(dir, "missing"),
				}),
			),
		).toMatchObject({ ok: false, code: "publisher-token-unreadable" });
		expect(calls).toEqual([]);
	});

	it("agent enroll refuses a private JWK (the key never leaves the agent)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cd-jwk-"));
		await writeFile(
			join(dir, "k.json"),
			JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "abc", d: "secret" }),
		);
		const out = await runCdDeploySubcommand(
			host(fakeCd(), { cwd: dir }),
			["agent", "enroll"],
			{ token: "t", "jwk-file": "k.json" },
		);
		expect(out).toMatchObject({ ok: false, code: "agent-jwk-invalid" });
	});

	it("agent token clamps the bootstrap TTL to the 24 h maximum", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				enrollment: {
					issueToken: () => ({
						ok: true,
						value: { token: "tok", expiresAtMs: 1 },
					}),
				},
			},
			calls,
		);
		await runCdDeploySubcommand(host(cd), ["agent", "token"], {
			"camp-set": "edge",
			camp: "a,b",
			"ttl-ms": "999999999999",
		});
		expect(calls[0]?.args[0]).toMatchObject({
			campSet: "edge",
			campIds: ["a", "b"],
			mode: ReconcilerMode.AGENT,
			ttlMs: CD_DEFAULTS.bootstrapTokenMaxTtlMs,
		});
	});

	it("pipeline apply --file hobo.delivery.ts applies every record kind in dependency order", async () => {
		const calls: Call[] = [];
		const ok = (v: unknown) => ({ ok: true, value: v });
		const cd = fakeCd(
			{
				publishers: { trust: ok },
				sources: { define: ok },
				windows: { define: ok },
				inventory: { defineSet: ok },
				placement: { define: ok },
				pipelines: { apply: ok },
			},
			calls,
		);
		const out = await runCdDeploySubcommand(
			host(cd, {
				importModule: async () => ({
					pipelines: [{ name: "web", bindle: "web" }],
					sources: [{ name: "web-ci", bindle: "web" }],
					windows: [{ name: "freeze", kind: "WINDOW_KIND_FREEZE" }],
					campSets: [{ name: "prod" }],
					placements: [{ name: "edge" }],
					publishers: [
						{
							name: "gh",
							issuer: "https://token.actions.githubusercontent.com",
						},
					],
				}),
			}),
			["pipeline", "apply"],
			{ file: "hobo.delivery.ts" },
		);
		expect(out.ok).toBe(true);
		expect(calls.map((c) => `${c.module}.${c.method}`)).toEqual([
			"publishers.trust",
			"sources.define",
			"windows.define",
			"inventory.defineSet",
			"placement.define",
			"pipelines.apply",
		]);
	});

	it("pipeline apply stops at the first refusal (no partially applied delivery module)", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				sources: { define: () => refusal("source-invalid", "fix the locator") },
				pipelines: { apply: () => ({ ok: true, value: {} }) },
			},
			calls,
		);
		const out = await runCdDeploySubcommand(
			host(cd, {
				importModule: async () => ({
					sources: [{ name: "s" }],
					pipelines: [{ name: "p" }],
				}),
			}),
			["pipeline", "apply"],
			{ file: "hobo.delivery.ts" },
		);
		expect(out.code).toBe("source-invalid");
		expect(calls.some((c) => c.method === "apply")).toBe(false);
	});

	it("a delivery module with an unknown export is refused before anything applies", async () => {
		const calls: Call[] = [];
		const out = await runCdDeploySubcommand(
			host(fakeCd({}, calls), {
				importModule: async () => ({ pipelines: [], shellHook: "rm -rf /" }),
			}),
			["pipeline", "apply"],
			{ file: "hobo.delivery.ts" },
		);
		expect(out.code).toBe("delivery-module-invalid");
		expect(calls).toEqual([]);
	});
});

describe("createCdDeliveryCommand", () => {
	it("shows help with every subcommand when run without one", async () => {
		const out = await createCdDeliveryCommand({ env: {} }).run(runInput([]));
		expect(out.code).toBe("HOBO_CD_HELP");
		expect(out.remediation?.length).toBeGreaterThanOrEqual(REQUIRED.length);
	});

	it("reaches fixtures only with --simulate (C2)", async () => {
		const seen: boolean[] = [];
		const openCd = async (input: { simulate: boolean }) => {
			seen.push(input.simulate);
			return {
				ok: true as const,
				value: {
					host: host(fakeCd(), { simulated: input.simulate }),
					close: async () => {},
				},
			};
		};
		const cmd = createCdDeliveryCommand({
			env: {},
			hoboHome: "/tmp/h",
			openCd,
		});
		const real = await cmd.run(runInput(["status"]));
		const sim = await cmd.run(runInput(["status"], { simulate: true }));
		expect(seen).toEqual([false, true]);
		expect(real.data?.simulated).toBe(false);
		expect(sim.data?.simulated).toBe(true);
		expect(sim.message).toMatch(/simulated/);
	});

	it("an unopenable CD runtime is a typed refusal with a next step", async () => {
		const cmd = createCdDeliveryCommand({
			env: {},
			hoboHome: "/tmp/h",
			openCd: async () =>
				refusal("compose-store-multinode", "Set HOBO_CD_POSTGRES_URL."),
		});
		const out = await cmd.run(runInput(["status"]));
		expect(out).toMatchObject({
			ok: false,
			code: "compose-store-multinode",
			remediation: ["Set HOBO_CD_POSTGRES_URL."],
		});
	});

	it("keeps hosting-* supervision", async () => {
		const out = await createCdDeliveryCommand({ env: {} }).run(
			runInput(["hosting-status", "dep-1"]),
		);
		expect(out.code).toBe("HOBO_HOSTING_NOT_CONFIGURED");
	});

	it("routes each hosting-* subcommand to its own operation, and refuses the rest", async () => {
		const asked: string[] = [];
		const operation = (name: string) => async (deploymentId: string) => {
			asked.push(`${name} ${deploymentId}`);
			return deploymentId === "dep-1" ? { phase: 1, version: 3 } : undefined;
		};
		const command = createCdDeliveryCommand({
			env: {},
			hosting: {
				status: operation("status"),
				resumeDeployment: operation("resumeDeployment"),
				cancel: operation("cancel"),
				resumeMutation: operation("resumeMutation"),
			} as never,
		});
		for (const [subcommand, name] of [
			["hosting-status", "status"],
			["hosting-resume", "resumeDeployment"],
			["hosting-cancel", "cancel"],
			["hosting-resume-mutation", "resumeMutation"],
		] as const) {
			asked.length = 0;
			const out = await command.run(runInput([subcommand, "dep-1"]));
			expect(out).toMatchObject({
				ok: true,
				code: "HOBO_HOSTING_STATUS",
				data: { deploymentId: "dep-1", version: 3 },
			});
			expect(asked).toEqual([`${name} dep-1`]);
		}
		asked.length = 0;
		for (const args of [
			["hosting-destroy", "dep-1"],
			["hosting-status", "dep-2"],
		])
			expect((await command.run(runInput(args))).code).toBe(
				"HOBO_HOSTING_UNKNOWN",
			);
		expect(asked).toEqual(["status dep-2"]);
	});
});

describe("hobo incident (migrated to the CD rollback)", () => {
	const opener = (cd: ReturnType<typeof fakeCd>) => async () => ({
		ok: true as const,
		value: { host: host(cd), close: async () => {} },
	});

	it("status reports failed, rolled-back and rejected promotions from the journal", async () => {
		const cd = fakeCd({
			promotions: {
				list: () => [
					promotion({ promotionId: "a", state: PromotionState.FAILED }),
					promotion({ promotionId: "b", state: PromotionState.PROMOTED }),
					promotion({ promotionId: "c", state: PromotionState.ROLLED_BACK }),
				],
			},
		});
		const out = await createIncidentCommand({
			env: {},
			hoboHome: "/h",
			openCd: opener(cd),
		}).run(runInput(["status"]));
		expect(out.data?.active).toBe(true);
		expect(
			(out.data?.promotions as { promotionId: string }[] | undefined)?.map(
				(p) => p.promotionId,
			),
		).toEqual(["a", "c"]);
	});

	it("open rolls the Camp back through PromotionService (D12)", async () => {
		const calls: Call[] = [];
		const cd = fakeCd(
			{
				deliveryActions: {
					dispatch: () => ({ ok: true, value: applied("rollback", "rb") }),
				},
			},
			calls,
		);
		const out = await createIncidentCommand({
			env: {},
			hoboHome: "/h",
			openCd: opener(cd),
		}).run(
			runInput(["open"], { camp: "prod", signal: "slo-burn" }, "incident"),
		);
		expect(out.code).toBe("HOBO_INCIDENT_OPEN");
		expect(calls.find((c) => c.method === "dispatch")?.args[0]).toMatchObject({
			verb: "rollback",
			campId: "prod",
			reason: "incident: slo-burn",
		});
	});

	it("an agent's rollback is a proposal (ADR-0094)", async () => {
		const cd = fakeCd({
			deliveryActions: {
				dispatch: () => ({
					ok: true,
					value: { status: "proposed", verb: "rollback", id: "proposal_1" },
				}),
			},
		});
		const out = await createIncidentCommand({
			env: {},
			hoboHome: "/h",
			openCd: opener(cd),
		}).run(runInput(["open"], { camp: "prod" }, "incident"));
		expect(out.code).toBe("HOBO_INCIDENT_PROPOSED");
		expect(out.message).toContain("hobo cd approve proposal_1");
	});

	it("open without --camp is a usage error", async () => {
		const out = await createIncidentCommand({
			env: {},
			hoboHome: "/h",
			openCd: opener(fakeCd()),
		}).run(runInput(["open"]));
		expect(out.status).toBe("usage");
	});
});

describe("operator surface invariants", () => {
	it("MCP tool surface stays at parity with the canonical verbs (no new verb)", () => {
		expect(assertToolSurfaceParity().ok).toBe(true);
	});

	it("no fixture is reachable outside --simulate (source scan)", () => {
		const dir = join(import.meta.dirname, "../src");
		const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
		for (const file of files) {
			const source = readFileSync(join(dir, file), "utf8");
			expect(source, file).not.toMatch(
				/createContractAssertedCdFixtures|createContinuousDeliveryPlane/,
			);
			// Every use of the simulated realizer sits behind config.simulate.
			const uses = source.match(/createSimulatedRealizer\(\)/g)?.length ?? 0;
			const guarded =
				source.match(
					/config\.simulate\s*\?\s*(\{\s*conductor:\s*\(\)\s*=>\s*)?createSimulatedRealizer\(\)/g,
				)?.length ?? 0;
			expect(uses, file).toBe(guarded);
			if (uses > 0) {
				expect(file).toBe("cd-runtime.ts");
				expect(source).toMatch(
					/config\.simulate\s*\?\s*\{\s*conductor:\s*\(\)\s*=>\s*createSimulatedRealizer\(\)\s*\}/,
				);
			}
		}
	});
});
