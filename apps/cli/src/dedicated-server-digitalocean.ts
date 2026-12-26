import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import {
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	DIGITALOCEAN_VPC_PRODUCT_ID,
	readDigitalOceanAccount,
	readDropletSizes,
	readTaggedDroplets,
} from "@hobo/cloud-digitalocean";
import { DEFAULT_TENANT } from "@hobo/commands";
import type { DedicatedServerTerms } from "@hobo/manifest-recipes";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveOutcome,
	ResolverError,
} from "@hobo-labs/core";
import {
	type DedicatedServerProvider,
	notOurs,
	type ObservedServerPart,
	type ServerPlan,
	ServerRefusal,
} from "./dedicated-server.js";
import type { ServerStepKind } from "./dedicated-server-journal.js";
import {
	createDurableHostingCredentialScopeReplayStore,
	createHostingCredentialScopeIssuer,
	createHostingCredentialScopeVerifier,
	createVerifiedHostingCredentialLease,
} from "./hosting-credential-scope.js";
import { isJsonNumber, isJsonString, type JsonObject } from "./json.js";
import {
	createProductionHostingProviderCatalog,
	type HostingProviderCatalogEntry,
} from "./provider-hosting-catalog.js";

export const DIGITALOCEAN_CREDENTIAL = "DIGITALOCEAN_TOKEN";
const PROVIDER = "digitalocean";
const LEASE_MS = 3_600_000;

const PRODUCTS = {
	network: DIGITALOCEAN_VPC_PRODUCT_ID,
	firewall: DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	server: DIGITALOCEAN_DROPLET_PRODUCT_ID,
} as const satisfies Record<ServerStepKind, string>;

const ANYWHERE = ["0.0.0.0/0", "::/0"];
const OUTBOUND = ["tcp", "udp", "icmp"].map((protocol) => ({
	protocol,
	ports: "0",
	addresses: ANYWHERE,
}));
const PUBLIC_WEB = ["80", "443"].map((ports) => ({
	protocol: "tcp",
	ports,
	addresses: ANYWHERE,
}));

function desiredOf(kind: ServerStepKind, plan: ServerPlan): JsonObject {
	const { terms, name } = plan;
	switch (kind) {
		case "network":
			return { region: terms.region };
		case "firewall":
			return {
				targetTag: name,
				inbound: terms.publicWeb ? PUBLIC_WEB : [],
				outbound: OUTBOUND,
			};
		case "server": {
			const vpcUuid = plan.physicalIds.get("network");
			return {
				region: terms.region,
				size: terms.size,
				image: terms.image,
				tags: [name],
				...(vpcUuid === undefined ? undefined : { vpcUuid }),
				...(plan.setup === undefined ? undefined : { userData: plan.setup }),
			};
		}
	}
}

async function refusingForeign<T>(action: Promise<T>): Promise<T> {
	try {
		return await action;
	} catch (error) {
		throw error instanceof ResolverError &&
			error.code === "RESOLVER_OWNERSHIP_UNPROVEN"
			? notOurs(error)
			: error;
	}
}

function factsOf(outputs: JsonObject): Pick<ObservedServerPart, "facts"> {
	const { region, size, vcpus, memoryMb, diskGb } = outputs;
	return isJsonString(region) &&
		isJsonString(size) &&
		isJsonNumber(vcpus) &&
		isJsonNumber(memoryMb) &&
		isJsonNumber(diskGb)
		? { facts: { region, size, vcpus, memoryMb, diskGb } }
		: {};
}

export async function openDigitalOcean(input: {
	readonly home: string;
	readonly token: string;
	readonly transport: HttpTransport;
	readonly now: () => number;
}): Promise<DedicatedServerProvider> {
	const { home, token, transport, now } = input;
	const credentialRef = `owner://${DIGITALOCEAN_CREDENTIAL}`;
	const resolveCredential = async () => token;
	const client = { transport, resolveCredential, credentialRef };
	const account = await readDigitalOceanAccount(client);
	const store = createRuntimeLocalEventStore({
		dataDir: join(home, "servers", "credentials"),
		clock: { now: () => new Date(now()).toISOString() },
	});
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const startedAtMs = now();
	const accountId = account.teamUuid ?? account.uuid;
	const identity = {
		tenantId: DEFAULT_TENANT,
		providerId: PROVIDER,
		providerAccountId: accountId,
		nativeAccountRef: `${PROVIDER}://accounts/${accountId}`,
	};
	const signer = {
		issuerId: "hobo.dedicated-server",
		keyId: `session-${startedAtMs}`,
	};
	const version = `observed-${startedAtMs}`;
	try {
		const issuer = createHostingCredentialScopeIssuer({
			...signer,
			privateKey,
			bindings: [
				{
					identity,
					credentialRef,
					credentialVersion: version,
					credential: token,
					evidenceRef: `digitalocean-account-read:${startedAtMs}`,
					observedAtMs: startedAtMs,
					validUntilMs: startedAtMs + LEASE_MS,
				},
			],
		});
		const lease = await createVerifiedHostingCredentialLease({
			request: {
				tenantId: DEFAULT_TENANT,
				providerId: PROVIDER,
				providerAccountId: accountId,
				credentialRef,
				operationId: `dedicated-server-${startedAtMs}`,
				nowMs: startedAtMs,
			},
			resolveCredential: async () => ({ version, material: token }),
			attest: issuer.attest,
			verifier: createHostingCredentialScopeVerifier({
				trust: [{ ...signer, publicKey, identities: [identity] }],
				replayStore: createDurableHostingCredentialScopeReplayStore({
					store,
					tenantId: DEFAULT_TENANT,
					actor: { kind: "service", id: "hobo.dedicated-server" },
					fenceToken: 1n,
				}),
				nowMs: now,
			}),
		});
		const entry: HostingProviderCatalogEntry = {
			providerId: PROVIDER,
			lease,
			options: {},
			transport,
			observeOperatingLiability: async () => {
				throw new Error(
					"A dedicated server has no provider charge reading yet.",
				);
			},
		};
		const binding = createProductionHostingProviderCatalog([entry]).get(
			PROVIDER,
		);
		if (!binding) throw new Error("The hosting catalog has no DigitalOcean.");
		return providerOver(
			binding,
			{ id: accountId, active: account.status === "active" },
			client,
		);
	} finally {
		store.close();
	}
}

