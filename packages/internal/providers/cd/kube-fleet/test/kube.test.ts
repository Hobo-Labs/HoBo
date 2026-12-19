// The Kubernetes API client (credentials, error mapping, watch parsing) and
// the plan-resource → object parse boundary.

import { create } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core";
import type { PactDocument } from "@hobo/testing-contract-harness";
import type { ChaosInjection } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { parseKubeHub } from "../src/config.js";
import { HubKind, KubeAuth, KubeHubRecordSchema } from "../src/index.js";
import { isJsonObject } from "../src/json.js";
import { bearerFrom, createKubeApi, credentialScope } from "../src/kube/api.js";
import { campSlug, renderObjects } from "../src/kube/objects.js";
import {
	credentials,
	deployment,
	HUB_TOKEN,
	now,
	resolvedSet,
	volume,
} from "./fixtures.js";
import {
	type KubeFleetPact,
	loadKubeFleetPact,
	pactReplays,
} from "./support/pact-world.js";

const kubeHub = (auth = KubeAuth.BEARER) =>
	parseKubeHub(
		create(KubeHubRecordSchema, {
			schemaVersion: "hobo.cd-kube-fleet.hub/v1",
			name: "hub-a",
			kind: HubKind.OCM,
			apiBaseUrl: "https://hub.example:6443",
			credentialRef: "secret://kube/hub-a",
			auth,
		}),
	);

const replays = pactReplays();
afterEach(() => replays.assertHonoured());

const TEMPLATE = "/apis/apps/v1/namespaces/shop/deployments/web";
const PROFILES =
	"/apis/multicluster.x-k8s.io/v1alpha1/namespaces/fleet-system/clusterprofiles";

function replay(
	name: KubeFleetPact,
	state: string,
	faults: readonly ChaosInjection[] = [],
) {
	const pact = loadKubeFleetPact(name, [state]);
	const opened = replays.open(pact, { faults });
	const api = createKubeApi({
		hub: kubeHub(),
		http: opened.http,
		credentials: credentials(),
		now,
	});
	return { ...opened, api, pact };
}

function recordedBody(pact: PactDocument, method: string): JsonObject {
	const body = pact.interactions.find((i) => i.request.method === method)
		?.request.body;
	if (!isJsonObject(body)) throw new Error(`no recorded ${method} body`);
	return body;
}

function answering(status: number, body: string) {
	return createKubeApi({
		hub: kubeHub(),
		http: async () => ({ status, headers: {}, body }),
		credentials: credentials(),
		now,
	});
}

const watchFrom = (resourceVersion: string) => ({
	resourceVersion,
	allowWatchBookmarks: "true",
	timeoutSeconds: "50",
});

