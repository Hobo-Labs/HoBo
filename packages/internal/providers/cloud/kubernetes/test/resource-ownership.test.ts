import { type HttpTransport, parseResolveRequest } from "@hobo/core";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { describeResourceOwnership } from "@hobo/testing-conformance/cloud";
import {
	KUBERNETES_SECRET_PRODUCT_ID,
	kubernetesResolverRegistry,
} from "../src/index.js";

function mergePatch(target: JsonValue, patch: JsonValue): JsonValue {
	if (!isJsonObject(patch)) return patch;
	const merged = new Map(Object.entries(isJsonObject(target) ? target : {}));
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) merged.delete(key);
		else merged.set(key, mergePatch(merged.get(key) ?? null, value));
	}
	return Object.fromEntries(merged);
}

function metadataOf(object: JsonObject): JsonObject {
	return isJsonObject(object.metadata) ? object.metadata : {};
}

class FakeApiserver {
	readonly objects = new Map<string, JsonObject>();

	readonly transport: HttpTransport = async (request) => {
		const path = new URL(request.url).pathname;
		const body = parseJsonObject(request.body ?? "{}");
		const live = this.objects.get(path);
		if (request.method === "POST") {
			const created = `${path}/${metadataOf(body).name}`;
			if (this.objects.has(created)) return answer(409, "AlreadyExists");
			this.objects.set(
				created,
				Object.fromEntries([
					...Object.entries(body),
					[
						"metadata",
						Object.fromEntries([
							...Object.entries(metadataOf(body)),
							["uid", `uid-of-${created}`],
						]),
					],
				]),
			);
			return answer(201, this.objects.get(created) ?? {});
		}
		if (live === undefined) return answer(404, "NotFound");
		const wanted =
			request.method === "DELETE" ? body.preconditions : body.metadata;
		if (
			request.method !== "GET" &&
			(!isJsonObject(wanted) || wanted.uid !== metadataOf(live).uid)
		)
			return answer(409, "Conflict");
		if (request.method === "DELETE") this.objects.delete(path);
		if (request.method === "PATCH") {
			const patched = mergePatch(live, body);
			if (isJsonObject(patched)) this.objects.set(path, patched);
		}
		return answer(200, this.objects.get(path) ?? {});
	};

	seedForeign(path: string): void {
		this.objects.set(path, {
			metadata: { name: "api", uid: "customer-uid" },
			spec: { customer: true },
			data: {},
		});
	}
}

function answer(status: number, body: JsonObject | string) {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(
			isJsonObject(body) ? body : { kind: "Status", reason: body },
		),
	};
}

const registry = kubernetesResolverRegistry({
	apiServerUrl: "https://cluster.example:6443",
	resolveCredential: async () => "projected-service-account-token",
	resolveSecretData: async () => ({ value: "fixture" }),
});

const COLLECTIONS: ReadonlyMap<string, string> = new Map([
	["kubernetes.cronjob/v1", "/apis/batch/v1/namespaces/shop/cronjobs"],
	["kubernetes.daemonset/v1", "/apis/apps/v1/namespaces/shop/daemonsets"],
	["kubernetes.deployment/v1", "/apis/apps/v1/namespaces/shop/deployments"],
	[
		"kubernetes.ingress/v1",
		"/apis/networking.k8s.io/v1/namespaces/shop/ingresses",
	],
	["kubernetes.job/v1", "/apis/batch/v1/namespaces/shop/jobs"],
	[
		"kubernetes.persistent-volume-claim/v1",
		"/api/v1/namespaces/shop/persistentvolumeclaims",
	],
	[KUBERNETES_SECRET_PRODUCT_ID, "/api/v1/namespaces/shop/secrets"],
	["kubernetes.service/v1", "/api/v1/namespaces/shop/services"],
	["kubernetes.statefulset/v1", "/apis/apps/v1/namespaces/shop/statefulsets"],
]);

describeResourceOwnership("kubernetes", {
	registry,
	world: (productId) => {
		const collection = COLLECTIONS.get(productId);
		if (collection === undefined)
			throw new Error(`${productId} has no ownership fixture`);
		const apiserver = new FakeApiserver();
		return {
			proof: "mark",
			transport: apiserver.transport,
			request: ({ owner, physicalId }) =>
				parseResolveRequest({
					ref: {
						slot: "service",
						productId,
						logicalId: "api",
						...(physicalId === undefined ? undefined : { physicalId }),
					},
					desired: {
						namespace: "shop",
						...(productId === KUBERNETES_SECRET_PRODUCT_ID
							? undefined
							: { spec: { replicas: 2 } }),
					},
					credentialRef: "secret://camp/cluster-token",
					owner,
				}),
			seedForeign: () => apiserver.seedForeign(`${collection}/api`),
			inventory: () => JSON.stringify([...apiserver.objects]),
		};
	},
});
