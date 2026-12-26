import {
	type ClaimableOperationKeyDeriver,
	claimableOperationKey,
	claimablePublicResourceId,
	claimableResourceRef,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
} from "@hobo/core";
import { isJsonString } from "@hobo/core/json-value";
import {
	type ClaimableConfig,
	claimableProvider,
} from "@hobo/manifest-bindings/claimable";
import { parseSecretRef } from "@hobo/secrets-locators";
import { parseClaimableNeonIdentity } from "./claimable-client.js";
import { CLAIMABLE_NEON_DEFINITION_ID } from "./claimable-definition.js";
import type {
	ClaimableNeonDriver,
	ClaimableNeonObservation,
} from "./claimable-driver.js";
import {
	depositSecret,
	resolveSecret,
	type SecretCustodyPort,
	type SecretResolverPort,
} from "./custody.js";

const PROVIDER_ID = "neon";

export function createClaimableNeonResolver(
	options: ClaimableConfig & {
		readonly driver: Pick<ClaimableNeonDriver, "provision" | "observe">;
		readonly custody: SecretCustodyPort;
		readonly secretResolver: SecretResolverPort;
		readonly deriveOperationKey: ClaimableOperationKeyDeriver;
	},
) {
	const config = Object.freeze({
		...options,
		scope: Object.freeze({ ...options.scope }),
	});

	async function input(request: ResolveRequest) {
		const { idempotencyKey, source, ...unsupported } = request.desired;
		if (Object.keys(unsupported).length > 0)
			throw new Error("Claimable Neon received unsupported desired fields");
		if (
			!isJsonString(idempotencyKey) ||
			idempotencyKey.length < 1 ||
			idempotencyKey.length > 128 ||
			!isJsonString(source) ||
			source.length < 1 ||
			source.length > 100
		)
			throw new Error(
				"Claimable Neon requires an explicit stable idempotency key and a source of 1-100 characters",
			);
		return {
			resourceRef: await claimableResourceRef(config.scope, request),
			idempotencyKey: await claimableOperationKey(
				config.scope,
				request,
				config.deriveOperationKey,
			),
			source,
		};
	}

	async function accessOutputs(
		observation: ClaimableNeonObservation,
		resource: Awaited<ReturnType<typeof input>>,
	) {
		if (observation.state !== "unclaimed") return { ready: false };
		const { access } = observation;
		const binding = await depositSecret(
			config.custody,
			JSON.stringify(access.binding),
			{
				providerId: PROVIDER_ID,
				resourceRef: resource.resourceRef,
				purpose: "capability-binding",
			},
		);
		return {
			endpointFingerprint: await claimablePublicResourceId(
				access.endpoints.pooled.host,
				resource.idempotencyKey,
			),
			databaseName: access.databaseName,
			expiresAtMs: access.expiresAtMs,
			expirySource: "provider-reported",
			bindingRef: binding.ref,
			ready: access.expiresAtMs > config.clock(),
		};
	}

	async function project(
		action: ResolveOutcome["action"],
		resource: Awaited<ReturnType<typeof input>>,
		native: { readonly physicalId: string; readonly identityRef: string },
		observation: ClaimableNeonObservation,
	): Promise<ResolveOutcome> {
		const access = await accessOutputs(observation, resource);
		return {
			contract: RESOLVER_CONTRACT,
			action,
			physicalId: native.physicalId,
			outputs: {
				...access,
				nativeIdentityRef: native.identityRef,
				observedAtMs: observation.observedAtMs,
				claimState: observation.state,
				operationConfirmed: access.ready,
				lifecycleStatus: access.ready ? "ready" : "unknown",
			},
			diagnostics: [],
		};
	}

	return claimableProvider<Awaited<ReturnType<typeof input>>>(config, {
		parseSecretRef,
		providerId: PROVIDER_ID,
		providerIdempotentCreate: true,
		productId: CLAIMABLE_NEON_DEFINITION_ID,
		input,
		resolveSecret: (ref) => resolveSecret(config.secretResolver, ref),
		async provision(_request, resource) {
			const { identity, observation } = await config.driver.provision(resource);
			return project(
				"create",
				resource,
				{
					physicalId: await claimablePublicResourceId(
						identity.expose(),
						resource.idempotencyKey,
					),
					identityRef: identity.ref,
				},
				observation,
			);
		},
		async observe(_request, initial, resource, native) {
			const observation = await config.driver.observe({
				identity: parseClaimableNeonIdentity(native),
				resourceRef: resource.resourceRef,
			});
			const identityRef = initial.outputs.nativeIdentityRef;
			if (!isJsonString(identityRef))
				throw new Error("Claimable Neon record lacks its identity reference");
			const observed = await project(
				"adopt",
				resource,
				{ physicalId: initial.physicalId, identityRef },
				observation,
			);
			if (
				observation.state === "unclaimed" &&
				observed.outputs.endpointFingerprint !==
					initial.outputs.endpointFingerprint
			)
				throw new Error("native endpoint changed");
			return observed;
		},
	});
}
