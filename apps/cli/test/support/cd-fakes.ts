/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- SAFETY: a recording stand-in for the whole frozen ContinuousDelivery facade, cast once; members the tests do not stub resolve to a recorded call. */
import { create } from "@bufbuild/protobuf";
import {
	AutoPromotion,
	Availability,
	type BuildRecord,
	BuildRecordSchema,
	type CdContext,
	PipelineRecordSchema,
	type PromotionRecord,
	PromotionRecordSchema,
	PromotionState,
	ReasonRecordSchema,
} from "@hobo/cd-core";
import type { PipelineGraph } from "@hobo/mcp";
import type { CdDeployHost } from "../../src/cd-deploy.js";
import { type NamedFlags, parsedInput } from "./parsed-input.js";

export type Call = Readonly<{
	module: string;
	method: string;
	args: readonly unknown[];
}>;

const LIST_METHODS = new Set([
	"proposals",
	"candidates",
	"list",
	"sets",
	"qualifications",
	"bypasses",
	"compliance",
	"conflicts",
	"remediations",
	"history",
	"available",
	"autoPromotionHolds",
	"listPreviews",
	"camps",
]);

type Stubs = Record<string, Record<string, (...args: unknown[]) => unknown>>;

export function fakeCd(
	stubs: Stubs = {},
	calls: Call[] = [],
): CdDeployHost["cd"] {
	const modules = new Map<string, unknown>();
	const moduleOf = (name: string) => {
		const existing = modules.get(name);
		if (existing) return existing;
		const proxy = new Proxy(
			{},
			{
				get(_t, method) {
					if (method === "then" || typeof method !== "string") return undefined;
					if (name === "telemetry" && method === "health")
						return () => ({ ok: true, checks: [] });
					return async (...args: unknown[]) => {
						calls.push({ module: name, method, args });
						const stub = stubs[name]?.[method];
						if (stub) return stub(...args);
						return LIST_METHODS.has(method) ? [] : undefined;
					};
				},
			},
		);
		modules.set(name, proxy);
		return proxy;
	};
	return new Proxy(
		{},
		{
			get(_t, property) {
				if (typeof property !== "string" || property === "then")
					return undefined;
				if (property === "deltas") return moduleOf("desired");
				return moduleOf(property);
			},
		},
	) as CdDeployHost["cd"];
}

export const ctx: CdContext = {
	tenant: "t1",
	principal: { kind: "user", id: "alice" },
	now: () => Date.UTC(2026, 10, 12),
};

export function host(
	cd: CdDeployHost["cd"],
	over: Partial<CdDeployHost> = {},
): CdDeployHost {
	return { cd, ctx, cwd: "/tmp", simulated: false, ...over };
}

export const BUILD: BuildRecord = create(BuildRecordSchema, {
	schemaVersion: "hobo.cd.build/v1",
	buildId: `sha256:${"f".repeat(64)}`,
	alias: "brave-otter",
	manifest: { bindle: "web", declarationHash: `sha256:${"d".repeat(64)}` },
});

export function promotion(
	over: Partial<Omit<PromotionRecord, "$typeName" | "$unknown">> = {},
): PromotionRecord {
	return create(PromotionRecordSchema, {
		promotionId: "prm-1",
		buildId: BUILD.buildId,
		targetCampIds: ["yard/prod"],
		state: PromotionState.QUEUED,
		...over,
	});
}

export function refusal(code: string, remediation: string) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: `${code} happened`,
				remediation,
			}),
		],
	};
}

export function runInput(args: string[], flags: NamedFlags = {}, verb = "cd") {
	return {
		...parsedInput(verb, args, flags),
		context: {
			cwd: "/tmp",
			projectDir: "/tmp",
			identity: null,
			clients: { readApi: "", runtime: "" },
		},
		emitProgress: () => {},
	} as never;
}

const NO_DELIVERY = {
	candidates: [],
	exemptions: [],
	approvals: [],
	moving: [],
	finished: [],
	verifications: [],
};

export const FLEET_GRAPH: PipelineGraph = {
	pipeline: "web",
	nodes: [
		{
			name: "preview",
			fromSources: ["ci"],
			fromNodes: [],
			originSlots: [
				{
					name: "release",
					fromSources: ["ci"],
					autoPromotion: "AUTO_PROMOTION_NEWEST",
				},
			],
			holds: [
				{
					slot: "release",
					pipeline: "web",
					node: "preview",
					buildId: "pinned",
					heldAtMs: 5,
				},
			],
			availability: "AVAILABILITY_ALL",
			available: [
				{
					pipeline: "web",
					node: "preview",
					buildId: BUILD.buildId,
					via: ["ci"],
				},
			],
			camps: [{ campId: "preview-a" }],
			delivery: NO_DELIVERY,
		},
		{
			name: "fleet",
			fromSources: [],
			fromNodes: ["preview"],
			originSlots: [],
			holds: [],
			autoPromotion: "AUTO_PROMOTION_DISABLED",
			available: [],
			camps: [
				{ campId: "eu/web-1", buildId: BUILD.buildId, setId: "set-1" },
				{ campId: "us/web-1" },
			],
			placement: "web-fleet",
			decisionId: "decision-1",
			qualified: { campIds: ["eu/web-1"], buildId: BUILD.buildId },
			delivery: NO_DELIVERY,
		},
	],
	proposals: [],
};

export function fleetGraphCd(
	calls: Call[] = [],
	fanout: Stubs[string] = {},
	placement: Stubs[string] = {},
): CdDeployHost["cd"] {
	const pipeline = create(PipelineRecordSchema, {
		name: "web",
		nodes: [
			{
				name: "preview",
				campIds: ["preview-a"],
				fromSources: ["ci"],
				availability: Availability.ALL,
				originSlots: [
					{
						name: "release",
						fromSources: ["ci"],
						autoPromotion: AutoPromotion.NEWEST,
					},
				],
			},
			{
				name: "fleet",
				placement: "web-fleet",
				fromNodes: ["preview"],
				autoPromotion: AutoPromotion.DISABLED,
			},
		],
	});
	const hold = { node: "preview", slot: "release", heldAtMs: 5 };
	return fakeCd(
		{
			pipelines: {
				get: (name) => (name === "web" ? pipeline : undefined),
				available: (input) =>
					(input as { node: string }).node === "preview"
						? [
								{
									pipeline: "web",
									node: "preview",
									buildId: BUILD.buildId,
									via: ["ci"],
									availableAt: "",
								},
							]
						: [],
				autoPromotionHolds: () => [
					{ ...hold, pipeline: "web", buildId: "pinned" },
					{ ...hold, pipeline: "unrelated", buildId: "private" },
				],
			},
			fanout: {
				qualified: () => ({
					decision: {
						decisionId: "decision-1",
						groups: [{ campIds: ["us/web-1"] }, { campIds: ["eu/web-1"] }],
					},
					qualifiedCampIds: ["eu/web-1"],
					stableBuildId: BUILD.buildId,
				}),
				...fanout,
			},
			placement,
			desired: {
				current: (campId) =>
					campId === "eu/web-1"
						? { buildId: BUILD.buildId, setId: "set-1" }
						: undefined,
			},
		},
		calls,
	);
}
