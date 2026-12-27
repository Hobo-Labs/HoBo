import { compareInstants, parseInstant } from "@hobo/core/order";
/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-shape-in-symbol-names, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: CLI flags and caught errors are untrusted input parsed here (text/list/num/oneOf); result data is an envelope payload serialized by cd-render, never read back. */
/**
 * Every subcommand is a thin, typed call into the composed
 * `ContinuousDelivery` facade (`@hobo/cd/compose`): this file parses flags,
 * calls one module method, and renders the result. It makes no delivery
 * decision and holds no fixture: the facade it receives is the real one, or
 * the labelled `--simulate` one the caller composed.
 */

import { create } from "@bufbuild/protobuf";
import {
	type BuildId,
	BuildOrigin,
	type BuildRecord,
	BuildSubject,
	type CampId,
	CampManagement,
	type CampReconciler,
	CD_DEFAULTS,
	type CdAction,
	type CdContext,
	type ContinuousDelivery,
	type FailoverId,
	type FanoutId,
	type Outcome,
	PromotionState,
	ReasonRecordSchema,
	type ReconcilerId,
	ReconcilerMode,
	RolloutStrategy,
	type SetRecord,
	SignalSource,
	TaintEffect,
	TaintRecordSchema,
	type VerificationId,
	VerificationVerdict,
	WindowOverrideRecordSchema,
} from "@hobo/cd-core";

import {
	generateReconcilerKeys,
	reconcilerEnrollment,
} from "@hobo/cd-core/agent";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import {
	previewPromotionIdFor,
	promotionIdFor,
	rollbackIdFor,
} from "@hobo/cd-core/promotion";
import { observedDrift } from "@hobo/cd-core/reconcile";
import type {
	DeliveryAction,
	DeliveryActionResult,
} from "@hobo/cd-core/service";
import {
	type DeclaredOnly,
	readSecretSource,
	type SecretSource,
	type SubcommandName,
	UsageError,
	type VerbFlags,
	type VerbOptions,
	type VerbSubcommandOptions,
} from "@hobo/cli-shell";
import type { CommandResult } from "@hobo/commands";
import { parseFleetId } from "@hobo/fleet-core";
import { parseTenantId } from "@hobo-labs/core";
import { deliveryKey } from "./cd-delivery-key.js";
import {
	type DeliveryModule,
	deliveryRecordCount,
	loadDeliveryFile,
	loadRecordsOf,
	type ModuleImporter,
} from "./cd-delivery-module.js";
import {
	FANOUT_COST_REMEDIATION,
	UNRESTRICTED_SUBJECT,
	unpricedFanouts,
} from "./cd-fanout.js";
import type { CdGovernance } from "./cd-governance.js";
import { readPipelineGraph } from "./cd-pipeline-graph.js";
import {
	isMoving,
	pipelineStatusLines,
	readPipelineStatus,
} from "./cd-pipeline-status.js";
import {
	type CdFormat,
	cdOk,
	cdRefused,
	cdUsage,
	parseCdFormat,
} from "./cd-render.js";
import type { runYardEnrollment } from "./cd-yard-enrollment.js";
import { trailLabel } from "./cd-yard-trail.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonValue,
} from "./json.js";

const CD_AGENT_VERSION = "1.0.0";

/** What the subcommands run against. */
export interface CdDeployHost {
	readonly cd: ContinuousDelivery &
		Pick<
			ComposedContinuousDelivery,
			"verificationCommands" | "deliveryActions"
		>;
	readonly enrollYard?: (
		request: string,
		review?: string,
	) => ReturnType<typeof runYardEnrollment>;
	readonly inspectYard?: (
		camp: CampId,
		releaseId: string,
		memberKey: string,
	) => Promise<JsonObject>;
	readonly readYardTrail?: (
		set: SetRecord,
		resource?: string,
	) => Promise<readonly JsonObject[]>;
	readonly governance?: CdGovernance;
	readonly ctx: CdContext;
	readonly cwd: string;
	/** True when composed with --simulate; echoed in every result. */
	readonly simulated: boolean;
	readonly pricesFanouts?: boolean;
	readonly conductor?: (campIds: readonly CampId[]) => CampReconciler;
	readonly runAgent?: (
		input: Readonly<{ flags: AgentRunFlags }>,
	) => Promise<Outcome<Readonly<{ reconcilerId: string; stoppedAt: string }>>>;
	readonly importModule?: ModuleImporter;
}

type CdSubcommand = Exclude<SubcommandName<"cd">, `hosting-${string}`>;

export type AgentRunFlags = VerbSubcommandOptions<"cd", "agent run">;

export type CdDeployFlags = DeclaredOnly &
	VerbOptions<"cd"> &
	Readonly<{ json?: boolean }>;

type RunWith<Flags> = (
	host: CdDeployHost,
	args: readonly string[],
	flags: Flags,
	format: CdFormat,
) => Promise<CommandResult>;

type Run<S extends CdSubcommand> = RunWith<
	DeclaredOnly & VerbSubcommandOptions<"cd", S>
>;

type Sub<S extends CdSubcommand> = Readonly<{
	usage: string;
	summary: string;
	run: Run<S>;
}>;

export function cdDeployFlags(flags: VerbFlags<"cd">): CdDeployFlags {
	const options = flags.subcommandOptions;
	const camp = options?.camp ?? flags.camp;
	return {
		...options,
		json: flags.json,
		...(camp === null ? undefined : { camp }),
	};
}

function text<Flags extends object>(
	flags: Flags,
	name: keyof Flags,
): string | undefined {
	const v = flags[name];
	return isJsonString(v) && v.trim() !== "" ? v.trim() : undefined;
}

function list<Flags extends object>(
	flags: Flags,
	name: keyof Flags,
): readonly string[] {
	return splitList(text(flags, name) ?? "");
}

function splitList(v: string): string[] {
	return v
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "");
}

function num<Flags extends object>(
	flags: Flags,
	name: keyof Flags,
): number | undefined {
	const v = text(flags, name);
	return v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined;
}

// SAFETY: CLI arguments are opaque ids; the owning module parses and refuses unknown ones.
const asCamp = (id: string) => id as CampId;
// SAFETY: see asCamp.
const asBuild = (id: string) => id as BuildId;

class Usage extends Error {
	constructor(
		message: string,
		readonly usage: string,
	) {
		super(message);
	}
}

function need(value: string | undefined, what: string, usage: string): string {
	if (value === undefined) throw new Usage(`missing ${what}`, usage);
	return value;
}

function oneOf<T>(
	value: string | undefined,
	table: Readonly<Record<string, T>>,
	what: string,
	usage: string,
): T {
	const key = need(value, what, usage).toUpperCase().replace(/-/g, "_");
	const hit = table[key];
	if (hit === undefined)
		throw new Usage(
			`${what} must be one of ${Object.keys(table).join("|")}`,
			usage,
		);
	return hit;
}

const STRATEGIES = {
	ALL_AT_ONCE: RolloutStrategy.ALL_AT_ONCE,
	CANARY: RolloutStrategy.CANARY,
	BLUE_GREEN: RolloutStrategy.BLUE_GREEN,
	EXPERIMENT: RolloutStrategy.EXPERIMENT,
} as const;

const EFFECTS = {
	NO_PLACE: TaintEffect.NO_PLACE,
	NO_RUN: TaintEffect.NO_RUN,
} as const;

const MANAGEMENT = {
	MANAGED: CampManagement.MANAGED,
	OBSERVE_ONLY: CampManagement.OBSERVE_ONLY,
} as const;

const MODES = {
	CONDUCTOR: ReconcilerMode.CONDUCTOR,
	AGENT: ReconcilerMode.AGENT,
	PUBLISHER: ReconcilerMode.PUBLISHER,
} as const;

/** Deterministic idempotency key (I12): the same request twice is one request. */
function idempotencyKey(
	flags: Readonly<{ "idempotency-key"?: string }>,
	...parts: readonly (string | undefined)[]
): string {
	return text(flags, "idempotency-key") ?? parts.map((p) => p ?? "").join("|");
}

// ── Result helpers ─────────────────────────────────────────────────────────

type Shaped = Readonly<{
	code: string;
	summary: string;
	data: Readonly<Record<string, unknown>>;
}>;

function outcome<T>(
	host: CdDeployHost,
	sub: string,
	format: CdFormat,
	result: Outcome<T>,
	ok: (value: T) => Shaped,
): CommandResult {
	if (!result.ok)
		return cdRefused({ reasons: result.reasons, subcommand: sub, format });
	const shaped = ok(result.value);
	return cdOk({
		...shaped,
		format,
		data: {
			command: "cd",
			subcommand: sub,
			simulated: host.simulated,
			...shaped.data,
		},
	});
}

function done(
	host: CdDeployHost,
	sub: string,
	format: CdFormat,
	code: string,
	summary: string,
	data: Readonly<Record<string, unknown>>,
): CommandResult {
	return cdOk({
		code,
		summary,
		format,
		data: {
			command: "cd",
			subcommand: sub,
			simulated: host.simulated,
			...data,
		},
	});
}

function notFound(
	sub: string,
	format: CdFormat,
	what: string,
	id: string,
	next: string,
): CommandResult {
	return cdRefused({
		subcommand: sub,
		format,
		reasons: [
			create(ReasonRecordSchema, {
				code: "cd-not-found",
				message: `${what} ${id} not found`,
				remediation: next,
				subject: id,
			}),
		],
	});
}

