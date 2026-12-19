import { ReconcileStatus } from "@hobo/cd-core";
import type { JsonObject } from "@hobo/core";
import { afterEach, describe, expect, it } from "vitest";
import { karmadaRealizer } from "../src/index.js";
import { isJsonObject, objectAt } from "../src/json.js";
import {
	credentials,
	ctx,
	deployment,
	karmadaConfig,
	nameOf,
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

const replays = pactReplays();
afterEach(() => replays.assertHonoured());

const POLICIES =
	"/apis/policy.karmada.io/v1alpha1/namespaces/shop/propagationpolicies";
const WEB = "karmada camp-a web: nothing applied";
const WEB_BOUND = "karmada camp-a web: bound and Healthy on member-a";

function setup(
	departure = "DEPARTURE_ACTION_ORPHAN_DATA",
	fields: readonly string[] = [],
) {
	const hub = pactHub("cd_kube_fleet_karmada", replays);
	const realizer = karmadaRealizer({
		config: karmadaConfig(
			{ "camp-a": "member-a", "camp-b": "member-b" },
			departure,
		),
		http: hub.http,
		credentials: credentials(),
		observeFields: async () => fields,
	});
	return { hub, realizer };
}

async function convergeTwice(
	hub: PactHub,
	realizer: ReturnType<typeof karmadaRealizer>,
	states: readonly [pending: string, bound: string],
	campId: string,
	resources: readonly ResourceSpec[],
	options: Parameters<typeof realizeInput>[2] = {},
) {
	hub.enter(states[0]);
	await realizer.converge(realizeInput(campId, resources, options), ctx);
	hub.enter(states[1]);
	return realizer.converge(realizeInput(campId, resources, options), ctx);
}

function specOf(object: JsonObject | undefined): JsonObject {
	return objectAt(object, "spec");
}

const createdPolicies = (hub: PactHub): JsonObject[] =>
	hub
		.calls()
		.filter((call) => call.method === "POST" && call.path === POLICIES)
		.map((call) => call.body)
		.filter(isJsonObject);

const deletedPaths = (hub: PactHub): string[] =>
	hub
		.calls()
		.filter((call) => call.method === "DELETE")
		.map((call) => call.path);

describe("karmadaRealizer", () => {
	it("pins the output to exactly one member cluster (Duplicated, no OverridePolicy, no failover)", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(
			hub,
			realizer,
			[WEB, WEB_BOUND],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGED);
		const [policy] = createdPolicies(hub);
		expect(createdPolicies(hub)).toHaveLength(1);
		expect(specOf(policy)).toEqual({
			resourceSelectors: [
				{
					apiVersion: "apps/v1",
					kind: "Deployment",
					namespace: "shop",
					name: "web",
				},
			],
			placement: {
				clusterAffinity: { clusterNames: ["member-a"] },
				replicaScheduling: { replicaSchedulingType: "Duplicated" },
			},
			preserveResourcesOnDeletion: false,
			conflictResolution: "Abort",
			propagateDeps: false,
		});
		const bindings = loadKubeFleetPact("cd_kube_fleet_karmada", [WEB_BOUND])
			.interactions.filter((i) => i.request.path.includes("/resourcebindings/"))
			.map((i) => i.response.body)
			.filter(isJsonObject);
		expect(bindings).toHaveLength(1);
		expect(specOf(bindings[0]).clusters).toEqual([{ name: "member-a" }]);
		const paths = hub.calls().map((call) => call.path);
		expect(
			paths.some((p) => /overridepolicies|clusterpropagationpolicies/u.test(p)),
		).toBe(false);
		expect(
			hub
				.mutatingCalls()
				.every(
					(call) =>
						!/failover|spreadConstraints|clusterTolerations/u.test(
							JSON.stringify(call.body ?? {}),
						),
				),
		).toBe(true);
	});

	it("blocks when a binding reaches any cluster other than the Camp's member", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(
			hub,
			realizer,
			[WEB, "karmada camp-a web: bound to member-a and member-z"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		expect(record.status).toBe(ReconcileStatus.BLOCKED);
		expect(record.reasons[0]?.code).toBe("karmada-pinning-violated");
		expect(record.reasons[0]?.message).toContain("member-z");
	});

	it("reports drift when the policy is re-targeted out of band", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		await convergeTwice(hub, realizer, [WEB, WEB_BOUND], "camp-a", resources);
		const [policy] = createdPolicies(hub);
		expect(JSON.stringify(policy)).toContain('"clusterNames":["member-a"]');
		const retargeted =
			"karmada camp-a web: the policy was re-targeted to member-x out of band";
		expect(
			JSON.stringify(
				loadKubeFleetPact("cd_kube_fleet_karmada", [
					retargeted,
				]).interactions.map((i) => i.response.body),
			),
		).toContain('"clusterNames":["member-a","member-x"]');
		hub.enter(retargeted);
		const observed = await realizer.observe(
			realizeInput("camp-a", resources),
			ctx,
		);
		expect(observed.status).toBe(ReconcileStatus.DRIFTED);
		expect(observed.reasons.map((r) => r.code)).toContain(
			"karmada-pinning-violated",
		);
	});

	it("refuses a template that belongs to another Camp, before any write", async () => {
		const { hub, realizer } = setup();
		await convergeTwice(
			hub,
			realizer,
			[
				"karmada camp-b web: nothing applied",
				"karmada camp-b web: bound, then converged for camp-a",
			],
			"camp-b",
			[deployment("web", "img@sha256:aaaa")],
		);
		const before = hub.mutatingCalls().length;
		const record = await realizer.converge(
			realizeInput("camp-a", [deployment("web", "img@sha256:aaaa")]),
			ctx,
		);
		expect(record.status).toBe(ReconcileStatus.BLOCKED);
		expect(record.reasons[0]?.code).toBe("karmada-template-conflict");
		expect(hub.mutatingCalls().length).toBe(before);
	});

	it("refuses cluster-scoped objects with a typed reason", async () => {
		const { hub, realizer } = setup();
		const ns = {
			name: "ns",
			params: {
				manifest: {
					apiVersion: "v1",
					kind: "Namespace",
					metadata: { name: "shop" },
				},
			},
		};
		const record = await realizer.converge(realizeInput("camp-a", [ns]), ctx);
		expect(record.status).toBe(ReconcileStatus.BLOCKED);
		expect(record.reasons[0]?.code).toBe("karmada-cluster-scoped-unsupported");
		expect(hub.calls()).toHaveLength(0);
	});

	it("ORPHAN_DATA: removed compute is deleted from the member, the removed volume is preserved", async () => {
		const { hub, realizer } = setup();
		const departed =
			"karmada camp-a web, worker and db: bound, then web alone at bbbb";
		await convergeTwice(
			hub,
			realizer,
			["karmada camp-a web, worker and db: nothing applied", departed],
			"camp-a",
			[
				deployment("web", "img@sha256:aaaa"),
				deployment("worker", "img@sha256:cccc"),
				volume("db"),
			],
		);
		const created = createdPolicies(hub);
		expect(created.map((p) => nameOf(p)).sort()).toEqual([
			"hobo-camp-a",
			"hobo-camp-a-data",
		]);
		const record = await convergeTwice(
			hub,
			realizer,
			[
				departed,
				"karmada camp-a web at bbbb: bound after worker and db departed",
			],
			"camp-a",
			[deployment("web", "img@sha256:bbbb")],
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGED);
		const dataPolicy = created.find((p) => nameOf(p) === "hobo-camp-a-data");
		expect(specOf(dataPolicy).preserveResourcesOnDeletion).toBe(true);
		expect(specOf(dataPolicy).resourceSelectors).toEqual([
			{
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				namespace: "shop",
				name: "db",
			},
		]);
		expect(deletedPaths(hub)).toEqual([
			"/apis/apps/v1/namespaces/shop/deployments/worker",
			"/api/v1/namespaces/shop/persistentvolumeclaims/db",
			`${POLICIES}/hobo-camp-a-data`,
		]);
	});

	it("leaves a kept template in place when its policy would not preserve it", async () => {
		const { hub, realizer } = setup("DEPARTURE_ACTION_ORPHAN_DATA");
		const keeping =
			"karmada camp-a web and worker: bound, then web alone keeping worker";
		await convergeTwice(
			hub,
			realizer,
			["karmada camp-a web and worker: nothing applied", keeping],
			"camp-a",
			[
				deployment("web", "img@sha256:aaaa"),
				deployment("worker", "img@sha256:cccc"),
			],
		);
		const record = await convergeTwice(
			hub,
			realizer,
			[keeping, "karmada camp-a web keeping worker: bound"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
			{ keep: ["worker"] },
		);
		expect(record.reasons.map((r) => r.code)).toContain(
			"karmada-keep-retained",
		);
		expect(deletedPaths(hub)).toEqual([]);
	});

	it("keeps converging while the member reports the resource unhealthy", async () => {
		const { hub, realizer } = setup();
		const record = await convergeTwice(
			hub,
			realizer,
			[WEB, "karmada camp-a web: bound and Unhealthy on member-a"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.reasons[0]?.code).toBe("karmada-member-unhealthy");
	});

	it("reads observe_fields from the member status and the template", async () => {
		const { hub, realizer } = setup("DEPARTURE_ACTION_ORPHAN_DATA", [
			"status.readyReplicas",
			"spec.replicas",
			"status.absent",
		]);
		const record = await convergeTwice(
			hub,
			realizer,
			[
				"karmada camp-a web at three replicas: nothing applied",
				"karmada camp-a web at three replicas: bound and Healthy",
			],
			"camp-a",
			[deployment("web", "img@sha256:aaaa", 3)],
		);
		expect(record.resources[0]?.attributes).toEqual({
			"status.readyReplicas": "3",
			"spec.replicas": "3",
		});
	});

	it("binds at the current template revision only: a stale binding keeps the Camp converging", async () => {
		const { hub, realizer } = setup();
		await convergeTwice(
			hub,
			realizer,
			[WEB, "karmada camp-a web: bound, then updated to bbbb"],
			"camp-a",
			[deployment("web", "img@sha256:aaaa")],
		);
		const record = await realizer.converge(
			realizeInput("camp-a", [deployment("web", "img@sha256:bbbb")]),
			ctx,
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.reasons[0]?.code).toBe("karmada-binding-pending");
	});

	it("treats a binding that records no template revision as not current", async () => {
		const { hub, realizer } = setup();
		const resources = [deployment("web", "img@sha256:aaaa")];
		await convergeTwice(hub, realizer, [WEB, WEB_BOUND], "camp-a", resources);
		const blanked =
			"karmada camp-a web: the binding records no template revision";
		const [binding] = loadKubeFleetPact("cd_kube_fleet_karmada", [blanked])
			.interactions.filter((i) => i.request.path.includes("/resourcebindings/"))
			.map((i) => i.response.body)
			.filter(isJsonObject);
		expect(objectAt(specOf(binding), "resource").resourceVersion).toBe("");
		hub.enter(blanked);
		const record = await realizer.observe(
			realizeInput("camp-a", resources),
			ctx,
		);
		expect(record.status).toBe(ReconcileStatus.CONVERGING);
		expect(record.reasons[0]?.code).toBe("karmada-binding-pending");
	});
});