describe("Kubernetes API client", () => {
	it("sends the resolved bearer token in the Authorization header only, with bounded time and size", async () => {
		const creds = credentials();
		const { chaos, world } = replays.open(
			loadKubeFleetPact("cd_kube_fleet_karmada", ["converged"]),
		);
		const api = createKubeApi({
			hub: kubeHub(),
			http: chaos.transport,
			credentials: creds,
			now,
		});
		expect(await api.get(TEMPLATE)).toMatchObject({ kind: "Deployment" });
		const [sent] = chaos.calls;
		expect(sent?.headers.authorization).toBe(`Bearer ${HUB_TOKEN}`);
		expect(sent?.url).toBe(`https://hub.example:6443${TEMPLATE}`);
		expect(sent?.timeoutMs).toBe(15_000);
		expect(sent?.maxResponseBytes).toBeGreaterThan(0);
		expect(world.calls).toHaveLength(1);
		expect(creds.calls).toEqual([["secret://kube/hub-a", "kube-api:hub-a"]]);
	});

	it("asks the host for an exec credential under the exec scope", () => {
		expect(credentialScope(kubeHub(KubeAuth.EXEC))).toBe("kube-exec:hub-a");
	});

	it.each([
		[{ token: "" }, "kube-credential-missing"],
		[
			{ clientCertificateData: "x", clientKeyData: "y" },
			"kube-credential-unsupported",
		],
		[
			{ token: "t", expirationTimestamp: "2026-11-12T09:59:59Z" },
			"kube-credential-expired",
		],
		[
			{ token: "t", expirationTimestamp: "not-a-date" },
			"kube-credential-expired",
		],
	])("refuses credential %j with %s", (resolved, code) => {
		expect(() => bearerFrom(resolved, "ref", now())).toThrow(
			expect.objectContaining({ code }),
		);
	});

	it("accepts an exec credential that has not expired", () => {
		expect(
			bearerFrom(
				{ token: "t", expirationTimestamp: "2026-11-12T11:00:00Z" },
				"ref",
				now(),
			),
		).toBe("t");
	});

	it.each([
		[401, "token-refused", "kube-auth-failed"],
		[403, "list-forbidden", "kube-auth-failed"],
	])("maps the recorded HTTP %i (%s) to %s", async (status, state, code) => {
		const { api } = replay("cd_kube_fleet_cluster_profiles", state);
		await expect(api.list(PROFILES, { limit: "500" })).rejects.toMatchObject({
			code,
			status,
		});
	});

	it("maps the recorded 409 AlreadyExists of a create to kube-conflict", async () => {
		const { api, pact } = replay("cd_kube_fleet_karmada", "template-exists");
		await expect(
			api.create(
				"/apis/apps/v1/namespaces/shop/deployments",
				recordedBody(pact, "POST"),
			),
		).rejects.toMatchObject({ code: "kube-conflict", status: 409 });
	});

	it.each([
		["rate-limited", 429],
		["server-error", 500],
	] as const)(
		"maps a %s answer (HTTP %i) to kube-unavailable",
		async (fault, status) => {
			const { api } = replay("cd_kube_fleet_karmada", "converged", [
				{ at: 0, fault },
			]);
			await expect(api.get(TEMPLATE)).rejects.toMatchObject({
				code: "kube-unavailable",
				status,
			});
		},
	);

	it("maps an HTTP 422 Invalid to kube-response-invalid with the server message", async () => {
		await expect(
			answering(422, '{"message":"nope"}').create(
				"/api/v1/namespaces/a/configmaps",
				{},
			),
		).rejects.toMatchObject({
			code: "kube-response-invalid",
			status: 422,
			message: expect.stringContaining("(nope)"),
		});
	});

	it("maps a transport failure to kube-unavailable and a recorded 404 GET to undefined", async () => {
		const failing = replay("cd_kube_fleet_karmada", "converged", [
			{ at: 0, fault: "network-error" },
		]);
		await expect(failing.api.get(TEMPLATE)).rejects.toMatchObject({
			code: "kube-unavailable",
		});
		const absent = replay("cd_kube_fleet_karmada", "first-converge");
		expect(await absent.api.get(TEMPLATE)).toBeUndefined();
	});

	it("refuses a non-JSON body as kube-response-invalid", async () => {
		const { api, world } = replay("cd_kube_fleet_karmada", "converged", [
			{ at: 0, fault: "malformed-body" },
		]);
		await expect(api.get(TEMPLATE)).rejects.toMatchObject({
			code: "kube-response-invalid",
		});
		expect(world.calls).toHaveLength(1);
	});

	it("parses the recorded newline-delimited watch events and maps an expired resourceVersion to 410", async () => {
		const { api, chaos } = replay(
			"cd_kube_fleet_cluster_profiles",
			"watch-then-expire",
			[{ at: 2, fault: "malformed-body" }],
		);
		const parsed = await api.watch(PROFILES, watchFrom("48211"));
		expect(parsed.map((e) => e.type)).toEqual(["ADDED", "BOOKMARK", "DELETED"]);
		expect(chaos.calls[0]?.url).toContain("watch=1");
		expect(chaos.calls[0]?.timeoutMs).toBe(60_000);
		await expect(api.watch(PROFILES, watchFrom("50003"))).rejects.toMatchObject(
			{ code: "kube-conflict", status: 410 },
		);
		await expect(api.watch(PROFILES, watchFrom("48211"))).rejects.toMatchObject(
			{ code: "kube-response-invalid" },
		);
	});

	it("refuses a watch event of an unknown type", async () => {
		await expect(
			answering(200, '{"type":"WHAT","object":{}}').watch("/x", {}),
		).rejects.toMatchObject({ code: "kube-response-invalid" });
	});
});