async function buildOf(
	cd: ContinuousDelivery,
	ref: string,
): Promise<BuildRecord | undefined> {
	return (await cd.build.get(asBuild(ref))) ?? (await cd.build.getByAlias(ref));
}

async function applyModule(
	host: CdDeployHost,
	module: DeliveryModule,
): Promise<Outcome<Readonly<Record<string, number>>>> {
	const { cd, ctx } = host;
	const steps: readonly (() => Promise<Outcome<unknown>>)[] = [
		...module.publishers.map((p) => () => cd.publishers.trust(p, ctx)),
		...module.sources.map((s) => () => cd.sources.define(s, ctx)),
		...module.windows.map((w) => () => cd.windows.define(w, ctx)),
		...module.campSets.map((s) => () => cd.inventory.defineSet(s, ctx)),
		...module.placements.map((p) => () => cd.placement.define(p, ctx)),
		...module.pipelines.map((p) => () => cd.pipelines.apply(p, ctx)),
	];
	for (const step of steps) {
		const result = await step();
		if (!result.ok) return result;
	}
	return {
		ok: true,
		value: {
			publishers: module.publishers.length,
			sources: module.sources.length,
			windows: module.windows.length,
			campSets: module.campSets.length,
			placements: module.placements.length,
			pipelines: module.pipelines.length,
		},
	};
}

async function publisherToken(
	sub: string,
	host: CdDeployHost,
	flags: Readonly<{ "publisher-token-file"?: SecretSource }>,
	format: CdFormat,
): Promise<
	| Readonly<{ ok: true; value: string | undefined }>
	| Readonly<{ ok: false; refusal: CommandResult }>
> {
	const source = flags["publisher-token-file"];
	if (source === undefined) return { ok: true, value: undefined };
	try {
		return {
			ok: true,
			value: await readSecretSource("--publisher-token-file", source, {
				cwd: host.cwd,
				stdin: process.stdin,
			}),
		};
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		return {
			ok: false,
			refusal: moduleRefusal(sub, format, {
				code: "publisher-token-unreadable",
				message: error.message,
				remediation:
					"Pass --publisher-token-file - and pipe the CI job's OIDC ID token to standard input, or name a file that holds it.",
			}),
		};
	}
}

function moduleRefusal(
	sub: string,
	format: CdFormat,
	r: { code: string; message: string; remediation: string },
): CommandResult {
	return cdRefused({
		subcommand: sub,
		format,
		reasons: [
			create(ReasonRecordSchema, {
				code: r.code,
				message: r.message,
				remediation: r.remediation,
			}),
		],
	});
}

function defineFrom<K extends keyof DeliveryModule>(
	kind: K,
	sub: string,
	code: string,
	apply: (
		host: CdDeployHost,
		record: DeliveryModule[K][number],
	) => Promise<Outcome<unknown>>,
): RunWith<Readonly<{ file?: string }>> {
	return async (host, _args, flags, format) => {
		const usage = `hobo cd ${sub} --file <record.json|hobo.delivery.ts>`;
		const file = need(text(flags, "file"), "--file", usage);
		const loaded = await loadRecordsOf(kind, file, {
			cwd: host.cwd,
			...(host.importModule ? { importModule: host.importModule } : undefined),
		});
		if (!loaded.ok) return moduleRefusal(sub, format, loaded);
		const records: readonly DeliveryModule[K][number][] = loaded.value;
		if (records.length === 0)
			throw new Usage(`${file} holds no ${kind}`, usage);
		const applied: unknown[] = [];
		for (const record of records) {
			const result = await apply(host, record);
			if (!result.ok)
				return cdRefused({ reasons: result.reasons, subcommand: sub, format });
			applied.push(result.value);
		}
		return done(
			host,
			sub,
			format,
			code,
			`${sub}: ${applied.length} record(s) applied`,
			{ records: applied },
		);
	};
}

// ── Subcommands ────────────────────────────────────────────────────────────

const promoteOrigin: Run<"promote"> = async (host, args, flags, format) => {
	const usage = CD_DEPLOY_SUBCOMMANDS.promote.usage;
	for (const name of ["camp", "source-camp", "strategy", "propose"] as const)
		if (flags[name] !== undefined)
			throw new Usage(`--${name} is incompatible with promote origin`, usage);
	if (args.length !== 2 || args.some((arg) => !arg.trim()))
		throw new Usage("Expected a source", usage);
	const pipeline = need(text(flags, "pipeline"), "--pipeline", usage);
	const node = need(text(flags, "node"), "--node", usage);
	const source = need(args[1], "<source>", usage);
	if (
		host.pricesFanouts === false &&
		(await unpricedFanouts(host.cd.pipelines)).includes(`${pipeline}/${node}`)
	)
		return cdRefused({
			reasons: [
				create(ReasonRecordSchema, {
					code: "fanout-cost-missing",
					message: `${pipeline}/${node} is a fan-out, and this process has no cost figures for it`,
					remediation: FANOUT_COST_REMEDIATION,
				}),
			],
			subcommand: "promote",
			format,
		});
	const key = text(flags, "idempotency-key");
	const selected = await host.cd.deliveryActions.dispatch(
		{
			verb: "promote-origin",
			pipeline,
			node,
			origin: source,
			...(key ? { idempotencyKey: key } : undefined),
		},
		host.ctx,
	);
	return outcome(
		host,
		"promote",
		format,
		selected,
		({ status, id, promotion }) => {
			const proposed = status === "proposed";
			const buildId = promotion?.buildId ?? id;
			return {
				code: proposed
					? "HOBO_CD_PROMOTION_PROPOSED"
					: "HOBO_CD_ORIGIN_REQUESTED",
				summary: proposed
					? `Proposed ${id} of ${buildId} from ${source} for ${pipeline}/${node}; a person with the grant decides it with hobo cd approve ${id}`
					: `Requested ${buildId} from ${source} for ${pipeline}/${node}`,
				data: { pipeline, node, origin: source, buildId, promotion },
			};
		},
	);
};

function decisionIdOf(args: readonly string[], usage: string): string {
	if (args.length > 1) throw new Usage("Expected exactly one id", usage);
	return need(args[0]?.trim(), "<promotion-id>", usage);
}

function proposed(
	host: CdDeployHost,
	sub: string,
	format: CdFormat,
	{ verb, id, proposal }: DeliveryActionResult,
): CommandResult {
	return done(
		host,
		sub,
		format,
		"HOBO_CD_ACTION_PROPOSED",
		`Proposed ${verb} as ${id}; a person with the grant decides it with hobo cd approve ${id}`,
		{ proposal },
	);
}

async function deliver(
	host: CdDeployHost,
	sub: string,
	format: CdFormat,
	action: DeliveryAction,
	ok: (result: DeliveryActionResult) => Shaped,
): Promise<CommandResult> {
	const result = await host.cd.deliveryActions.dispatch(action, host.ctx);
	return result.ok && result.value.status === "proposed"
		? proposed(host, sub, format, result.value)
		: outcome(host, sub, format, result, ok);
}