function providerOver(
	binding: NonNullable<
		ReturnType<ReturnType<typeof createProductionHostingProviderCatalog>["get"]>
	>,
	account: { readonly id: string; readonly active: boolean },
	client: Parameters<typeof readDropletSizes>[0],
): DedicatedServerProvider {
	return {
		providerId: PROVIDER,
		productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		accountId: account.id,
		async quote(terms: DedicatedServerTerms) {
			if (!account.active)
				throw new ServerRefusal(
					"HOBO_SERVER_ACCOUNT_REFUSED",
					"The provider does not report this account as active. HoBo created no server. Check the account with the provider.",
				);
			const size = (await readDropletSizes(client)).find(
				({ slug }) => slug === terms.size,
			);
			if (!size)
				throw new ServerRefusal(
					"HOBO_SERVER_CAPACITY_CHANGED",
					`The provider no longer lists ${terms.size}. HoBo created no server.`,
				);
			return {
				hourlyUsdMicros: size.hourlyUsdMicros,
				vcpus: size.vcpus,
				memoryMb: size.memoryMb,
				diskGb: size.diskGb,
				available: size.available && size.regions.includes(terms.region),
			};
		},
		part(kind, plan, transport) {
			const productId = PRODUCTS[kind];
			const resolver = binding.registry.get(productId);
			if (!resolver?.read)
				throw new Error(`The hosting catalog cannot read ${productId}.`);
			const { read } = resolver;
			const desired = binding.prepareDesired?.({
				source: false,
				productId,
				logicalId: plan.name,
				ownershipRef: plan.offerDigest,
				operationId: plan.offerDigest,
				artifactId: plan.terms.setupDigest,
				parameters: desiredOf(kind, plan),
			});
			if (!desired)
				throw new Error("The hosting catalog cannot prepare a server.");
			const physicalId = plan.physicalIds.get(kind);
			const request = parseResolveRequest({
				ref: {
					slot: "service",
					productId,
					logicalId: plan.name,
					...(physicalId === undefined ? undefined : { physicalId }),
				},
				desired,
				credentialRef: binding.credentialRef,
				owner: plan.offerDigest,
			});
			const ownerTags = [plan.offerDigest, desired.ownershipRef].map(
				(owner) => `hobo-owner:${owner}`,
			);
			const observed = (outcome: ResolveOutcome): ObservedServerPart => ({
				physicalId: outcome.physicalId,
				owned:
					kind !== "server" ||
					(Array.isArray(outcome.outputs.tags) &&
						outcome.outputs.tags.some(
							(tag) => isJsonString(tag) && ownerTags.includes(tag),
						)),
				ready: outcome.outputs.ready === true,
				permanent: outcome.outputs.regionDefault === true,
				drifted:
					outcome.diagnostics.length > 0
						? kind !== "server" || outcome.outputs.status === "active"
						: kind === "server" &&
							outcome.outputs.vpcUuid !== plan.physicalIds.get("network"),
				...factsOf(outcome.outputs),
			});
			return {
				async read() {
					const outcome = await refusingForeign(
						read.call(resolver, request, transport),
					);
					return outcome && observed(outcome);
				},
				async create() {
					return observed(
						await refusingForeign(resolver.reconcile(request, transport)),
					);
				},
				remove: () => refusingForeign(resolver.delete(request, transport)),
				...(kind === "server"
					? {
							listed: async () =>
								(await readTaggedDroplets({ ...client, tag: plan.name }))
									.filter(({ name }) => name === plan.name)
									.map(({ id }) => id),
						}
					: undefined),
			};
		},
	};
}
