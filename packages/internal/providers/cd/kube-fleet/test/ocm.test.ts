import { ReconcileStatus } from "@hobo/cd-core";
import type { JsonObject } from "@hobo/core";
import { afterEach, describe, expect, it } from "vitest";
import { ocmRealizer } from "../src/index.js";
import { isJsonObject, stringAt } from "../src/json.js";
import { workloadReady } from "../src/ocm/realizer.js";
import {
	annotationsOf,
	credentials,
	ctx,
	deployment,
	metaOf,
	nameOf,
	ocmConfig,
	type ResourceSpec,
	realizeInput,
	volume,
} from "./fixtures.js";
import {
	loadKubeFleetPact,
	type PactHub,
	pactHub,
	pactReplays,
} from "./support/pact-world.js";

type Spec = JsonObject & {
	workload: { manifests: JsonObject[] };
	deleteOption: JsonObject;
	manifestConfigs?: JsonObject[];
};

function specOf(work: JsonObject): Spec {
	// SAFETY: test reads the ManifestWork spec the realizer wrote.
	return work.spec as Spec;
}

const replays = pactReplays();
afterEach(() => replays.assertHonoured());

const WORKS = "/apis/work.open-cluster-management.io/v1/namespaces";

function setup(
	departure = "DEPARTURE_ACTION_ORPHAN_DATA",
	camps: Readonly<Record<string, string>> = { "camp-a": "cluster-a" },
	fields: readonly string[] = [],
) {
	const hub = pactHub("cd_kube_fleet_ocm", replays);
	const realizer = ocmRealizer({
		config: ocmConfig(camps, departure),
		http: hub.http,
		credentials: credentials(),
		observeFields: async () => fields,
	});
	return { hub, realizer };
}

async function convergeTwice(
	hub: PactHub,
	realizer: ReturnType<typeof ocmRealizer>,
	states: readonly [pending: string, applied: string],
	campId: string,
	resources: readonly ResourceSpec[],
	options: Parameters<typeof realizeInput>[2] = {},
) {
	hub.enter(states[0]);
	await realizer.converge(realizeInput(campId, resources, options), ctx);
	hub.enter(states[1]);
	return realizer.converge(realizeInput(campId, resources, options), ctx);
}

function sent(hub: PactHub, method: string, path = ""): JsonObject[] {
	return hub
		.calls()
		.filter((call) => call.method === method && call.path.startsWith(path))
		.map((call) => call.body)
		.filter(isJsonObject);
}

const createdWorks = (hub: PactHub, cluster = ""): JsonObject[] =>
	sent(hub, "POST", cluster === "" ? WORKS : `${WORKS}/${cluster}/`);

const deletedPaths = (hub: PactHub): string[] =>
	hub
		.calls()
		.filter((call) => call.method === "DELETE")
		.map((call) => call.path);

const WEB = "ocm camp-a web: nothing applied";
const WEB_APPLIED = "ocm camp-a web: applied and Available";