export const CD_DEPLOY_SUBCOMMANDS: { readonly [S in CdSubcommand]: Sub<S> } =
	Object.freeze({
		"build record": {
			usage:
				"hobo cd build record --file <build-manifest.json> [--publisher-token-file <path|->]",
			summary:
				"Record a build from a hobo.cd.build-manifest/v1 or hobo.application/v1 file",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["build record"].usage;
				const file = need(text(flags, "file"), "--file", usage);
				const { readFile } = await import("node:fs/promises");
				const { resolve } = await import("node:path");
				const { fromJson } = await import("@bufbuild/protobuf");
				const { BuildManifestRecordSchema } = await import("@hobo/cd-core");
				let manifest: ReturnType<
					typeof create<typeof BuildManifestRecordSchema>
				>;
				try {
					const path = resolve(host.cwd, file);
					const input = parseJsonValue(await readFile(path, "utf8"));
					if (
						isJsonObject(input) &&
						input.schemaVersion === "hobo.application/v1"
					) {
						const { packageApplication } = await import("./cd-application.js");
						manifest = await packageApplication(input, path, host.cd, host.ctx);
					} else {
						manifest = fromJson(BuildManifestRecordSchema, input);
					}
				} catch (error) {
					return moduleRefusal("build record", format, {
						code: "build-manifest-invalid",
						message: error instanceof Error ? error.message : String(error),
						remediation:
							"Write the manifest with writeBuildManifest (@hobo/cd-core/ingest) or any build that emits hobo.cd.build-manifest/v1.",
					});
				}
				const token = await publisherToken("build record", host, flags, format);
				if (!token.ok) return token.refusal;
				const result = await host.cd.ingest.manifest(
					token.value === undefined
						? { manifest }
						: { manifest, publisherToken: token.value },
					host.ctx,
				);
				return outcome(host, "build record", format, result, (build) => ({
					code: "HOBO_CD_BUILD_RECORDED",
					summary: `build ${build.alias} (${build.buildId}) recorded`,
					data: { build: build, origin: BuildOrigin[build.origin] },
				}));
			},
		},
		"build list": {
			usage: "hobo cd build list [--bindle <name>] [--limit <n>]",
			summary: "List builds, newest first",
			run: async (host, _args, flags, format) => {
				const bindle = text(flags, "bindle");
				const limit = num(flags, "limit");
				const build = await host.cd.build.list({
					...(bindle ? { bindle } : undefined),
					...(limit !== undefined ? { limit } : undefined),
				});
				return done(
					host,
					"build list",
					format,
					"HOBO_CD_BUILD_LIST",
					`${build.length} ${build.length === 1 ? "build" : "builds"}`,
					{ builds: build },
				);
			},
		},
		"build show": {
			usage: "hobo cd build show <build-id|alias>",
			summary:
				"Show one build: whether it is usable, where it qualified, its bypasses and its history",
			run: async (host, args, _flags, format) => {
				const ref = need(
					args[0],
					"<build-id|alias>",
					CD_DEPLOY_SUBCOMMANDS["build show"].usage,
				);
				const build = await buildOf(host.cd, ref);
				if (!build)
					return notFound(
						"build show",
						format,
						"build",
						ref,
						"hobo cd build list",
					);
				const id = asBuild(build.buildId);
				const qualifications = await host.cd.build.qualifications(id);
				const approvals = await host.cd.build.bypasses(id);
				const promotions = (await host.cd.promotions.list()).filter(
					(p) => p.buildId === id,
				);
				const timeline = [
					{
						at: build.recordedAt,
						kind: "recorded" as const,
						detail: { by: build.recordedBy },
					},
					...qualifications.map((q) => ({
						at: q.qualifiedAt,
						kind: "qualified" as const,
						campId: q.campId,
						detail: q,
					})),
					...approvals.map((a) => ({
						at: a.approvedAt,
						kind: "bypassed" as const,
						campId: a.campId,
						detail: a,
					})),
					...promotions.flatMap((p) =>
						p.targetCampIds.map((campId) => ({
							at: p.requestedAt,
							kind: "promotion" as const,
							campId,
							detail: {
								promotionId: p.promotionId,
								state: p.state,
								pipeline: p.pipeline,
								node: p.node,
							},
						})),
					),
				].sort((a, b) =>
					compareInstants(parseInstant(a.at), parseInstant(b.at)),
				);
				return done(
					host,
					"build show",
					format,
					"HOBO_CD_BUILD",
					`build ${build.alias}`,
					{
						build: build,
						usable: await host.cd.build.isUsable(id),
						qualifications,
						bypasses: approvals,
						timeline,
					},
				);
			},
		},
		"build yank": {
			usage: "hobo cd build yank <build-id|alias> --reason <text>",
			summary: "Yank a build: it never starts or continues a promotion (I13)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["build yank"].usage;
				const ref = need(args[0], "<build-id|alias>", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				const build = await buildOf(host.cd, ref);
				if (!build)
					return notFound(
						"build yank",
						format,
						"build",
						ref,
						"hobo cd build list",
					);
				const result = await host.cd.build.yank(
					asBuild(build.buildId),
					reason,
					host.ctx,
				);
				return outcome(host, "build yank", format, result, (f) => ({
					code: "HOBO_CD_BUILD_YANKED",
					summary: `build ${f.alias} yanked`,
					data: { build: f },
				}));
			},
		},
		"build bypass": {
			usage:
				"hobo cd build bypass <build-id|alias> --camp <camp> --reason <text> [--ttl-ms <ms>]",
			summary:
				"Hotfix: let one build skip the earlier stages for one Camp, audited and expiring (D4)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["build bypass"].usage;
				const ref = need(args[0], "<build-id|alias>", usage);
				const campId = asCamp(need(text(flags, "camp"), "--camp", usage));
				const reason = need(text(flags, "reason"), "--reason", usage);
				const ttl = Math.min(
					num(flags, "ttl-ms") ?? CD_DEFAULTS.approvalTtlMs,
					CD_DEFAULTS.hotfixApprovalMaxMs,
				);
				const build = await buildOf(host.cd, ref);
				if (!build)
					return notFound(
						"build bypass",
						format,
						"build",
						ref,
						"hobo cd build list",
					);
				const result = await host.cd.build.bypass(
					{
						buildId: asBuild(build.buildId),
						campId,
						reason,
						expiresAtMs: host.ctx.now() + ttl,
					},
					host.ctx,
				);
				return outcome(host, "build bypass", format, result, (approval) => ({
					code: "HOBO_CD_BUILD_BYPASSED",
					summary: `build ${build.alias} may bypass the pipeline order into ${campId} until ${approval.expiresAt}`,
					data: { bypass: approval },
				}));
			},
		},
		"source define": {
			usage: "hobo cd source define --file <source.json|hobo.delivery.ts>",
			summary: "Define a build source (pull discovery)",
			run: defineFrom(
				"sources",
				"source define",
				"HOBO_CD_SOURCE_DEFINED",
				(h, r) => h.cd.sources.define(r, h.ctx),
			),
		},
		"source list": {
			usage: "hobo cd source list",
			summary: "List build sources",
			run: async (host, _args, _flags, format) => {
				const sources = await host.cd.sources.list();
				return done(
					host,
					"source list",
					format,
					"HOBO_CD_SOURCE_LIST",
					`${sources.length} source(s)`,
					{ sources },
				);
			},
		},
		"source poll": {
			usage: "hobo cd source poll <name> [--publisher-token-file <path|->]",
			summary: "Poll a source now; returns the builds discovered",
			run: async (host, args, flags, format) => {
				const name = need(
					args[0],
					"<name>",
					CD_DEPLOY_SUBCOMMANDS["source poll"].usage,
				);
				const token = await publisherToken("source poll", host, flags, format);
				if (!token.ok) return token.refusal;
				const result =
					token.value === undefined
						? await host.cd.sources.poll(name, host.ctx)
						: await host.cd.ingest.poll(
								{ source: name, publisherToken: token.value },
								host.ctx,
							);
				return outcome(host, "source poll", format, result, (build) => ({
					code: "HOBO_CD_SOURCE_POLLED",
					summary: `source ${name}: ${build.length} new ${build.length === 1 ? "build" : "builds"}`,
					data: { source: name, build },
				}));
			},
		},
		"pipeline apply": {
			usage: "hobo cd pipeline apply --file <pipeline.json|hobo.delivery.ts>",
			summary: "Apply a pipeline, or every record of a hobo.delivery.ts module",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["pipeline apply"].usage;
				const file = need(text(flags, "file"), "--file", usage);
				const opts = {
					cwd: host.cwd,
					...(host.importModule
						? { importModule: host.importModule }
						: undefined),
				};
				const isJson = file.endsWith(".json");
				const loaded = isJson
					? await loadRecordsOf("pipelines", file, opts).then((r) =>
							r.ok
								? {
										ok: true as const,
										value: {
											sources: [],
											pipelines: r.value,
											windows: [],
											campSets: [],
											placements: [],
											publishers: [],
										},
									}
								: r,
						)
					: await loadDeliveryFile(file, opts);
				// A JSON exports object may carry more than pipelines; re-read it whole.
				const module =
					isJson && loaded.ok && loaded.value.pipelines.length === 0
						? await loadDeliveryFile(file, opts)
						: loaded;
				if (!module.ok) return moduleRefusal("pipeline apply", format, module);
				if (deliveryRecordCount(module.value) === 0)
					throw new Usage(`${file} holds no delivery records`, usage);
				const applied = await applyModule(host, module.value);
				return outcome(host, "pipeline apply", format, applied, (counts) => ({
					code: "HOBO_CD_PIPELINE_APPLIED",
					summary: `applied ${Object.entries(counts)
						.filter(([, n]) => n > 0)
						.map(([k, n]) => `${n} ${k}`)
						.join(", ")}`,
					data: { applied: counts },
				}));
			},
		},
		"pipeline show": {
			usage: "hobo cd pipeline show <name>",
			summary: "Show a pipeline and the builds available to each node",
			run: async (host, args, _flags, format) => {
				const name = need(
					args[0],
					"<name>",
					CD_DEPLOY_SUBCOMMANDS["pipeline show"].usage,
				);
				const pipeline = await host.cd.pipelines.get(name);
				if (!pipeline)
					return notFound(
						"pipeline show",
						format,
						"pipeline",
						name,
						"hobo cd pipeline list",
					);
				const available: Record<string, unknown> = {};
				for (const node of pipeline.nodes)
					available[node.name] = await host.cd.pipelines.available({
						pipeline: name,
						node: node.name,
					});
				return done(
					host,
					"pipeline show",
					format,
					"HOBO_CD_PIPELINE",
					`pipeline ${name}`,
					{ pipeline, available },
				);
			},
		},
		"pipeline graph": {
			usage: "hobo cd pipeline graph <name>",
			summary:
				"Promotion graph: each stage's edges, Camps, available builds and holds",
			run: async (host, args, _flags, format) => {
				const name = need(
					args[0],
					"<name>",
					CD_DEPLOY_SUBCOMMANDS["pipeline graph"].usage,
				);
				const graph = await readPipelineGraph(host.cd, name);
				if (!graph)
					return notFound(
						"pipeline graph",
						format,
						"pipeline",
						name,
						"hobo cd pipeline list",
					);
				return done(
					host,
					"pipeline graph",
					format,
					"HOBO_CD_PIPELINE_GRAPH",
					`pipeline ${name} graph`,
					{ ...graph },
				);
			},
		},
		"pipeline list": {
			usage: "hobo cd pipeline list",
			summary: "List pipelines",
			run: async (host, _args, _flags, format) => {
				const pipelines = await host.cd.pipelines.list();
				return done(
					host,
					"pipeline list",
					format,
					"HOBO_CD_PIPELINE_LIST",
					`${pipelines.length} pipeline(s)`,
					{ pipelines },
				);
			},
		},
		"window define": {
			usage: "hobo cd window define --file <window.json|hobo.delivery.ts>",
			summary: "Define a change window (ALLOW/FREEZE)",
			run: defineFrom(
				"windows",
				"window define",
				"HOBO_CD_WINDOW_DEFINED",
				(h, r) => h.cd.windows.define(r, h.ctx),
			),
		},
		"window list": {
			usage: "hobo cd window list",
			summary: "List change windows",
			run: async (host, _args, _flags, format) => {
				const windows = await host.cd.windows.list();
				return done(
					host,
					"window list",
					format,
					"HOBO_CD_WINDOW_LIST",
					`${windows.length} window(s)`,
					{ windows },
				);
			},
		},
		"window override": {
			usage:
				"hobo cd window override <window> --camp <a,b> --reason <text> [--ttl-ms <ms>]",
			summary: "Governed, expiring, audited window override (D10)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["window override"].usage;
				const window = need(args[0], "<window>", usage);
				const campIds = list(flags, "camp");
				if (campIds.length === 0) throw new Usage("missing --camp", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				const ttl = Math.min(
					num(flags, "ttl-ms") ?? CD_DEFAULTS.windowOverrideMaxMs,
					CD_DEFAULTS.windowOverrideMaxMs,
				);
				const result = await host.cd.windows.override(
					create(WindowOverrideRecordSchema, {
						window,
						campIds: [...campIds],
						reason,
						expiresAt: new Date(host.ctx.now() + ttl).toISOString(),
					}),
					host.ctx,
				);
				return outcome(host, "window override", format, result, (override) => ({
					code: "HOBO_CD_WINDOW_OVERRIDDEN",
					summary: `window ${window} overridden for ${campIds.join(", ")} until ${override.expiresAt}`,
					data: { override },
				}));
			},
		},
		promote: {
			usage:
				"hobo cd promote <build-id|alias> --camp <a,b> [--pipeline <p> --node <n>] [--source-camp <camp>] [--strategy canary|blue-green|all-at-once|experiment] [--propose] [--idempotency-key <k>]\nhobo cd promote origin <source> --pipeline <p> --node <n> [--idempotency-key <k>]",
			summary: "Promote a build (or a Rail) into Camps through the gate",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.promote.usage;
				if (args.length > 1) {
					if (args[0] === "origin")
						return promoteOrigin(host, args, flags, format);
					throw new Usage("Unexpected promotion arguments", usage);
				}
				const ref = need(args[0], "<build-id|alias>", usage);
				const targets = list(flags, "camp").map(asCamp);
				if (targets.length === 0) throw new Usage("missing --camp", usage);
				const build = await buildOf(host.cd, ref);
				if (!build)
					return notFound(
						"promote",
						format,
						"build",
						ref,
						"hobo cd build list",
					);
				const pipeline = text(flags, "pipeline");
				const node = text(flags, "node");
				const source = text(flags, "source-camp");
				const strategyFlag = text(flags, "strategy");
				const key = idempotencyKey(
					flags,
					"promote",
					build.buildId,
					[...targets].sort().join(","),
					pipeline,
					node,
				);
				const earlier = await host.cd.promotions.get(
					promotionIdFor(host.ctx.tenant, key),
				);
				const result = await host.cd.promotions.promote(
					{
						buildId: asBuild(build.buildId),
						targets,
						idempotencyKey: key,
						...(pipeline ? { pipeline } : undefined),
						...(node ? { node } : undefined),
						...(source ? { sourceCampId: asCamp(source) } : undefined),
						...(strategyFlag
							? {
									strategy: oneOf(
										strategyFlag,
										STRATEGIES,
										"--strategy",
										usage,
									),
								}
							: undefined),
						...(flags.propose ? { proposal: true } : undefined),
					},
					host.ctx,
				);
				return outcome(host, "promote", format, result, (promotion) => {
					const subject = `${promotion.promotionId} of ${build.alias} → ${targets.join(", ")}`;
					const requested = `${promotion.proposal ? "proposed" : "promotion"} ${subject}`;
					const state = PromotionState[promotion.state];
					if (earlier && !isMoving(earlier))
						return {
							code: "HOBO_CD_PROMOTION_ALREADY_ENDED",
							summary: `promotion ${subject} already ended as ${state}, so nothing was started; pass a new --idempotency-key to promote again`,
							data: { promotion },
						};
					const stopped =
						!isMoving(promotion) && promotion.state !== PromotionState.PROMOTED;
					return {
						code: promotion.proposal
							? "HOBO_CD_PROMOTION_PROPOSED"
							: "HOBO_CD_PROMOTION_REQUESTED",
						summary: stopped
							? `${requested} ended as ${state}; pass a new --idempotency-key to promote again`
							: requested,
						data: { promotion },
					};
				});
			},
		},
		approve: {
			usage: "hobo cd approve <promotion-id|proposal-id>",
			summary:
				"Approve a promotion that is awaiting approval, or an action an agent proposed",
			run: (host, args, _flags, format) => {
				const id = decisionIdOf(args, CD_DEPLOY_SUBCOMMANDS.approve.usage);
				return deliver(
					host,
					"approve",
					format,
					{ verb: "approve", id },
					({ id: subject, verb, promotion, proposal }) => ({
						code: proposal
							? "HOBO_CD_PROPOSAL_APPROVED"
							: "HOBO_CD_PROMOTION_APPROVED",
						summary: proposal
							? `Approved ${id}: ${verb} ${subject}`
							: `Approved promotion ${subject}`,
						data: { promotion, proposal },
					}),
				);
			},
		},
		reject: {
			usage: "hobo cd reject <promotion-id|proposal-id> --reason <text>",
			summary:
				"Reject a promotion that is awaiting approval, or an action an agent proposed",
			run: (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.reject.usage;
				const id = decisionIdOf(args, usage);
				const reason = need(text(flags, "reason")?.trim(), "--reason", usage);
				return deliver(
					host,
					"reject",
					format,
					{ verb: "reject", id, reason },
					({ promotion, proposal }) => ({
						code: proposal
							? "HOBO_CD_PROPOSAL_REJECTED"
							: "HOBO_CD_PROMOTION_REJECTED",
						summary: proposal
							? `Rejected proposal ${id}`
							: `Rejected promotion ${id}`,
						data: { promotion, proposal },
					}),
				);
			},
		},
		abort: {
			usage: "hobo cd abort <promotion-id> --reason <text>",
			summary: "Stop a promotion in flight and restore the Camps it changed",
			run: (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.abort.usage;
				const id = decisionIdOf(args, usage);
				const reason = need(text(flags, "reason")?.trim(), "--reason", usage);
				return deliver(
					host,
					"abort",
					format,
					{ verb: "abort", id, reason },
					({ promotion }) => {
						const restored = promotion?.state === PromotionState.FAILED;
						return {
							code: restored
								? "HOBO_CD_PROMOTION_ABORTED"
								: "HOBO_CD_PROMOTION_ABORTING",
							summary: restored
								? `Aborted promotion ${id}`
								: `Aborting promotion ${id}; the CD host restores its Camps on its next pass`,
							data: { promotion },
						};
					},
				);
			},
		},
		status: {
			usage: "hobo cd status [--camp <a,b>] [--pipeline <name>] [--limit <n>]",
			summary:
				"The build each environment runs, and what is moving through each pipeline",
			run: async (host, _args, flags, format) => {
				const name = text(flags, "pipeline");
				if (name !== undefined && !(await host.cd.pipelines.get(name)))
					return notFound(
						"status",
						format,
						"pipeline",
						name,
						"hobo cd pipeline list",
					);
				const status = await readPipelineStatus(host.cd, {
					campIds: list(flags, "camp").map(asCamp),
					pipeline: name,
					limit: num(flags, "limit") ?? 20,
				});
				const lines = pipelineStatusLines(status);
				return cdOk({
					code: "HOBO_CD_STATUS",
					summary: `${lines.summary}${host.simulated ? " (simulated)" : ""}`,
					text: lines.text,
					format,
					data: {
						command: "cd",
						subcommand: "status",
						simulated: host.simulated,
						...status,
					},
				});
			},
		},
		logs: {
			usage: "hobo cd logs --camp <camp> [--limit <n>]",
			summary: "Set history and promotion timeline for a Camp",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.logs.usage;
				const campId = asCamp(need(text(flags, "camp"), "--camp", usage));
				const limit = num(flags, "limit") ?? 50;
				const sets = await host.cd.desired.history(campId, limit);
				const trails = [];
				if (host.readYardTrail)
					for (const set of sets) {
						const resolved = await host.cd.desired.resolved(set);
						for (const resource of resolved.plan.resources) {
							if (!resource.realizationParameters?.yardBinding) continue;
							const events = await host.readYardTrail(set, resource.name);
							if (events.length)
								trails.push({
									setId: set.setId,
									resource: trailLabel(resource.name),
									events,
								});
						}
					}
				const promotions = await host.cd.promotions.list({ campId, limit });
				return done(
					host,
					"logs",
					format,
					"HOBO_CD_LOGS",
					`${sets.length} set(s), ${promotions.length} promotion(s) for ${campId}`,
					{
						campId,
						sets,
						trails,
						promotions,
						observed: await host.cd.desired.status(campId),
					},
				);
			},
		},
		rollback: {
			usage:
				"hobo cd rollback --camp <camp> --reason <text> [--to <set-id>] [--idempotency-key <k>]",
			summary:
				"Zero exposure, then a Delta to the predecessor Set through the same gate (D12)",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.rollback.usage;
				const campId = asCamp(need(text(flags, "camp"), "--camp", usage));
				const reason = need(text(flags, "reason"), "--reason", usage);
				const to = text(flags, "to");
				const key =
					text(flags, "idempotency-key") ??
					deliveryKey({ campId, reason, ...(to && { toSetId: to }) });
				const earlier = await host.cd.promotions.get(
					rollbackIdFor(host.ctx.tenant, key),
				);
				const result = await host.cd.deliveryActions.dispatch(
					{
						verb: "rollback",
						campId,
						reason,
						idempotencyKey: key,
						...(to ? { toSetId: to } : undefined),
					},
					host.ctx,
				);
				if (result.ok && result.value.status === "proposed")
					return proposed(host, "rollback", format, result.value);
				if (earlier && result.ok && result.value.promotion) {
					const { promotionId, buildId, subject } = result.value.promotion;
					const current = await host.cd.desired.current(campId);
					if (subject !== BuildSubject.RAIL && current?.buildId !== buildId)
						return moduleRefusal("rollback", format, {
							code: "rollback-already-ended",
							message: `rollback ${promotionId} already ended and ${campId} has changed since, so nothing was rolled back`,
							remediation:
								"Pass a new --idempotency-key to roll back the current release.",
						});
				}
				return outcome(
					host,
					"rollback",
					format,
					result,
					({ id, promotion }) => ({
						code: earlier
							? "HOBO_CD_ROLLBACK_ALREADY_ENDED"
							: "HOBO_CD_ROLLBACK_REQUESTED",
						summary: earlier
							? `rollback ${id} for ${campId} already ended, so nothing was started; pass a new --idempotency-key to roll back again`
							: `rollback ${id} for ${campId}`,
						data: { promotion },
					}),
				);
			},
		},
		reconcile: {
			usage: "hobo cd reconcile --camp <camp>",
			summary: "One bounded reconcile pass for a Camp (fenced lease)",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.reconcile.usage;
				const campId = asCamp(need(text(flags, "camp"), "--camp", usage));
				if (!host.conductor)
					return moduleRefusal("reconcile", format, {
						code: "compose-realizer-missing",
						message: "no conductor realizer is composed in this process",
						remediation:
							"Configure a conductor realizer (see apps/cli/CD.md), run `hobo serve cd`, or pass --simulate.",
					});
				let reconciler: CampReconciler;
				try {
					reconciler = host.conductor([campId]);
				} catch (error) {
					const code = (error as { code?: unknown }).code;
					return moduleRefusal("reconcile", format, {
						code: typeof code === "string" ? code : "compose-realizer-missing",
						message: error instanceof Error ? error.message : String(error),
						remediation:
							(error as { remediation?: string }).remediation ??
							"Configure a conductor realizer.",
					});
				}
				const observation = await reconciler.reconcileOnce(campId, host.ctx);
				return done(
					host,
					"reconcile",
					format,
					"HOBO_CD_RECONCILED",
					`camp ${campId} reconciled`,
					{ observation },
				);
			},
		},
		"preview create": {
			usage:
				"hobo cd preview create <build-id|alias> --source-camp <camp> [--ttl-ms <ms>] [--pipeline <p> --node <n>] [--idempotency-key <k>]",
			summary: "Create an ephemeral preview Camp",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["preview create"].usage;
				const ref = need(args[0], "<build-id|alias>", usage);
				const source = asCamp(
					need(text(flags, "source-camp"), "--source-camp", usage),
				);
				const ttlMs = num(flags, "ttl-ms") ?? CD_DEFAULTS.approvalTtlMs;
				const build = await buildOf(host.cd, ref);
				if (!build)
					return notFound(
						"preview create",
						format,
						"build",
						ref,
						"hobo cd build list",
					);
				const pipeline = text(flags, "pipeline");
				const node = text(flags, "node");
				const key = idempotencyKey(flags, "preview", build.buildId, source);
				const result = await host.cd.promotions.createPreview(
					{
						buildId: asBuild(build.buildId),
						sourceCampId: source,
						ttlMs,
						idempotencyKey: key,
						...(pipeline ? { pipeline } : undefined),
						...(node ? { node } : undefined),
					},
					host.ctx,
				);
				const request = await host.cd.promotions.get(
					previewPromotionIdFor(host.ctx.tenant, key),
				);
				const live = await host.cd.promotions.listPreviews();
				return outcome(host, "preview create", format, result, (preview) => {
					const stopped =
						request !== undefined &&
						!isMoving(request) &&
						request.state !== PromotionState.PROMOTED;
					const expired = !live.some(({ campId }) => campId === preview.campId);
					const ended = expired
						? "expired"
						: stopped
							? `ended as ${PromotionState[request.state]}`
							: undefined;
					return {
						code: ended
							? "HOBO_CD_PREVIEW_ALREADY_ENDED"
							: "HOBO_CD_PREVIEW_CREATED",
						summary: ended
							? `preview ${preview.campId} ${ended}; pass a new --idempotency-key to create another`
							: `preview ${preview.campId} expires ${preview.expiresAt}`,
						data: { preview },
					};
				});
			},
		},
		"preview list": {
			usage: "hobo cd preview list",
			summary: "List preview Camps",
			run: async (host, _args, _flags, format) => {
				const previews = await host.cd.promotions.listPreviews();
				return done(
					host,
					"preview list",
					format,
					"HOBO_CD_PREVIEW_LIST",
					`${previews.length} preview(s)`,
					{ previews },
				);
			},
		},
		"verify show": {
			usage: "hobo cd verify show <verification-id>",
			summary: "Show a verification result",
			run: async (host, args, _flags, format) => {
				const id = need(
					args[0],
					"<verification-id>",
					CD_DEPLOY_SUBCOMMANDS["verify show"].usage,
				);
				// SAFETY: an opaque verification id.
				const result = await host.cd.verification.get(id as VerificationId);
				if (!result)
					return notFound(
						"verify show",
						format,
						"verification",
						id,
						"hobo cd status --camp <camp>",
					);
				return done(
					host,
					"verify show",
					format,
					"HOBO_CD_VERIFICATION",
					`verification ${id}`,
					{ verification: result },
				);
			},
		},
		"verify rerun": {
			usage:
				"hobo cd verify rerun <verification-id> --reason <text> [--idempotency-key <k>]",
			summary: "Run a finished verification again on the current revision",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["verify rerun"].usage;
				const id = need(args[0], "<verification-id>", usage) as VerificationId;
				const reason = need(text(flags, "reason"), "--reason", usage);
				const action: DeliveryAction = {
					verb: "retry-verification",
					id,
					reason,
					idempotencyKey:
						text(flags, "idempotency-key") ?? deliveryKey({ reason }),
				};
				const result = await host.cd.deliveryActions.dispatch(action, host.ctx);
				if (result.ok && result.value.status === "proposed")
					return proposed(host, "verify rerun", format, result.value);
				const run = result.ok
					? await host.cd.verification.get(result.value.id as VerificationId)
					: undefined;
				const finished =
					run !== undefined && run.verdict !== VerificationVerdict.UNSPECIFIED;
				return outcome(
					host,
					"verify rerun",
					format,
					result,
					({ id: verificationId }) => ({
						code: finished
							? "HOBO_CD_VERIFICATION_ALREADY_RERUN"
							: "HOBO_CD_VERIFICATION_RERUN",
						summary: finished
							? `verification ${id} already ran again as ${verificationId} and finished; pass a new --idempotency-key to run it once more`
							: `verification ${id} runs again as ${verificationId}`,
						data: { verificationId, rerunOf: id, verification: run },
					}),
				);
			},
		},
		"verify stop": {
			usage: "hobo cd verify stop <verification-id> --reason <text>",
			summary: "Stop a running verification (it ends inconclusive)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["verify stop"].usage;
				const id = need(args[0], "<verification-id>", usage) as VerificationId;
				const reason = need(text(flags, "reason"), "--reason", usage);
				const result = await host.cd.verificationCommands.stop(
					{ verificationId: id, reason },
					host.ctx,
				);
				return outcome(host, "verify stop", format, result, (verification) => ({
					code: "HOBO_CD_VERIFICATION_STOPPED",
					summary: `verification ${id} stopped`,
					data: { verification },
				}));
			},
		},
		"agent token": {
			usage:
				"hobo cd agent token --camp-set <set> --camp <a,b> [--mode agent|publisher] [--ttl-ms <ms>]",
			summary:
				"Issue a single-use bootstrap token scoped to one Camp set (D19); alias of `hobo fleet token create`",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["agent token"].usage;
				const campSet = need(text(flags, "camp-set"), "--camp-set", usage);
				const ttlMs = Math.min(
					num(flags, "ttl-ms") ?? CD_DEFAULTS.bootstrapTokenTtlMs,
					CD_DEFAULTS.bootstrapTokenMaxTtlMs,
				);
				const mode = oneOf(
					text(flags, "mode") ?? "agent",
					MODES,
					"--mode",
					usage,
				);
				const result = await host.cd.enrollment.issueToken(
					{ campSet, campIds: list(flags, "camp").map(asCamp), mode, ttlMs },
					host.ctx,
				);
				return outcome(host, "agent token", format, result, (token) => ({
					code: "HOBO_CD_AGENT_TOKEN",
					summary: `bootstrap token for ${campSet}, single use, expires ${new Date(token.expiresAtMs).toISOString()}`,
					data: { token: token.token, expiresAtMs: token.expiresAtMs, campSet },
				}));
			},
		},
		"agent enroll": {
			usage:
				"hobo cd agent enroll --token-file <path|-> --authority <origin> --tenant <tenant> --fleet <fleet> --key-dir <dir> (refuses --jwk-file)",
			summary:
				"Generate this agent's keys and enroll it; PENDING until both grants (I24); alias of `hobo fleet enroll --token-file`",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["agent enroll"].usage;
				const jwkFile = text(flags, "jwk-file");
				if (jwkFile !== undefined) {
					const { readFile } = await import("node:fs/promises");
					const { resolve } = await import("node:path");
					let isPrivate = false;
					try {
						isPrivate = /"d"\s*:/u.test(
							await readFile(resolve(host.cwd, jwkFile), "utf8"),
						);
					} catch {}
					return moduleRefusal("agent enroll", format, {
						code: "agent-jwk-invalid",
						message: isPrivate
							? "--jwk-file holds a private key; the private key never leaves the agent"
							: "--jwk-file is refused: the fleet enrollment generates the agent's keys",
						remediation:
							"Pass --key-dir <dir>; `agent enroll` generates the agent's keys there (as `hobo fleet enroll --token-file` does).",
					});
				}
				const tokenFile = flags["token-file"];
				if (tokenFile === undefined)
					throw new Usage("missing --token-file", usage);
				const authority = need(text(flags, "authority"), "--authority", usage);
				const tenant = need(text(flags, "tenant"), "--tenant", usage);
				const fleet = need(text(flags, "fleet"), "--fleet", usage);
				const keyDir = need(text(flags, "key-dir"), "--key-dir", usage);
				const { mkdir, writeFile } = await import("node:fs/promises");
				const { join, resolve } = await import("node:path");
				let token: string;
				try {
					token = await readSecretSource("--token-file", tokenFile, {
						cwd: host.cwd,
						stdin: process.stdin,
					});
				} catch (error) {
					if (!(error instanceof UsageError)) throw error;
					return moduleRefusal("agent enroll", format, {
						code: "token-file-unreadable",
						message: error.message,
						remediation:
							"Pass --token-file naming the file `agent token` wrote, or --token-file - and paste the token on standard input.",
					});
				}
				let fleetId: ReturnType<typeof parseFleetId>;
				try {
					fleetId = parseFleetId(fleet);
				} catch (error) {
					throw new Usage(
						error instanceof Error ? error.message : String(error),
						usage,
					);
				}
				const keys = generateReconcilerKeys();
				const dir = resolve(host.cwd, keyDir);
				await mkdir(dir, { recursive: true, mode: 0o700 });
				try {
					for (const [name, jwk] of Object.entries(keys))
						await writeFile(
							join(dir, `${name}.jwk.json`),
							JSON.stringify(jwk),
							{
								mode: 0o600,
								flag: "wx",
							},
						);
				} catch (error) {
					return moduleRefusal("agent enroll", format, {
						code: "agent-keys-exist",
						message: error instanceof Error ? error.message : String(error),
						remediation:
							"An agent's keys are never replaced in place: pass a new --key-dir, or revoke the old agent first.",
					});
				}
				const built = await reconcilerEnrollment({
					keys,
					token,
					tenant: parseTenantId(tenant),
					fleet: fleetId,
					origin: authority,
					nowMs: host.ctx.now(),
					agentVersion: CD_AGENT_VERSION,
				});
				const result = await host.cd.enrollment.enroll(
					{
						request: built.request,
						dpopProof: built.dpopProof,
						campIds: [],
					},
					host.ctx,
				);
				return outcome(host, "agent enroll", format, result, (r) => ({
					code: "HOBO_CD_AGENT_ENROLLED",
					summary: `agent ${r.reconciler.reconcilerId} enrolled; next: agent approve-key and agent accept`,
					data: {
						reconciler: r.reconciler,
						state: r.state,
						memberId: built.memberId,
						signKeyFile: join(dir, "sign.jwk.json"),
					},
				}));
			},
		},
		"agent approve-key": {
			usage: "hobo cd agent approve-key <reconciler-id>",
			summary:
				"Grant 1: the key belongs to a legitimate agent; alias of `hobo fleet member approve`",
			run: async (host, args, _flags, format) => {
				const id = need(
					args[0],
					"<reconciler-id>",
					CD_DEPLOY_SUBCOMMANDS["agent approve-key"].usage,
				);
				// SAFETY: an opaque reconciler id the enrollment ledger verifies.
				const result = await host.cd.enrollment.approveKey(
					id as ReconcilerId,
					host.ctx,
				);
				return outcome(
					host,
					"agent approve-key",
					format,
					result,
					(reconciler) => ({
						code: "HOBO_CD_AGENT_KEY_APPROVED",
						summary: `agent ${id} key approved`,
						data: { reconciler },
					}),
				);
			},
		},
		"agent accept": {
			usage: "hobo cd agent accept <reconciler-id> --camp <a,b>",
			summary:
				"Grant 2: the agent may serve these Camps; alias of `hobo fleet member accept`",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["agent accept"].usage;
				const id = need(args[0], "<reconciler-id>", usage);
				const campIds = list(flags, "camp").map(asCamp);
				if (campIds.length === 0) throw new Usage("missing --camp", usage);
				// SAFETY: see agent approve-key.
				const result = await host.cd.enrollment.accept(
					{ reconcilerId: id as ReconcilerId, campIds },
					host.ctx,
				);
				return outcome(host, "agent accept", format, result, (reconciler) => ({
					code: "HOBO_CD_AGENT_ACCEPTED",
					summary: `agent ${id} accepted for ${campIds.join(", ")}`,
					data: { reconciler },
				}));
			},
		},
		"agent run": {
			usage:
				"hobo cd agent run --feed <https://station/v1/cd/> --reconciler <id> --key-file <private.jwk.json> --svid-file <svid> --camp <a,b>",
			summary:
				"Run this process as an agent-mode reconciler (outbound HTTPS only); alias of `hobo fleet run`",
			run: async (host, _args, flags, format) => {
				if (!host.runAgent)
					return moduleRefusal("agent run", format, {
						code: "agent-runtime-unavailable",
						message: "this process has no agent runtime composed",
						remediation:
							"Run `hobo cd agent run` from the HoBo CLI distribution on the target (R7).",
					});
				const result = await host.runAgent({ flags });
				return outcome(host, "agent run", format, result, (r) => ({
					code: "HOBO_CD_AGENT_STOPPED",
					summary: `agent ${r.reconcilerId} stopped at ${r.stoppedAt}`,
					data: r,
				}));
			},
		},
		"agent revoke": {
			usage: "hobo cd agent revoke <reconciler-id> --reason <text>",
			summary:
				"Revoke an agent; refused on its next request; alias of `hobo fleet member revoke`",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["agent revoke"].usage;
				const id = need(args[0], "<reconciler-id>", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				// SAFETY: see agent approve-key.
				const result = await host.cd.enrollment.revoke(
					id as ReconcilerId,
					reason,
					host.ctx,
				);
				return outcome(host, "agent revoke", format, result, (reconciler) => ({
					code: "HOBO_CD_AGENT_REVOKED",
					summary: `agent ${id} revoked`,
					data: { reconciler },
				}));
			},
		},
		"publisher define": {
			usage:
				"hobo cd publisher define --file <publisher.json|hobo.delivery.ts>",
			summary: "Trust an OIDC publisher (any CI issuer) for build push",
			run: defineFrom(
				"publishers",
				"publisher define",
				"HOBO_CD_PUBLISHER_TRUSTED",
				(h, r) => h.cd.publishers.trust(r, h.ctx),
			),
		},
		metrics: {
			usage: "hobo cd metrics [--window-ms <ms>] [--camp <a,b>]",
			summary: "DORA four keys, reconcile lag and service health",
			run: async (host, _args, flags, format) => {
				const windowMs = num(flags, "window-ms") ?? 30 * 86_400_000;
				const camps = list(flags, "camp").map(asCamp);
				const dora = await host.cd.telemetry.dora(
					{ windowMs, ...(camps.length > 0 ? { campIds: camps } : undefined) },
					host.ctx,
				);
				const lag: Record<string, number | null> = {};
				for (const campId of camps)
					lag[campId] =
						(await host.cd.telemetry.reconcileLagMs(campId, host.ctx)) ?? null;
				return done(
					host,
					"metrics",
					format,
					"HOBO_CD_METRICS",
					`DORA over ${Math.round(windowMs / 86_400_000)}d`,
					{ dora, reconcileLagMs: lag, health: host.cd.telemetry.health() },
				);
			},
		},
		"campset define": {
			usage: "hobo cd campset define --file <campset.json|hobo.delivery.ts>",
			summary: "Define a Camp set (selector or ids)",
			run: defineFrom(
				"campSets",
				"campset define",
				"HOBO_CD_CAMPSET_DEFINED",
				(h, r) => h.cd.inventory.defineSet(r, h.ctx),
			),
		},
		"campset list": {
			usage: "hobo cd campset list",
			summary: "List Camp sets",
			run: async (host, _args, _flags, format) => {
				const sets = await host.cd.inventory.sets();
				return done(
					host,
					"campset list",
					format,
					"HOBO_CD_CAMPSET_LIST",
					`${sets.length} camp set(s)`,
					{ campSets: sets },
				);
			},
		},
		"camp list": {
			usage: "hobo cd camp list [--campset <a,b>]",
			summary: "List Camps with declared topology and observed status",
			run: async (host, _args, flags, format) => {
				const campSets = list(flags, "campset");
				const camps = await host.cd.inventory.list(
					campSets.length > 0 ? { campSets } : undefined,
				);
				return done(
					host,
					"camp list",
					format,
					"HOBO_CD_CAMP_LIST",
					`${camps.length} camp(s)`,
					{ camps },
				);
			},
		},
		"camp enroll": {
			usage: "hobo cd camp enroll <release-id|restore> [<review-digest>]",
			summary: "Review, install or restore a local Yard enrollment",
			run: async (host, args, _flags, format) => {
				const [request, review] = args;
				if (
					!request ||
					args.length > 2 ||
					!host.enrollYard ||
					host.simulated ||
					host.ctx.principal.kind !== "user" ||
					host.ctx.principal.delegatedBy
				)
					throw new Usage(
						"Yard enrollment requires the local host owner and a release ID or restore.",
						CD_DEPLOY_SUBCOMMANDS["camp enroll"].usage,
					);
				const result = await host.enrollYard(request, review);
				if (!result.ok)
					return moduleRefusal("camp enroll", format, {
						code: "cd-yard-enrollment-refused",
						message: "Cannot enroll this Yard.",
						remediation: result.remediation,
					});
				return done(
					host,
					"camp enroll",
					format,
					"HOBO_CD_YARD_ENROLLMENT",
					`Yard enrollment ${result.data.state}`,
					result.data,
				);
			},
		},
		"camp show": {
			usage: "hobo cd camp show <camp> [<release-id> <member>]",
			summary: "Show Camp status or derive a local Yard assignment for review",
			run: async (host, args, _flags, format) => {
				const campId = asCamp(
					need(args[0], "<camp>", CD_DEPLOY_SUBCOMMANDS["camp show"].usage),
				);
				if (args.length > 1) {
					const [, releaseId, memberKey] = args;
					if (
						!host.inspectYard ||
						host.simulated ||
						host.ctx.principal.kind !== "user" ||
						args.length !== 3 ||
						!releaseId ||
						!memberKey
					)
						throw new Usage(
							"Yard inspection requires the local host owner, a release ID and a member.",
							CD_DEPLOY_SUBCOMMANDS["camp show"].usage,
						);
					try {
						const assignment = await host.inspectYard(
							campId,
							releaseId,
							memberKey,
						);
						return done(
							host,
							"camp show",
							format,
							"HOBO_CD_YARD_ASSIGNMENT",
							"Yard assignment for owner review",
							{ assignment },
						);
					} catch {
						return moduleRefusal("camp show", format, {
							code: "cd-yard-assignment-unavailable",
							message: "Cannot derive a reviewed Yard assignment.",
							remediation:
								"Check the retained release and member, Station, managed Camp, private topology and exact application grant.",
						});
					}
				}
				const status = await host.cd.inventory.status(campId);
				if (!status)
					return notFound(
						"camp show",
						format,
						"camp",
						campId,
						"hobo cd camp list",
					);
				const observed = await host.cd.desired.status(campId);
				return done(
					host,
					"camp show",
					format,
					"HOBO_CD_CAMP",
					`camp ${campId}`,
					{
						status,
						binding: await host.cd.campPolicy.binding(campId),
						desired: await host.cd.desired.current(campId),
						observed,
						drift: observedDrift(observed),
						...(await host.governance?.proposals(campId)),
					},
				);
			},
		},
		"camp taint": {
			usage:
				"hobo cd camp taint <camp> --key <k> --effect no-place|no-run --reason <text> [--value <v>]",
			summary: "Add an operator taint (governed)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["camp taint"].usage;
				const campId = asCamp(need(args[0], "<camp>", usage));
				const taint = create(TaintRecordSchema, {
					key: need(text(flags, "key"), "--key", usage),
					value: text(flags, "value") ?? "",
					effect: oneOf(text(flags, "effect"), EFFECTS, "--effect", usage),
					source: SignalSource.OPERATOR,
					reason: need(text(flags, "reason"), "--reason", usage),
				});
				const result = await host.cd.inventory.taint(
					{ campId, taint },
					host.ctx,
				);
				return outcome(host, "camp taint", format, result, (status) => ({
					code: "HOBO_CD_CAMP_TAINTED",
					summary: `camp ${campId} tainted ${taint.key}`,
					data: { status },
				}));
			},
		},
		"camp untaint": {
			usage: "hobo cd camp untaint <camp> --key <k> --effect no-place|no-run",
			summary: "Remove a taint (governed)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["camp untaint"].usage;
				const campId = asCamp(need(args[0], "<camp>", usage));
				const key = need(text(flags, "key"), "--key", usage);
				const effect = oneOf(text(flags, "effect"), EFFECTS, "--effect", usage);
				const result = await host.cd.inventory.untaint(
					{ campId, key, effect },
					host.ctx,
				);
				return outcome(host, "camp untaint", format, result, (status) => ({
					code: "HOBO_CD_CAMP_UNTAINTED",
					summary: `camp ${campId} untainted ${key}`,
					data: { status },
				}));
			},
		},
		"camp manage": {
			usage: "hobo cd camp manage <camp> --management managed|observe-only",
			summary: "Change a Camp's management mode (governed)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["camp manage"].usage;
				const campId = asCamp(need(args[0], "<camp>", usage));
				const management = oneOf(
					text(flags, "management"),
					MANAGEMENT,
					"--management",
					usage,
				);
				const result = await host.cd.inventory.manage(
					{ campId, management },
					host.ctx,
				);
				return outcome(host, "camp manage", format, result, (status) => ({
					code: "HOBO_CD_CAMP_MANAGED",
					summary: `camp ${campId} is ${CampManagement[management]}`,
					data: { status },
				}));
			},
		},
		"placement define": {
			usage:
				"hobo cd placement define --file <placement.json|hobo.delivery.ts>",
			summary: "Define a Placement",
			run: defineFrom(
				"placements",
				"placement define",
				"HOBO_CD_PLACEMENT_DEFINED",
				(h, r) => h.cd.placement.define(r, h.ctx),
			),
		},
		"placement decide": {
			usage:
				"hobo cd placement decide <placement> --pipeline <p> --node <n> --station <s> [--count <n>]",
			summary: "Decide a Placement now (deterministic, recorded)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["placement decide"].usage;
				const placement = need(args[0], "<placement>", usage);
				const count = num(flags, "count");
				const result = await host.cd.placement.decide(
					{
						placement,
						pipeline: need(text(flags, "pipeline"), "--pipeline", usage),
						node: need(text(flags, "node"), "--node", usage),
						stationId: need(text(flags, "station"), "--station", usage),
						subject: UNRESTRICTED_SUBJECT,
						...(count !== undefined ? { count } : undefined),
					},
					host.ctx,
				);
				return outcome(
					host,
					"placement decide",
					format,
					result,
					(decision) => ({
						code: "HOBO_CD_PLACEMENT_DECIDED",
						summary: `placement ${placement} decided`,
						data: { decision },
					}),
				);
			},
		},
		"placement show": {
			usage: "hobo cd placement show <placement|decision-id>",
			summary: "Show a Placement or one recorded decision",
			run: async (host, args, _flags, format) => {
				const id = need(
					args[0],
					"<placement|decision-id>",
					CD_DEPLOY_SUBCOMMANDS["placement show"].usage,
				);
				const placement = await host.cd.placement.get(id);
				const decision = placement
					? undefined
					: await host.cd.placement.decision(id);
				if (!placement && !decision)
					return notFound(
						"placement show",
						format,
						"placement or decision",
						id,
						"hobo cd placement define --file <placement.json>",
					);
				return done(
					host,
					"placement show",
					format,
					"HOBO_CD_PLACEMENT",
					`placement ${id}`,
					{ placement, decision },
				);
			},
		},
		"scores report": {
			usage: "hobo cd scores report --file <score-snapshot.json>",
			summary: "Report a placement score snapshot (authorized, expiring)",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["scores report"].usage;
				const file = need(text(flags, "file"), "--file", usage);
				const { readFile } = await import("node:fs/promises");
				const { resolve } = await import("node:path");
				const { fromJson } = await import("@bufbuild/protobuf");
				const { ScoreSnapshotRecordSchema } = await import("@hobo/cd-core");
				let snapshot: ReturnType<
					typeof create<typeof ScoreSnapshotRecordSchema>
				>;
				try {
					snapshot = fromJson(
						ScoreSnapshotRecordSchema,
						JSON.parse(await readFile(resolve(host.cwd, file), "utf8")),
					);
				} catch (error) {
					return moduleRefusal("scores report", format, {
						code: "score-snapshot-invalid",
						message: error instanceof Error ? error.message : String(error),
						remediation:
							"Write a ScoreSnapshotRecord in protobuf JSON form with a valid_until.",
					});
				}
				const result = await host.cd.placement.reportScores(snapshot, host.ctx);
				return outcome(host, "scores report", format, result, (s) => ({
					code: "HOBO_CD_SCORES_REPORTED",
					summary: "score snapshot recorded",
					data: { snapshot: s },
				}));
			},
		},
		"fanout show": {
			usage: "hobo cd fanout show [<fanout-id>] [--pipeline <p> --node <n>]",
			summary: "Show one fan-out, or list them",
			run: async (host, args, flags, format) => {
				const id = args[0];
				if (id) {
					// SAFETY: an opaque fan-out id.
					const fanout = await host.cd.fanout.get(id as FanoutId);
					if (!fanout)
						return notFound(
							"fanout show",
							format,
							"fan-out",
							id,
							"hobo cd fanout show",
						);
					return done(
						host,
						"fanout show",
						format,
						"HOBO_CD_FANOUT",
						`fan-out ${id}`,
						{ fanout },
					);
				}
				const pipeline = text(flags, "pipeline");
				const node = text(flags, "node");
				const fanouts = await host.cd.fanout.list({
					...(pipeline ? { pipeline } : undefined),
					...(node ? { node } : undefined),
				});
				return done(
					host,
					"fanout show",
					format,
					"HOBO_CD_FANOUT_LIST",
					`${fanouts.length} fan-out(s)`,
					{ fanouts },
				);
			},
		},
		"fanout halt": {
			usage: "hobo cd fanout halt <fanout-id> --reason <text>",
			summary: "Halt a fan-out (governed)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["fanout halt"].usage;
				const id = need(args[0], "<fanout-id>", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				// SAFETY: see fanout show.
				const result = await host.cd.fanout.halt(
					id as FanoutId,
					reason,
					host.ctx,
				);
				return outcome(host, "fanout halt", format, result, (fanout) => ({
					code: "HOBO_CD_FANOUT_HALTED",
					summary: `fan-out ${id} halted`,
					data: { fanout },
				}));
			},
		},
		"fanout resume": {
			usage: "hobo cd fanout resume <fanout-id>",
			summary: "Resume a halted fan-out (governed)",
			run: async (host, args, _flags, format) => {
				const id = need(
					args[0],
					"<fanout-id>",
					CD_DEPLOY_SUBCOMMANDS["fanout resume"].usage,
				);
				// SAFETY: see fanout show.
				const result = await host.cd.fanout.resume(id as FanoutId, host.ctx);
				return outcome(host, "fanout resume", format, result, (fanout) => ({
					code: "HOBO_CD_FANOUT_RESUMED",
					summary: `fan-out ${id} resumed`,
					data: { fanout },
				}));
			},
		},
		"fanout rollback": {
			usage: "hobo cd fanout rollback <fanout-id> --reason <text>",
			summary: "Roll back a fan-out's Camps (governed, per D12)",
			run: async (host, args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS["fanout rollback"].usage;
				const id = need(args[0], "<fanout-id>", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				// SAFETY: see fanout show.
				const result = await host.cd.fanout.rollback(
					id as FanoutId,
					reason,
					host.ctx,
				);
				return outcome(host, "fanout rollback", format, result, (fanout) => ({
					code: "HOBO_CD_FANOUT_ROLLED_BACK",
					summary: `fan-out ${id} rolling back`,
					data: { fanout },
				}));
			},
		},
		"failover list": {
			usage: "hobo cd failover list [--camp <camp>] [--limit <n>]",
			summary: "List failovers (proposed, running, refused, completed)",
			run: async (host, _args, flags, format) => {
				const camp = text(flags, "camp");
				const limit = num(flags, "limit");
				const failovers = await host.cd.failover.list({
					...(camp ? { campId: asCamp(camp) } : undefined),
					...(limit !== undefined ? { limit } : undefined),
				});
				return done(
					host,
					"failover list",
					format,
					"HOBO_CD_FAILOVER_LIST",
					`${failovers.length} failover(s)`,
					{ failovers },
				);
			},
		},
		"failover approve": {
			usage: "hobo cd failover approve <failover-id>",
			summary: "Approve a proposed failover (governed saga)",
			run: async (host, args, _flags, format) => {
				const id = need(
					args[0],
					"<failover-id>",
					CD_DEPLOY_SUBCOMMANDS["failover approve"].usage,
				);
				// SAFETY: an opaque failover id.
				const result = await host.cd.failover.approve(
					id as FailoverId,
					host.ctx,
				);
				return outcome(
					host,
					"failover approve",
					format,
					result,
					(failover) => ({
						code: "HOBO_CD_FAILOVER_APPROVED",
						summary: `failover ${id} approved`,
						data: { failover },
					}),
				);
			},
		},
		rebalance: {
			usage:
				"hobo cd rebalance --pipeline <p> --node <n> --reason <text> [--idempotency-key <k>]",
			summary: "Explicit, governed re-placement (no automatic failback)",
			run: async (host, _args, flags, format) => {
				const usage = CD_DEPLOY_SUBCOMMANDS.rebalance.usage;
				const pipeline = need(text(flags, "pipeline"), "--pipeline", usage);
				const node = need(text(flags, "node"), "--node", usage);
				const reason = need(text(flags, "reason"), "--reason", usage);
				const result = await host.cd.failover.rebalance(
					{
						pipeline,
						node,
						reason,
						idempotencyKey: idempotencyKey(
							flags,
							"rebalance",
							pipeline,
							node,
							reason,
						),
					},
					host.ctx,
				);
				return outcome(host, "rebalance", format, result, (rebalance) => ({
					code: "HOBO_CD_REBALANCE_REQUESTED",
					summary: `rebalance of ${pipeline}/${node} requested`,
					data: { rebalance },
				}));
			},
		},
		"compliance show": {
			usage: "hobo cd compliance show <camp>",
			summary:
				"Posture compliance, ownership conflicts and remediations for a Camp",
			run: async (host, args, _flags, format) => {
				const campId = asCamp(
					need(
						args[0],
						"<camp>",
						CD_DEPLOY_SUBCOMMANDS["compliance show"].usage,
					),
				);
				return done(
					host,
					"compliance show",
					format,
					"HOBO_CD_COMPLIANCE",
					`compliance for ${campId}`,
					{
						campId,
						binding: await host.cd.campPolicy.binding(campId),
						compliance: await host.cd.posture.compliance(campId),
						conflicts: await host.cd.posture.conflicts(campId),
						remediations: await host.cd.posture.remediations(campId),
					},
				);
			},
		},
	});

