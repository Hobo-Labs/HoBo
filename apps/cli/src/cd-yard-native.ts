import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	type CapabilitySlot,
	canonicalJson,
	type createResolverRegistry,
	type HttpTransport,
	type JsonObject,
	type JsonValue,
	parseResolveOutcome,
	parseResolveRequest,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo-labs/core";
import {
	isProviderYard,
	type ProviderYard,
	providerKey,
	slotOf,
	type YardBinding,
} from "@hobo-labs/platform-sdk/orchestration";
import { KUBERNETES_DEPLOYMENT_PRODUCT_ID } from "@hobo-labs/platform-sdk/providers/kubernetes";
import type {
	YardDelivery,
	YardOperation,
	YardRelease,
} from "./cd-yard-contract.js";
import { cloneAsJson, isJsonObject, isJsonString } from "./json.js";

type NativeArtifact = Pick<
	YardRelease,
	"app" | "freight" | "artifactDigest" | "owner"
> & { readonly logicalId: string; readonly image: YardRelease["image"] };

type NativeProjection = Readonly<{
	kinds: YardDelivery["kinds"];
	slot?: CapabilitySlot;
	logicalId: string;
	desired: (artifact: NativeArtifact) => JsonObject;
}>;

export type NativeYardOptions = Readonly<{
	credentialRef: `owner://${string}`;
	registry: (
		resolveCredential: (ref: string) => Promise<string>,
		resolveFields: (ref: string) => Promise<Readonly<Record<string, string>>>,
	) => Pick<ReturnType<typeof createResolverRegistry>, "get">;
	prebuilt?: (binding: YardBinding) => NativeProjection | undefined;
}>;

const buildDirective =
	/^(?:(?:pre|post)?build(?:commands?|context|config|spec|packs?|script|step|source)?|dockerfile(?:path|contents?)?|installcommand|git(?:source|repo|repository|url|hub|lab)?|source(?:branch|code|dir|directory|repo|repository|url)?)$/iu;