describe("ocmRealizer", () => {
	it("§10 HoBo fan-out over OCM-backed Camps: N single-cluster ManifestWorks, never a ManifestWorkReplicaSet", async () => {
		const camps = Object.fromEntries(
			Array.from({ length: 6 }, (_, i) => [`store-${i}`, `cluster-${i}`]),
		);
		const { hub, realizer } = setup("DEPARTURE_ACTION_ORPHAN_DATA", camps);
		const resources = [deployment("web", "registry.example/web@sha256:aaaa")];
		hub.enter("ocm six Camps: nothing applied");
		for (const campId of Object.keys(camps))
			await realizer.converge(realizeInput(campId, resources), ctx);
		hub.enter("ocm six Camps: every work applied and Available");
		for (const campId of Object.keys(camps)) {
			const record = await realizer.converge(
				realizeInput(campId, resources),
				ctx,
			);
			expect(record.status).toBe(ReconcileStatus.CONVERGED);
		}
		expect(createdWorks(hub)).toHaveLength(6);
		for (const [i, [campId, cluster]] of Object.entries(camps).entries()) {
			const inCluster = createdWorks(hub, cluster);
			expect(inCluster, `cluster-${i}`).toHaveLength(1);
			expect(nameOf(inCluster[0])).toMatch(
				new RegExp(`^hobo-${campId}-[0-9a-f]{8}$`, "u"),
			);
			expect(annotationsOf(inCluster[0])["hobo.dev/camp-id"]).toBe(campId);
			expect(specOf(inCluster[0] ?? {}).workload.manifests).toHaveLength(1);
		}
		const paths = hub.calls().map((call) => call.path);
		expect(
			paths.some((p) =>
				/manifestworkreplicasets|placements|placementdecisions/u.test(p),
			),
		).toBe(false);
		expect(
			paths.every((p) =>
				p.startsWith(
					"/apis/work.open-cluster-management.io/v1/namespaces/cluster-",
				),
			),
		).toBe(true);
	});

	it("names the work hobo-<camp>-<setdigest8> in the Camp's cluster namespace", async () => {
		const { hub, realizer } = setup();
		const input = realizeInput("camp-a", [
			deployment("web", "img@sha256:aaaa"),
		]);
		hub.enter(WEB);
		await realizer.converge(input, ctx);
		const [work] = createdWorks(hub, "cluster-a");
		expect(nameOf(work)).toBe(
			`hobo-camp-a-${input.desired.contentHash.slice(7, 15)}`,
		);
		expect(stringAt(metaOf(work), "namespace")).toBe("cluster-a");
	});

	it("generates feedback rules from observe_fields and reports the fed-back attributes", async () => {
		const { hub, realizer } = setup(
			"DEPARTURE_ACTION_ORPHAN_DATA",
			{ "camp-a": "cluster-a" },
			["status.observedGeneration", "spec.replicas"],
		);
		const record = await convergeTwice(
			hub,
			realizer,
			[
				"ocm camp-a web with observe_fields: nothing applied",
				"ocm camp-a web with observe_fields: applied with status feedback",
			],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		const [work] = createdWorks(hub, "cluster-a");
		const configs = specOf(work ?? {}).manifestConfigs ?? [];
		expect(configs).toEqual([
			{
				resourceIdentifier: {
					group: "apps",
					resource: "deployments",
					namespace: "shop",
					name: "web",
				},
				feedbackRules: [
					{ type: "WellKnownStatus" },
					{
						type: "JSONPaths",
						jsonPaths: [
							{
								name: "status.observedGeneration",
								path: ".observedGeneration",
							},
						],
					},
				],
			},
		]);
		expect(record.status).toBe(ReconcileStatus.CONVERGED);
		expect(record.resources[0]?.attributes).toEqual({
			"status.observedGeneration": "1",
		});
		expect(record.reasons.map((r) => [r.code, r.message])).toEqual([
			[
				"kube-attribute-unobservable",
				"spec.replicas is not a status field; OCM cannot feed it back",
			],
		]);
	});

	it.each([
		[
			"DEPARTURE_ACTION_DELETE",
			"ocm camp-a web and db under DELETE: nothing applied",
			{ propagationPolicy: "Foreground" },
		],
		[
			"DEPARTURE_ACTION_ORPHAN",
			"ocm camp-a web and db under ORPHAN: nothing applied",
			{ propagationPolicy: "Orphan" },
		],
		[
			"DEPARTURE_ACTION_ORPHAN_DATA",
			"ocm camp-a web and db under ORPHAN_DATA: nothing applied",
			{
				propagationPolicy: "SelectivelyOrphan",
				selectivelyOrphans: {
					orphaningRules: [
						{
							group: "",
							resource: "persistentvolumeclaims",
							namespace: "shop",
							name: "db",
						},
					],
				},
			},
		],
	])(
		"maps %s to the ManifestWork deleteOption",
		async (action, state, option) => {
			const { hub, realizer } = setup(action);
			hub.enter(state);
			await realizer.converge(
				realizeInput("camp-a", [
					deployment("web", "img@sha256:aaaa"),
					volume("db"),
				]),
				ctx,
			);
			expect(
				specOf(createdWorks(hub, "cluster-a")[0] ?? {}).deleteOption,
			).toEqual(option);
		},
	);

	it("replaces a Set make-before-break; ORPHAN_DATA removes compute and keeps the volume", async () => {
		const { hub, realizer } = setup();
		const v1 = [
			deployment("web", "img@sha256:aaaa"),
			deployment("worker", "img@sha256:cccc"),
			volume("db"),
		];
		const applied = await convergeTwice(
			hub,
			realizer,
			[
				"ocm camp-a web, worker and db: nothing applied",
				"ocm camp-a web, worker and db: applied, then web alone at bbbb",
			],
			"camp-a",
			v1,
		);
		expect(applied.status).toBe(ReconcileStatus.CONVERGED);
		const v2 = [deployment("web", "img@sha256:bbbb")];
		const pending = await realizer.converge(realizeInput("camp-a", v2), ctx);
		expect(pending.status).toBe(ReconcileStatus.CONVERGING);
		expect(createdWorks(hub, "cluster-a")).toHaveLength(2);
		expect(deletedPaths(hub)).toEqual([]);
		hub.enter("ocm camp-a web at bbbb: applied beside the superseded work");
		const between = await realizer.observe(realizeInput("camp-a", v2), ctx);
		expect(between.status).toBe(ReconcileStatus.CONVERGING);
		expect(between.reasons.map((r) => r.code)).toEqual([
			"ocm-superseded-work-pending",
		]);
		const done = await realizer.converge(realizeInput("camp-a", v2), ctx);
		expect(done.status).toBe(ReconcileStatus.CONVERGED);
		const [old, replacement] = createdWorks(hub, "cluster-a");
		expect(deletedPaths(hub)).toEqual([
			`${WORKS}/cluster-a/manifestworks/${nameOf(old)}`,
		]);
		expect(sent(hub, "PUT")).toEqual([]);
		expect(
			specOf(replacement ?? {}).workload.manifests.map(
				(m) => `${m.kind}/${nameOf(m)}`,
			),
		).toEqual(["Deployment/web"]);
		expect(specOf(old ?? {}).deleteOption).toEqual({
			propagationPolicy: "SelectivelyOrphan",
			selectivelyOrphans: {
				orphaningRules: [
					{
						group: "",
						resource: "persistentvolumeclaims",
						namespace: "shop",
						name: "db",
					},
				],
			},
		});
	});

	it("honours the reconciler's keep directive even under DELETE", async () => {
		const { hub, realizer } = setup("DEPARTURE_ACTION_DELETE");
		const v1 = [
			deployment("web", "img@sha256:aaaa"),
			deployment("worker", "img@sha256:cccc"),
		];
		await convergeTwice(
			hub,
			realizer,
			[
				"ocm camp-a web and worker under DELETE: nothing applied",
				"ocm camp-a web and worker under DELETE: applied, then web at three replicas keeping worker",
			],
			"camp-a",
			v1,
		);
		const v2 = [deployment("web", "img@sha256:aaaa", 3)];
		await convergeTwice(
			hub,
			realizer,
			[
				"ocm camp-a web and worker under DELETE: applied, then web at three replicas keeping worker",
				"ocm camp-a web at three replicas keeping worker: applied beside the superseded work",
			],
			"camp-a",
			v2,
			{ keep: ["worker"] },
		);
		const [old] = createdWorks(hub, "cluster-a");
		const oldPath = `${WORKS}/cluster-a/manifestworks/${nameOf(old)}`;
		expect(specOf(old ?? {}).deleteOption).toEqual({
			propagationPolicy: "Foreground",
		});
		expect(
			sent(hub, "PUT", oldPath).map((w) => specOf(w).deleteOption),
		).toEqual([
			{
				propagationPolicy: "SelectivelyOrphan",
				selectivelyOrphans: {
					orphaningRules: [
						{
							group: "apps",
							resource: "deployments",
							namespace: "shop",
							name: "worker",
						},
					],
				},
			},
		]);
		expect(deletedPaths(hub)).toEqual([oldPath]);
	});

	it("blocks with the agent's message when a manifest fails to apply", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(
			hub,
			realizer,
			[WEB, "ocm camp-a web: the agent could not apply web"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		expect(record.status).toBe(ReconcileStatus.BLOCKED);
		expect(record.reasons[0]?.code).toBe("ocm-work-apply-failed");
		expect(record.reasons[0]?.message).toContain("image not signed");
	});

	const NOT_READY = [
		"ocm camp-a web at three replicas: nothing applied",
		"ocm camp-a web at three replicas: applied with no ready replica",
	] as const;

	it("keeps converging while the workload reports fewer ready replicas than desired", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(hub, realizer, NOT_READY, "camp-a", [
			deployment("web", "img@sha256:aaaa", 3),
		]);
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.reasons.map((r) => r.code)).toEqual([
			"kube-workload-not-ready",
		]);
		expect(record.resources[0]?.healthy).toBe(false);
	});

	it("treats omitted readyReplicas as zero ready, never CONVERGED", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(hub, realizer, NOT_READY, "camp-a", [
			deployment("web", "img@sha256:aaaa", 3),
		]);
		const reported = loadKubeFleetPact("cd_kube_fleet_ocm", [NOT_READY[1]]);
		expect(
			JSON.stringify(reported.interactions.map((i) => i.response.body)),
		).not.toContain("ReadyReplicas");
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.resources[0]?.healthy).toBe(false);
	});

	it("never reports a workload with no status feedback as CONVERGED", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(
			hub,
			realizer,
			[WEB, "ocm camp-a web: applied without status feedback"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.reasons.map((r) => r.code)).toEqual(["ocm-feedback-missing"]);
		expect(record.resources[0]?.healthy).toBe(false);
	});

	it("uses the same physical id for a missing work as for an observed one", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		const observed = await convergeTwice(
			hub,
			realizer,
			[WEB, WEB_APPLIED],
			"camp-a",
			resources,
		);
		hub.enter("ocm camp-a web: the work was deleted on the hub");
		const drift = await realizer.observe(
			realizeInput("camp-a", resources),
			ctx,
		);
		expect(drift.resources[0]?.physicalId).toBe(
			observed.resources[0]?.physicalId,
		);
	});

	it("reads Job and Pod well-known feedback; missing values mean not ready", () => {
		expect(workloadReady("Job", { JobSucceeded: "true" })).toBe(true);
		expect(workloadReady("Job", { JobComplete: "true" })).toBe(true);
		expect(workloadReady("Job", { JobComplete: "false" })).toBe(false);
		expect(workloadReady("Job", {})).toBe(false);
		expect(
			workloadReady("Pod", { PodReady: "true", PodPhase: "Running" }),
		).toBe(true);
		expect(workloadReady("Pod", { PodPhase: "Running" })).toBe(false);
		expect(workloadReady("Deployment", { Replicas: "3" })).toBe(false);
		expect(workloadReady("Deployment", {})).toBe(false);
		expect(
			workloadReady("DaemonSet", {
				DesiredNumberScheduled: "2",
				NumberReady: "2",
			}),
		).toBe(true);
		expect(workloadReady("StatefulSet", { Replicas: "0" })).toBe(true);
		expect(workloadReady("ConfigMap", {})).toBe(true);
	});

	it("detects an out-of-band edit of the work as drift and repairs it on converge", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		await convergeTwice(hub, realizer, [WEB, WEB_APPLIED], "camp-a", resources);
		const [work] = createdWorks(hub, "cluster-a");
		expect(JSON.stringify(work)).toContain('"replicas":2');
		const edited = "ocm camp-a web: the work was edited to nine replicas";
		expect(
			JSON.stringify(
				loadKubeFleetPact("cd_kube_fleet_ocm", [edited]).interactions.map(
					(i) => i.response.body,
				),
			),
		).toContain('"replicas":9');
		hub.enter(edited);
		const drift = await realizer.observe(
			realizeInput("camp-a", resources),
			ctx,
		);
		expect(drift.status).toBe(ReconcileStatus.DRIFTED);
		expect(drift.reasons.map((r) => r.code)).toEqual(["ocm-work-modified"]);
		expect(drift.resources[0]?.driftKind).toBe("modified");
		const repaired = await convergeTwice(
			hub,
			realizer,
			[edited, "ocm camp-a web: the repaired work applied and Available"],
			"camp-a",
			resources,
		);
		expect(repaired.status).toBe(ReconcileStatus.CONVERGED);
		expect(
			sent(hub, "PUT").map((w) => JSON.stringify(specOf(w).workload)),
		).toEqual([JSON.stringify(specOf(work ?? {}).workload)]);
	});

	it("reports a work deleted on the hub as drift", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		await convergeTwice(hub, realizer, [WEB, WEB_APPLIED], "camp-a", resources);
		hub.enter("ocm camp-a web: the work was deleted on the hub");
		const drift = await realizer.observe(
			realizeInput("camp-a", resources),
			ctx,
		);
		expect(drift.status).toBe(ReconcileStatus.DRIFTED);
		expect(drift.reasons[0]?.code).toBe("ocm-work-missing");
	});

	it("re-stamps the fence after a lease change without changing the manifests", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		await convergeTwice(
			hub,
			realizer,
			[WEB, "ocm camp-a web: applied at fence 7, then a fence 8 pass"],
			"camp-a",
			resources,
			{ fence: 7n },
		);
		const [before] = createdWorks(hub, "cluster-a");
		const record = await realizer.converge(
			realizeInput("camp-a", resources, { fence: 8n }),
			ctx,
		);
		const [after] = sent(hub, "PUT");
		expect(annotationsOf(after)["hobo.dev/fence"]).toBe("8");
		expect(specOf(after ?? {}).workload).toEqual(specOf(before ?? {}).workload);
		expect(record.status).toBe(ReconcileStatus.CONVERGED);
	});
});
