import { camp } from "@hobo/camps";
import { capability } from "@hobo/core";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { junction } from "@hobo/junctions";
import { project, Yard as VercelYard } from "@hobo/yard-vercel";
import { yard as yardCatalog } from "@hobo/yards/catalog";
import {
	bitwardenService,
	configService,
	hostedCache,
	privateCache,
} from "./connections.js";

export const RELAY_PLACEMENT = Object.freeze({
	project: "hobo-ci",
	repository: "Hobo-Labs/HoBo",
	rootDirectory: "apps/relay",
	productionOrigin: "https://hobo-ci.vercel.app",
} as const);

export const RELAY_PLATFORM = Object.freeze({
	topic: "hobo-ci",
	schedule: "hobo-ci-repair",
	cron: "*/15 * * * *",
	httpEntry: "api/relay.ts",
	queueEntry: "api/queue.ts",
	maxDuration: 300,
} as const);

export const RELAY_CACHE_RESOURCE = "hobo-ci-cache";

export const RELAY_CONFIG_SERVICE = Object.freeze({
	capability: "secrets.config-service/v1",
	bundledBindingFile: "deploy/secret-store.binding.json",
	secretPath: "/hobo-ci-relay",
	productionEnvironment: "prod",
} as const);

const PROJECT = project({ rootDirectory: RELAY_PLACEMENT.rootDirectory });

export const RELAY_PROJECT_PROFILE = PROJECT.profile;

const COMMON_REQUIREMENTS = [
	capability.api.http,
	capability.service.queueConsumer,
	capability.service.scheduled,
	capability.queue.atLeastOnce,
	capability.queue.delay,
	capability.kv.redisCompatible,
	PROJECT.profile,
];

const RELAY_YARD: ReturnType<typeof VercelYard> = VercelYard({
	name: "hobo-ci-relay",
	regions: ["iad1"],
	properties: {
		project: RELAY_PLACEMENT.project,
		repository: RELAY_PLACEMENT.repository,
		rootDirectory: RELAY_PLACEMENT.rootDirectory,
		productionOrigin: RELAY_PLACEMENT.productionOrigin,
	},
	bindings: [
		{
			profile: PROJECT.profile,
			...(PROJECT.productId !== undefined
				? { productId: PROJECT.productId }
				: undefined),
			properties: { rootDirectory: RELAY_PLACEMENT.rootDirectory },
		},
		{
			profile: capability.api.http,
			productId: "vercel.function/v1",
			properties: {
				entry: RELAY_PLATFORM.httpEntry,
				maxDuration: RELAY_PLATFORM.maxDuration,
			},
		},
		{
			profile: capability.service.queueConsumer,
			productId: "vercel.function/v1",
			properties: {
				entry: RELAY_PLATFORM.queueEntry,
				topic: RELAY_PLATFORM.topic,
				maxDuration: RELAY_PLATFORM.maxDuration,
			},
		},
		{
			profile: capability.queue.atLeastOnce,
			productId: "vercel.queues/v1",
			properties: { topics: [RELAY_PLATFORM.topic] },
		},
		{
			profile: capability.queue.delay,
			productId: "vercel.queues/v1",
			properties: { topics: [RELAY_PLATFORM.topic] },
		},
		{
			profile: capability.service.scheduled,
			productId: "vercel.schedules/v1",
			properties: {
				name: RELAY_PLATFORM.schedule,
				cron: RELAY_PLATFORM.cron,
				topic: RELAY_PLATFORM.topic,
			},
		},
		{
			profile: capability.kv.redisCompatible,
			productId: "upstash.redis/v1",
			connectivityId: "vercel.marketplace/v1",
			properties: {
				integration: "upstash/upstash-kv",
				resource: RELAY_CACHE_RESOURCE,
				injects: ["KV_REST_API_TOKEN", "KV_REST_API_URL"],
			},
		},
		{
			profile: capability.data.sqlite,
			productId: "turso.database/v1",
			connectivityId: "vercel.marketplace/v1",
			properties: {
				integration: "tursocloud",
				resource: RELAY_CACHE_RESOURCE,
				injects: ["TURSO_AUTH_TOKEN", "TURSO_DATABASE_URL"],
			},
		},
		{
			profile: capability.bucket.object,
			productId: "vercel.blob/v1",
			connectivityId: "vercel.oidc/v1",
			properties: { store: RELAY_CACHE_RESOURCE, access: "private" },
		},
	],
	camps: [
		camp("production", {
			envType: "production",
			require: [...COMMON_REQUIREMENTS, capability.secretRef.runtimeProjection],
		}),
		camp("preview", {
			envType: "preview",
			require: COMMON_REQUIREMENTS,
		}),
	],
});

export default RELAY_YARD;

export const relayConfigYard = configureYard(
	yardCatalog("hobo-ci-relay-config", {
		provider: "infisical",
		bindings: [
			{
				profile: capability.secretRef.runtimeProjection,
				productId: "infisical.secrets/v1",
				connectivityId: "infisical.oidc-auth/v1",
				properties: {
					capability: RELAY_CONFIG_SERVICE.capability,
					bundledBindingFile: RELAY_CONFIG_SERVICE.bundledBindingFile,
				},
			},
		],
	}),
	configService,
);

export const relayAivenCacheYard = configureYard(
	yardCatalog("hobo-ci-relay-cache-aiven", {
		provider: "aiven",
		bindings: [
			{
				profile: capability.kv.valkey,
				productId: "aiven.valkey/v1",
				connectivityId: "config-service.url/v1",
				properties: { configServiceEntry: "VALKEY_URL" },
			},
		],
	}),
	hostedCache,
);

export const relaySelfHostedCacheYard = configureYard(
	yardCatalog("hobo-ci-relay-cache-valkey", {
		provider: "valkey",
		bindings: [
			{
				profile: capability.kv.valkey,
				productId: "valkey.self-hosted/v1",
				connectivityId: "config-service.url/v1",
				properties: { configServiceEntry: "VALKEY_URL" },
			},
		],
	}),
	privateCache,
);

export const relayJunction = junction("hobo-ci-relay", {
	yards: [
		RELAY_YARD,
		relayConfigYard,
		relayAivenCacheYard,
		relaySelfHostedCacheYard,
	],
});

const bitwardenConfigYard = configureYard(
	yardCatalog("hobo-ci-relay-bitwarden", {
		provider: "bitwarden",
		bindings: [
			{
				profile: capability.secretRef.runtimeProjection,
				productId: "bitwarden.secrets-manager/v1",
				connectivityId: "vercel.oidc-projection/v1",
				properties: {
					capability: RELAY_CONFIG_SERVICE.capability,
					bundledBindingFile: RELAY_CONFIG_SERVICE.bundledBindingFile,
				},
			},
		],
	}),
	bitwardenService,
);
export const bitwardenRelayJunction = junction(
	"hobo-ci-relay-bitwarden-projection",
	{
		yards: [
			RELAY_YARD,
			bitwardenConfigYard,
			relayAivenCacheYard,
			relaySelfHostedCacheYard,
		],
	},
);
