import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { camp } from "@hobo/camps";
import { allowDecision, parseApplyResult, parseTenantId } from "@hobo/core";
import { junction } from "@hobo/junctions";
import { synthesizeRoutingPlan } from "@hobo/stations";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { empty } from "effect/Layer";

const file = (name) => new URL(`./${name}`, import.meta.url);
const load = (name) =>
	existsSync(file(name))
		? JSON.parse(readFileSync(file(name), "utf8"))
		: undefined;
const save = (name, value) => writeFileSync(file(name), JSON.stringify(value));

const campName = load("camp.json") ?? "staging";
const tenantId = parseTenantId("acme");
const service = "checkout";
const stationId = "ops";
const productId = "local.container/v1";

const scope = (name) =>
	registerProviderYard(
		yard(name, {
			provider: "local",
			regions: ["local"],
			camps: [camp(campName)],
			bindings: [
				{
					profile: "runtime.container/v1",
					productId,
					properties: { resource: name },
				},
			],
		}),
		{
			providers: () => empty,
			mappings: {
				container: {
					build() {
						throw new Error("Unexpected build.");
					},
				},
			},
		},
	);
const edge = scope("edge");
const yards = [edge, scope("other")];

const backends = ["revision-1", "revision-2"].map((id) => ({
	id,
	service,
	healthy: true,
}));
const topology = { service, tenantId, stationId, backends };
const policyDecision = allowDecision("test", {
	subject: { identity: "station", tenantId, tags: [] },
	action: "routing.plan",
	resource: { kind: "service", id: service, tenantId },
});

function active() {
	const saved = load("route.json");
	if (saved) return saved;
	const initial = synthesizeRoutingPlan({
		topology: {
			...topology,
			backends: [{ id: "revision-1", service, healthy: true, weight: 100 }],
		},
		policyDecision,
		now: new Date(0).toISOString(),
		planId: "initial",
		weightStrategy: "static",
	});
	if (initial.kind !== "plan") throw new Error("No incumbent.");
	return initial.plan;
}

const now = () => load("clock.json") ?? Date.now();

const port = {
	provider: "simple",
	async apply(plan) {
		const percent =
			plan.backends.find(({ id }) => id === "revision-2")?.weight ?? 0;
		save("route.json", plan);
		appendFileSync(
			file("shifts.jsonl"),
			`${JSON.stringify({ atMs: now(), percent, planId: plan.planId })}\n`,
		);
		if (percent === 0 && existsSync(file("lose-acknowledgement")))
			await new Promise(() => setInterval(() => {}, 1000));
		return parseApplyResult({
			planId: plan.planId,
			provider: "simple",
			realized: "full",
			appliedRules: 1,
			notes: [],
			capabilities: ["weighted-backends"],
		});
	},
	async status(planId) {
		const current = active().planId === planId;
		return {
			planId,
			active: current,
			realized: current ? "full" : "none",
			notes: [],
		};
	},
};

const healthy = async ({ backendId, plan }) => ({
	healthy: true,
	observedAt: new Date(now()).toISOString(),
	backendId,
	planId: plan.planId,
	observationId: plan.planId,
});

export const station = defineStation(stationId, {
	yards,
	isolation: { tenant: tenantId },
});
export const junctions = [junction("link", { yards })];
export const deliveries = [
	{
		yard: edge,
		productId,
		mode: "prebuilt",
		kinds: ["oci"],
		prepare({ app, artifactDigest }) {
			const physicalId = `revision-${app.spec.version}`;
			return {
				observe: async () => load(`${physicalId}.json`),
				apply: async () => {
					save(`${physicalId}.json`, {
						physicalId,
						artifactDigest,
						ready: true,
					});
					return physicalId;
				},
			};
		},
	},
];
export const traffic = [
	{
		id: "revision-service",
		yard: edge,
		provider: "simple",
		resource: "application",
		offerings: ["lb.weighted"],
		routing: async ({ candidate, stable }) => {
			const { createHash } = await import("node:crypto");
			const resolve = (hash) =>
				backends.find(
					({ id }) =>
						`sha256:${createHash("sha256").update(id).digest("hex")}` === hash,
				)?.id;
			return {
				port,
				topology,
				policyDecision,
				incumbentPlan: active(),
				consecutiveFailuresToRollback: 1,
				offerings: ["lb.weighted"],
				precondition: {
					validation: { status: "validated", changeId: candidate.setId },
				},
				stableBackendId: resolve(stable.physicalIdHash),
				candidateBackendId: resolve(candidate.physicalIdHash),
				beforeApply: async () => {},
				healthGate: async (input) => {
					if (existsSync(file("unknown-gate")))
						throw new Error("No health sample.");
					return {
						...(await healthy(input)),
						healthy: !existsSync(file("fail-gate")),
					};
				},
				restorationHealthGate: healthy,
			};
		},
	},
];
export const canaryTrials = load("trial.json") ?? [];
export const releaseWatches = load("watches.json") ?? [];