function refuseBuilds(value: JsonValue): void {
	if (Array.isArray(value)) {
		for (const entry of value) refuseBuilds(entry);
		return;
	}
	if (!isJsonObject(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		if (buildDirective.test(key.replace(/[-_]/gu, "")))
			throw new Error("Native Yard delivery refuses source builds.");
		refuseBuilds(entry);
	}
}

function deploymentObject(value: JsonValue | undefined): JsonObject {
	if (!isJsonObject(value))
		throw new Error("Supply a Kubernetes Deployment spec with a pod template.");
	return value;
}
function deploymentSpec(
	parameters: JsonObject,
	image: string,
	projected = false,
) {
	const spec = deploymentObject(parameters.spec);
	const template = deploymentObject(spec.template);
	const pod = deploymentObject(template.spec);
	const containers = pod.containers;
	if (
		!isJsonString(parameters.namespace) ||
		!parameters.namespace ||
		!Array.isArray(containers) ||
		containers.length !== 1 ||
		Object.hasOwn(pod, "initContainers") ||
		Object.hasOwn(pod, "ephemeralContainers")
	)
		throw new Error(
			"A prebuilt Deployment requires a namespace and a single container.",
		);
	const container = deploymentObject(containers[0]);
	if (projected ? container.image !== image : Object.hasOwn(container, "image"))
		throw new Error("Kubernetes requires the image supplied by Freight.");
	return {
		...spec,
		template: {
			...template,
			spec: { ...pod, containers: [{ ...container, image }] },
		},
	};
}

function imageProjection(binding: YardBinding): NativeProjection | undefined {
	const parameters = binding.properties.prebuilt;
	if (parameters === undefined) return undefined;
	if (
		!isJsonObject(parameters) ||
		!isJsonString(parameters.name) ||
		!parameters.name
	)
		throw new Error("A prebuilt image binding needs its native resource name.");
	if (
		["image", "artifactDigest", "ownershipRef"].some((key) =>
			Object.hasOwn(parameters, key),
		)
	)
		throw new Error(
			"Only the approved release can set native artifact identity.",
		);
	const desired: JsonObject = parameters;
	refuseBuilds(desired);
	return {
		kinds: ["oci"],
		logicalId: parameters.name,
		desired: ({ image, artifactDigest, owner, logicalId }) => {
			if (!image)
				throw new Error(
					"Native delivery requires the approved image pinned by digest.",
				);
			return {
				...(binding.productId === KUBERNETES_DEPLOYMENT_PRODUCT_ID
					? { ...desired, spec: deploymentSpec(desired, image) }
					: desired),
				name: logicalId,
				image,
				artifactDigest,
				ownershipRef: owner,
			};
		},
	};
}

function nativeResolver(
	yard: ProviderYard,
	productId: string,
	options: NativeYardOptions,
	release?: YardRelease,
) {
	async function resolveFields(ref: string) {
		if (!release || ref !== options.credentialRef)
			throw new Error("Unbound native Yard credential.");
		release.signal.throwIfAborted();
		return release.credentials.resolve(ref, `cd-realize:${release.camp}`);
	}
	const registry = options.registry(async (ref) => {
		const { token } = await resolveFields(ref);
		if (!token) throw new Error("Missing scoped native credential.");
		return token;
	}, resolveFields);
	const resolver = registry.get(productId);
	if (
		!(resolver?.read instanceof Function) ||
		!(resolver.reconcile instanceof Function) ||
		resolver.productId !== productId ||
		providerKey(resolver.providerId) !== providerKey(yard.providerId)
	)
		return undefined;
	return {
		read: resolver.read.bind(resolver),
		reconcile: resolver.reconcile.bind(resolver),
	};
}

function nativeOperation(
	release: YardRelease,
	resolver: Required<Pick<ResourceResolver, "read" | "reconcile">>,
	request: ResolveRequest,
): YardOperation {
	const transport =
		(readOnly: boolean): HttpTransport =>
		async (call) => {
			release.signal.throwIfAborted();
			if (readOnly && call.method !== "GET" && call.method !== "HEAD")
				throw new Error("Native observation cannot mutate a resource.");
			return release.http(call);
		};
	let physicalId: string | undefined;
	async function observe() {
		release.signal.throwIfAborted();
		const raw = await resolver.read(
			physicalId
				? { ...request, ref: { ...request.ref, physicalId } }
				: request,
			transport(true),
		);
		if (raw === undefined) return undefined;
		const result = parseResolveOutcome(cloneAsJson(raw));
		const { artifactDigest, ready, lifecycleStatus } = result.outputs;
		if (
			(physicalId && physicalId !== result.physicalId) ||
			result.action === "delete" ||
			lifecycleStatus === "failed" ||
			artifactDigest !== release.artifactDigest
		)
			throw new Error(
				"Native readback failed to verify the released artifact.",
			);
		return {
			physicalId: result.physicalId,
			artifactDigest,
			ready:
				ready === true &&
				(lifecycleStatus === undefined || lifecycleStatus === "ready"),
		};
	}
	return {
		async apply() {
			const prior = await observe();
			if (prior) {
				physicalId = prior.physicalId;
				return physicalId;
			}
			release.signal.throwIfAborted();
			const result = parseResolveOutcome(
				cloneAsJson(await resolver.reconcile(request, transport(false))),
			);
			if (
				result.action === "delete" ||
				result.outputs.lifecycleStatus === "failed"
			)
				throw new Error("Native resolver rejected deployment.");
			physicalId = result.physicalId;
			return physicalId;
		},
		observe,
	};
}

function requestDigest(request: ResolveRequest) {
	return sha256Digest(Buffer.from(canonicalJson(cloneAsJson(request))));
}
export function nativeYardDeliveries(
	yard: ProviderYard,
	configuration: NativeYardOptions,
): readonly YardDelivery[] {
	const options = Object.freeze({ ...configuration });
	if (!isProviderYard(yard))
		throw new Error("Native delivery requires a deployable Yard.");
	if (
		!/^owner:\/\/[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u.test(options.credentialRef)
	)
		throw new Error("Native credentials must reference the owner's store.");
	const deliveries: YardDelivery[] = [];
	for (const binding of yard.bindings) {
		const { productId } = binding;
		if (!productId) continue;
		const projection = (options.prebuilt ?? imageProjection)(binding);
		if (!projection || !nativeResolver(yard, productId, options)) continue;
		const slot =
			slotOf(yard, binding.profile) ??
			projection.slot ??
			(binding.profile.startsWith("runtime.") ? "service" : undefined);
		if (!slot) continue;
		if (deliveries.some((delivery) => delivery.productId === productId))
			throw new Error("Ambiguous prebuilt product in the native Yard.");
		const kinds = Object.freeze([...projection.kinds]);
		const project = ({
			app,
			image,
			freight,
			owner,
			artifactDigest,
		}: Parameters<NonNullable<YardDelivery["projectionDigest"]>>[0]) => {
			const logicalId = `${projection.logicalId}-${freight.slice(7, 23)}`;
			const desired = projection.desired({
				app,
				freight,
				artifactDigest,
				owner,
				logicalId,
				image,
			});
			refuseBuilds(desired);
			if (
				(desired.image !== undefined && desired.image !== image) ||
				(desired.artifactDigest !== undefined &&
					desired.artifactDigest !== artifactDigest) ||
				(desired.ownershipRef !== undefined && desired.ownershipRef !== owner)
			)
				throw new Error(
					"Native resolver input conflicts with the approved release.",
				);
			if (productId === KUBERNETES_DEPLOYMENT_PRODUCT_ID) {
				if (!image)
					throw new Error(
						"A Kubernetes Deployment requires an approved image.",
					);
				deploymentSpec(desired, image, true);
			}
			return parseResolveRequest({
				credentialRef: options.credentialRef,
				ref: { logicalId, productId, slot },
				desired,
			});
		};
		deliveries.push({
			mode: "prebuilt",
			bindingKey: yardBindingRowKey(binding),
			projectionDigest: (input) => requestDigest(project(input)),
			yard,
			productId,
			kinds,
			prepare(release) {
				const { app, image, freight, artifactDigest, owner } = release;
				release.signal.throwIfAborted();
				if (
					release.yard !== yard ||
					release.productId !== productId ||
					!kinds.includes(app.spec.kind) ||
					release.fence < 1n ||
					!parseDigest(freight) ||
					!parseDigest(artifactDigest) ||
					!parseDigest(owner)
				)
					throw new Error(
						"Native release does not match the configured Yard binding.",
					);
				if (app.spec.kind === "oci" && !image?.endsWith(`@${artifactDigest}`))
					throw new Error("Only a digest-pinned image can be released.");
				const request = project(release);
				if (
					release.projectionDigest !== undefined &&
					release.projectionDigest !== requestDigest(request)
				)
					throw new Error("The native request changed after resolution.");
				const resolver = nativeResolver(yard, productId, options, release);
				if (!resolver)
					throw new Error("Native resolver no longer supports readback.");
				return nativeOperation(release, resolver, request);
			},
		});
	}
	return Object.freeze(deliveries);
}