/** The authorized action each mutating subcommand performs (D15), for docs and audits. */
export const CD_DEPLOY_ACTIONS: Readonly<Record<string, CdAction>> =
	Object.freeze({
		"build record": "build.record",
		"build yank": "build.yank",
		"build bypass": "build.bypass",
		"source define": "source.define",
		"pipeline apply": "pipeline.apply",
		"window define": "window.define",
		"window override": "window.override",
		promote: "promote",
		approve: "approve",
		reject: "approve",
		abort: "promotion.abort",
		rollback: "rollback",
		"preview create": "preview.create",
		"verify rerun": "verification.rerun",
		"verify stop": "verification.stop",
		"agent enroll": "reconciler.enroll",
		"agent approve-key": "reconciler.approve-key",
		"agent accept": "reconciler.accept",
		"agent revoke": "reconciler.revoke",
		"publisher define": "publisher.trust",
		"campset define": "campset.define",
		"camp taint": "camp.taint",
		"camp untaint": "camp.untaint",
		"camp manage": "camp.manage",
		"camp enroll": "camp.manage",
		"placement define": "placement.define",
		"scores report": "placement.scores",
		"fanout halt": "fanout.halt",
		"fanout resume": "fanout.resume",
		"fanout rollback": "fanout.rollback",
		"failover approve": "failover.approve",
		rebalance: "rebalance",
	});