describe("plan resource → Kubernetes object", () => {
	it("renders manifests and product+spec resources, sorted by resource name, without server fields", () => {
		const resolved = resolvedSet("camp-a", [
			deployment("web", "img@sha256:aaaa"),
			volume("db"),
			{
				name: "cfg",
				productId: "configmap",
				params: { data: { LOG: "info" }, labels: { app: "web" } },
			},
		]);
		const objects = renderObjects(resolved, "default");
		expect(
			objects.map((o) => [
				o.resource,
				o.info.kind,
				o.namespace,
				o.name,
				o.data,
			]),
		).toEqual([
			["cfg", "ConfigMap", "default", "cfg", false],
			["db", "PersistentVolumeClaim", "shop", "db", true],
			["web", "Deployment", "shop", "web", false],
		]);
		expect(objects[0]?.body).toEqual({
			apiVersion: "v1",
			kind: "ConfigMap",
			metadata: { name: "cfg", labels: { app: "web" }, namespace: "default" },
			data: { LOG: "info" },
		});
	});

	it("keeps a label named __proto__ as data", () => {
		const resolved = resolvedSet("camp-a", [
			{
				name: "cfg",
				productId: "configmap",
				params: {
					data: { LOG: "info" },
					labels: JSON.parse('{"__proto__":"web"}'),
				},
			},
		]);
		const [object] = renderObjects(resolved, "default");
		expect(JSON.stringify(object?.body)).toContain(
			'"labels":{"__proto__":"web"}',
		);
	});

	it("strips status and server-managed metadata from a manifest", () => {
		const resolved = resolvedSet("camp-a", [
			{
				name: "svc",
				params: {
					manifest: {
						apiVersion: "v1",
						kind: "Service",
						metadata: {
							name: "svc",
							namespace: "shop",
							uid: "u",
							resourceVersion: "1",
						},
						spec: { ports: [] },
						status: { loadBalancer: {} },
					},
				},
			},
		]);
		expect(renderObjects(resolved, "default")[0]?.body).toEqual({
			apiVersion: "v1",
			kind: "Service",
			metadata: { name: "svc", namespace: "shop" },
			spec: { ports: [] },
		});
	});

	it("keeps a manifest metadata key named __proto__ as data", () => {
		const metadata = JSON.parse(
			'{"name":"svc","namespace":"shop","__proto__":{"team":"shop"}}',
		);
		const resolved = resolvedSet("camp-a", [
			{
				name: "svc",
				params: {
					manifest: {
						apiVersion: "v1",
						kind: "Service",
						metadata,
						spec: { ports: [] },
					},
				},
			},
		]);
		const rendered = renderObjects(resolved, "default")[0]?.body.metadata;
		expect(Object.keys(rendered ?? {})).toContain("__proto__");
		expect(JSON.parse(JSON.stringify(rendered))).toEqual(metadata);
	});

	it.each([
		[
			{
				name: "s",
				params: {
					manifest: {
						apiVersion: "v1",
						kind: "Secret",
						metadata: { name: "s" },
					},
				},
			},
			"kube-secret-refused",
		],
		[
			{
				name: "x",
				params: {
					manifest: {
						apiVersion: "example.com/v1",
						kind: "Widget",
						metadata: { name: "x" },
					},
				},
			},
			"kube-kind-unknown",
		],
		[{ name: "y", params: {} }, "kube-object-unrenderable"],
		[
			{ name: "z", params: { manifest: { kind: "Service" } } },
			"kube-object-unrenderable",
		],
		[
			{ name: "Bad_Name", productId: "service", params: { spec: {} } },
			"kube-name-invalid",
		],
		[
			{
				name: "n",
				productId: "service",
				params: { spec: {}, namespace: "Not_DNS" },
			},
			"kube-name-invalid",
		],
	])("refuses %j with %s", (resource, code) => {
		expect(() =>
			renderObjects(resolvedSet("camp-a", [resource]), "default"),
		).toThrow(expect.objectContaining({ code }));
	});

	it("renders an unknown kind when its plural and scope are declared", () => {
		const resolved = resolvedSet("camp-a", [
			{
				name: "w",
				params: {
					resource: "widgets",
					namespaced: true,
					manifest: {
						apiVersion: "example.com/v1",
						kind: "Widget",
						metadata: { name: "w" },
					},
				},
			},
		]);
		expect(renderObjects(resolved, "apps")[0]?.info).toEqual({
			group: "example.com",
			version: "v1",
			kind: "Widget",
			resource: "widgets",
			namespaced: true,
		});
	});

	it("refuses two plan resources that render to the same object", () => {
		const resolved = resolvedSet("camp-a", [
			deployment("web", "a@sha256:1"),
			{ ...deployment("web", "a@sha256:2"), name: "web2" },
		]);
		expect(() => renderObjects(resolved, "default")).toThrow(
			expect.objectContaining({ code: "kube-object-unrenderable" }),
		);
	});

	it("slugs Camp ids into distinct DNS-1123 labels", () => {
		expect(campSlug("camp-a")).toBe("camp-a");
		const a = campSlug("Store/Paris:01");
		const b = campSlug("store-paris-01");
		expect(a).toMatch(/^store-paris-01-[0-9a-f]{6}$/u);
		expect(b).toBe("store-paris-01");
		expect(campSlug("x".repeat(80)).length).toBeLessThanOrEqual(40);
		expect(campSlug("///")).toMatch(/^c-[0-9a-f]{6}$/u);
	});
});
