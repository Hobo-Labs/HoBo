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
import { parseNeonIdentity } from "./api.js";
import { validateCreateDatabaseInput } from "./client.js";
import {
	depositSecret,
	resolveSecret,
	type SecretCustodyPort,
	type SecretResolverPort,
} from "./custody.js";
import {
	NEON_DEFINITION_ID,
	NEON_PROVIDER_ID,
	type NeonClaimableDatabase,
	type NeonClaimableDatabaseDriver,
} from "./driver.js";
import { NeonProviderError } from "./errors.js";

export function createNeonClaimableResolver(
	options: ClaimableConfig & {
		readonly driver: NeonClaimableDatabaseDriver;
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
		for (const field of Object.keys(request.desired))
			if (!["idempotencyKey", "ref"].includes(field))
				throw new Error(
					"Neon claimable product received unsupported desired fields",
				);
		const { idempotencyKey, ref } = request.desired;
		if (
			!isJsonString(idempotencyKey) ||
			idempotencyKey.length < 1 ||
			idempotencyKey.length > 128 ||
			!isJsonString(ref)
		)
			throw new Error(
				"Neon claimable product requires an explicit stable idempotency key and referrer",
			);
		const operationKey = await claimableOperationKey(
			config.scope,
			request,
			config.deriveOperationKey,
		);
		validateCreateDatabaseInput({ ref, idempotencyKey: operationKey });
		return {
			resourceRef: await claimableResourceRef(config.scope, request),
			idempotencyKey: operationKey,
			ref,
		};
	}
	async function project(
		request: ResolveRequest,
		record: NeonClaimableDatabase,
		action: ResolveOutcome["action"],
	): Promise<ResolveOutcome> {
		const resource = await input(request);
		const publicId = await claimablePublicResourceId(
			record.identity.expose(),
			resource.idempotencyKey,
		);
		const binding =
			record.binding &&
			record.providerStatus === "unclaimed" &&
			record.expiresAtMs > config.clock()
				? await depositSecret(config.custody, JSON.stringify(record.binding), {
						providerId: NEON_PROVIDER_ID,
						resourceRef: `${config.scope.scopeId}/${record.resourceRef}`,
						purpose: "capability-binding",
					})
				: undefined;
		const ready = binding !== undefined && record.expiresAtMs > config.clock();
		const projected: ResolveOutcome = {
			contract: RESOLVER_CONTRACT,
			action,
			physicalId: publicId,
			outputs: {
				endpointFingerprint: await claimablePublicResourceId(
					record.endpoints.pooled.host,
					resource.idempotencyKey,
				),
				nativeIdentityRef: record.identity.ref,
				observedAtMs: record.observedAtMs,
				databaseName: record.databaseName,
				expiresAtMs: record.expiresAtMs,
				expirySource: record.expirySource,
				...(ready ? { bindingRef: binding.ref } : undefined),
				ready,
				operationConfirmed: ready,
				lifecycleStatus: ready ? "ready" : "unknown",
			},
			diagnostics: [],
		};
		let serialized = JSON.stringify(projected);
		for (;;) {
			const decoded = serialized.replace(/%[a-f0-9]{2}/giu, (encoded) =>
				String.fromCharCode(Number.parseInt(encoded.slice(1), 16)),
			);
			if (decoded === serialized) break;
			serialized = decoded;
		}
		serialized = serialized.toLowerCase().replaceAll("-", "");
		for (const hidden of [record.projectId, resource.idempotencyKey])
			if (serialized.includes(hidden.toLowerCase().replaceAll("-", "")))
				throw new Error(
					"anonymous provider custody returned a capability-bearing public locator",
				);
		return projected;
	}
	type Operations = Parameters<
		typeof claimableProvider<Awaited<ReturnType<typeof input>>>
	>[1];
	return claimableProvider(config, {
		parseSecretRef,
		providerId: NEON_PROVIDER_ID,
		productId: NEON_DEFINITION_ID,
		input,
		resolveSecret: (ref) => resolveSecret(config.secretResolver, ref),
		provision: async (request, resource) =>
			project(request, await config.driver.provision(resource), "create"),
		async observe(request, initial, resource, native) {
			const record = await config.driver
				.observe({
					identity: parseNeonIdentity(native),
					resourceRef: resource.resourceRef,
				})
				.catch((cause: unknown) => {
					if (
						cause instanceof NeonProviderError &&
						(cause.code === "CLAIM_NOT_VERIFIED" ||
							cause.code === "LEASE_EXPIRED")
					)
						return undefined;
					throw cause;
				});
			if (record && record.identity.expose() !== native)
				throw new Error("native identity changed");
			if (
				!record?.binding ||
				record.providerStatus !== "unclaimed" ||
				record.expiresAtMs <= config.clock()
			) {
				const { bindingRef: _bindingRef, ...metadata } = initial.outputs;
				return {
					contract: RESOLVER_CONTRACT,
					action: "adopt",
					physicalId: initial.physicalId,
					outputs: {
						...metadata,
						observedAtMs: config.clock(),
						ready: false,
						operationConfirmed: false,
						lifecycleStatus: "unknown",
					},
					diagnostics: [],
				};
			}
			if (
				(await claimablePublicResourceId(
					record.endpoints.pooled.host,
					resource.idempotencyKey,
				)) !== initial.outputs.endpointFingerprint
			)
				throw new Error("native endpoint changed");
			return project(request, record, "adopt");
		},
	} satisfies Operations);
}