export function cdDeployUsage(): readonly string[] {
	return Object.values(CD_DEPLOY_SUBCOMMANDS).map((s) => s.usage);
}

function isCdSubcommand(name: string): name is CdSubcommand {
	return Object.hasOwn(CD_DEPLOY_SUBCOMMANDS, name);
}

export function matchCdSubcommand(
	args: readonly string[],
): Readonly<{ name: CdSubcommand; rest: readonly string[] }> | undefined {
	const [one = "", second = ""] = args;
	const two = `${one} ${second}`;
	if (isCdSubcommand(two)) return { name: two, rest: args.slice(2) };
	if (isCdSubcommand(one)) return { name: one, rest: args.slice(1) };
	return undefined;
}

export async function runCdDeploySubcommand(
	host: CdDeployHost,
	args: readonly string[],
	flags: CdDeployFlags,
): Promise<CommandResult> {
	const format = parseCdFormat(flags);
	const sub = args.join(" ") || "(none)";
	if (!format.ok)
		return cdUsage({
			code: "HOBO_CD_USAGE",
			subcommand: sub,
			message: `--format must be json or text, got ${format.value}`,
			usage: ["--format json", "--format text"],
		});
	const match = matchCdSubcommand(args);
	if (!match) {
		const group = args[0];
		const usage = cdDeployUsage().filter(
			(u) => !group || u.startsWith(`hobo cd ${group}`),
		);
		return cdUsage({
			code: "HOBO_CD_USAGE",
			subcommand: sub,
			message: `unknown subcommand "${sub}"`,
			usage: usage.length > 0 ? usage : cdDeployUsage(),
		});
	}
	try {
		return await CD_DEPLOY_SUBCOMMANDS[match.name].run(
			host,
			match.rest,
			flags,
			format.format,
		);
	} catch (error) {
		if (error instanceof Usage)
			return cdUsage({
				code: "HOBO_CD_USAGE",
				subcommand: match.name,
				message: error.message,
				usage: [error.usage],
			});
		throw error;
	}
}
