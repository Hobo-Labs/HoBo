import { AWS_S3_PRODUCT_ID, awsResolverRegistry } from "@hobo/cloud-aws";
import {
	AZURE_COSMOS_DB_PRODUCT_ID,
	azureResolverRegistry,
} from "@hobo/cloud-azure";
import {
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	digitaloceanResolverRegistry,
	readDropletSizes,
} from "@hobo/cloud-digitalocean";
import { GCP_CLOUD_RUN_PRODUCT_ID, gcpResolverRegistry } from "@hobo/cloud-gcp";
import {
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
	hetznerApiUrl,
	hetznerResolverRegistry,
} from "@hobo/cloud-hetzner";
import {
	HOSTINGER_WEB_HOSTING_PRODUCT_ID,
	hostingerResolverRegistry,
} from "@hobo/cloud-hostinger";
import {
	createBoundedFetchTransport,
	type HttpTransport,
	type ResourceResolver,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";

import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

import {
	BILLED_HOURS,
	type CloudLane,
	CloudLaneFailure,
	type Spend,
} from "./cloud-apply-lane.js";
import { ownerEntry } from "./live-owner-session.js";

const PROVIDER_POLLS = 80;
const PROVIDER_POLL_MS = 15_000;
const PRICE_LIST_BYTES = 8 * 1024 * 1024;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z0-9]$/u;
const S3_REQUESTS = 2_000;
const CLOUD_RUN_IMAGE = "us-docker.pkg.dev/cloudrun/container/hello";
const CLOUD_RUN_PRICES = {
	source: "https://cloud.google.com/run/pricing",
	readOn: "2026-12-27",
	vcpuSecondUsdMicros: 24,
	gibSecondUsdMicros: 2.5,
	otherRegionsFactor: 2,
} as const;

export interface CloudProviderDeps {
	readonly fetchImpl: typeof fetch;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export interface CloudSettings {
	readonly read: (variable: string) => string;
	readonly secret: (entry: string) => string;
	readonly deps: CloudProviderDeps;
}

export interface CloudProvider {
	readonly slug: string;
	readonly title: string;
	readonly limitVariable: string;
	readonly currency: Spend["currency"];
	readonly entries: readonly [string, ...string[]];
	readonly variables: readonly string[];
	readonly open: (settings: CloudSettings) => CloudLane;
}

function resolverOf(
	registry: { get(productId: string): ResourceResolver | undefined },
	productId: string,
): ResourceResolver {
	const resolver = registry.get(productId);
	if (!resolver) throw new Error(`no resolver for ${productId}`);
	return resolver;
}

function at(value: JsonValue | undefined, key: string): JsonValue | undefined {
	return isJsonObject(value) && Object.hasOwn(value, key)
		? value[key]
		: undefined;
}

function rows(value: JsonValue | undefined): readonly JsonValue[] {
	return Array.isArray(value) ? value : [];
}

function values(value: JsonValue | undefined): readonly JsonValue[] {
	return isJsonObject(value) ? Object.values(value) : [];
}

const reportsReady: CloudLane["settled"] = (_created, { ready }) =>
	ready === true;

function price(value: JsonValue | undefined, what: string): number {
	const amount = isJsonString(value) && value !== "" ? Number(value) : value;
	if (!isJsonNumber(amount) || !Number.isFinite(amount) || amount <= 0)
		throw new CloudLaneFailure(`the provider lists no price for ${what}`);
	return amount;
}

function micros(amount: number): number {
	return Math.ceil(amount * 1_000_000);
}

async function priceList(
	transport: HttpTransport,
	url: string,
	headers: Record<string, string> = {},
): Promise<JsonObject> {
	const { status, body } = await transport({
		method: "GET",
		url,
		headers: { accept: "application/json", ...headers },
		timeoutMs: 60_000,
		maxResponseBytes: PRICE_LIST_BYTES,
	});
	if (status !== 200)
		throw new CloudLaneFailure(`the price list answered ${status}`);
	return parseJsonObject(body);
}

export const CLOUD_PROVIDERS: readonly CloudProvider[] = [
	{
		slug: "aws",
		title: "AWS (an S3 bucket)",
		limitVariable: "HOBO_AWS_LIVE_MAX_USD",
		currency: "USD",
		entries: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
		variables: ["HOBO_AWS_LIVE_REGION"],
		open({ read, secret, deps }) {
			const region = read("HOBO_AWS_LIVE_REGION");
			const transport = createBoundedFetchTransport(deps);
			return {
				resolver: resolverOf(
					awsResolverRegistry({
						region,
						nowMs: deps.now,
						resolveCredential: async () => ({
							accessKeyId: secret("AWS_ACCESS_KEY_ID"),
							secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
						}),
					}),
					AWS_S3_PRODUCT_ID,
				),
				transport,
				slot: "bucket",
				credentialRef: ownerEntry("AWS_SECRET_ACCESS_KEY"),
				desired: { versioning: true, publicAccessBlocked: true },
				settled: (_created, observed) =>
					observed.versioning === "Enabled" &&
					observed.publicAccessBlocked === true,
				async quote() {
					const list = await priceList(
						transport,
						`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/${encodeURIComponent(region)}/index.json`,
					);
					const product = values(at(list, "products")).find((row) => {
						const attributes = at(row, "attributes");
						const usage = at(attributes, "usagetype");
						return (
							at(attributes, "group") === "S3-API-Tier1" &&
							isJsonString(usage) &&
							/(?:^|-)Requests-Tier1$/u.test(usage)
						);
					});
					const sku = at(product, "sku");
					const terms = isJsonString(sku)
						? at(at(at(list, "terms"), "OnDemand"), sku)
						: undefined;
					const [dimension] = values(terms).flatMap((term) =>
						values(at(term, "priceDimensions")),
					);
					return {
						micros: micros(
							price(
								at(at(dimension, "pricePerUnit"), "USD"),
								`S3 requests in ${region}`,
							) * S3_REQUESTS,
						),
						currency: "USD",
					};
				},
			};
		},
	},
	{
		slug: "gcp",
		title: "Google Cloud (a Cloud Run service)",
		limitVariable: "HOBO_GCP_LIVE_MAX_USD",
		currency: "USD",
		entries: ["GOOGLE_OAUTH_ACCESS_TOKEN"],
		variables: ["HOBO_GCP_LIVE_PROJECT_ID", "HOBO_GCP_LIVE_REGION"],
		open({ read, secret, deps }) {
			return {
				resolver: resolverOf(
					gcpResolverRegistry({
						projectId: read("HOBO_GCP_LIVE_PROJECT_ID"),
						resolveCredential: async () => secret("GOOGLE_OAUTH_ACCESS_TOKEN"),
						operationPoll: {
							attempts: PROVIDER_POLLS,
							beforeAttempt: () => deps.sleep(PROVIDER_POLL_MS),
						},
					}),
					GCP_CLOUD_RUN_PRODUCT_ID,
				),
				transport: createBoundedFetchTransport(deps),
				slot: "web",
				credentialRef: ownerEntry("GOOGLE_OAUTH_ACCESS_TOKEN"),
				desired: {
					region: read("HOBO_GCP_LIVE_REGION"),
					image: CLOUD_RUN_IMAGE,
					cpu: "1",
					memory: "512Mi",
					maxInstances: 1,
				},
				settled: (created, { operationConfirmed }) =>
					created.operationConfirmed === true && operationConfirmed === true,
				async quote() {
					const { vcpuSecondUsdMicros, gibSecondUsdMicros } = CLOUD_RUN_PRICES;
					return {
						micros: Math.ceil(
							(vcpuSecondUsdMicros + gibSecondUsdMicros / 2) *
								CLOUD_RUN_PRICES.otherRegionsFactor *
								BILLED_HOURS *
								3_600,
						),
						currency: "USD",
					};
				},
			};
		},
	},
	{
		slug: "azure",
		title: "Azure (a serverless Cosmos DB account)",
		limitVariable: "HOBO_AZURE_LIVE_MAX_USD",
		currency: "USD",
		entries: ["AZURE_ACCESS_TOKEN"],
		variables: [
			"HOBO_AZURE_LIVE_SUBSCRIPTION_ID",
			"HOBO_AZURE_LIVE_RESOURCE_GROUP",
			"HOBO_AZURE_LIVE_LOCATION",
		],
		open({ read, secret, deps }) {
			const location = read("HOBO_AZURE_LIVE_LOCATION");
			const transport = createBoundedFetchTransport(deps);
			return {
				resolver: resolverOf(
					azureResolverRegistry({
						subscriptionId: read("HOBO_AZURE_LIVE_SUBSCRIPTION_ID"),
						resourceGroup: read("HOBO_AZURE_LIVE_RESOURCE_GROUP"),
						resolveCredential: async () => secret("AZURE_ACCESS_TOKEN"),
						pollBudget: PROVIDER_POLLS,
						waitBetweenPolls: () => deps.sleep(PROVIDER_POLL_MS),
					}),
					AZURE_COSMOS_DB_PRODUCT_ID,
				),
				transport,
				slot: "data",
				credentialRef: ownerEntry("AZURE_ACCESS_TOKEN"),
				desired: { location, throughputMode: "serverless" },
				settled: (_created, observed) =>
					observed.provisioningState === "Succeeded",
				async quote() {
					const query = new URLSearchParams({
						$filter: `serviceName eq 'Azure Cosmos DB' and productName eq 'Azure Cosmos DB serverless' and type eq 'Consumption' and armRegionName eq '${location.replaceAll("'", "''")}'`,
					});
					const meters = rows(
						at(
							await priceList(
								transport,
								`https://prices.azure.com/api/retail/prices?${query}`,
							),
							"Items",
						),
					).filter((row) => at(row, "unitOfMeasure") === "1M");
					return {
						micros: micros(
							Math.max(
								...[meters[0], ...meters].map((row) =>
									price(
										at(row, "retailPrice"),
										`a million request units in ${location}`,
									),
								),
							),
						),
						currency: "USD",
					};
				},
			};
		},
	},
	{
		slug: "digitalocean",
		title: "DigitalOcean (a Droplet)",
		limitVariable: "HOBO_DIGITALOCEAN_LIVE_MAX_USD",
		currency: "USD",
		entries: ["DIGITALOCEAN_TOKEN"],
		variables: ["HOBO_DIGITALOCEAN_LIVE_REGION", "HOBO_DIGITALOCEAN_LIVE_SIZE"],
		open({ read, secret, deps }) {
			const region = read("HOBO_DIGITALOCEAN_LIVE_REGION");
			const size = read("HOBO_DIGITALOCEAN_LIVE_SIZE");
			const transport = createBoundedFetchTransport(deps);
			const credentialRef = ownerEntry("DIGITALOCEAN_TOKEN");
			const resolveCredential = async () => secret("DIGITALOCEAN_TOKEN");
			return {
				resolver: resolverOf(
					digitaloceanResolverRegistry({ resolveCredential }),
					DIGITALOCEAN_DROPLET_PRODUCT_ID,
				),
				transport,
				slot: "web",
				credentialRef,
				desired: { region, size, image: "ubuntu-24-04-x64" },
				settled: reportsReady,
				async quote() {
					const offered = (
						await readDropletSizes({
							transport,
							resolveCredential,
							credentialRef,
						})
					).find(({ slug }) => slug === size);
					if (!offered?.available || !offered.regions.includes(region))
						throw new CloudLaneFailure(`${size} is not offered in ${region}`);
					return {
						micros: offered.hourlyUsdMicros * BILLED_HOURS,
						currency: "USD",
					};
				},
			};
		},
	},
	{
		slug: "hetzner",
		title: "Hetzner Cloud (a server)",
		limitVariable: "HOBO_HETZNER_LIVE_MAX_EUR",
		currency: "EUR",
		entries: ["HCLOUD_TOKEN"],
		variables: ["HOBO_HETZNER_LIVE_LOCATION", "HOBO_HETZNER_LIVE_SERVER_TYPE"],
		open({ read, secret, deps }) {
			const location = read("HOBO_HETZNER_LIVE_LOCATION");
			const serverType = read("HOBO_HETZNER_LIVE_SERVER_TYPE");
			const transport = createBoundedFetchTransport(deps);
			return {
				resolver: resolverOf(
					hetznerResolverRegistry({
						resolveCredential: async () => secret("HCLOUD_TOKEN"),
					}),
					HETZNER_CLOUD_SERVER_PRODUCT_ID,
				),
				transport,
				slot: "web",
				credentialRef: ownerEntry("HCLOUD_TOKEN"),
				desired: { location, serverType, image: "ubuntu-24.04" },
				settled: reportsReady,
				async quote() {
					const pricing = at(
						await priceList(transport, hetznerApiUrl("/v1/pricing"), {
							authorization: `Bearer ${secret("HCLOUD_TOKEN")}`,
						}),
						"pricing",
					);
					if (at(pricing, "currency") !== "EUR")
						throw new CloudLaneFailure("the price list is not in EUR");
					const hourly = (table: string, key: string, value: string) =>
						price(
							at(
								at(
									rows(
										at(
											rows(at(pricing, table)).find(
												(row) => at(row, key) === value,
											),
											"prices",
										),
									).find((row) => at(row, "location") === location),
									"price_hourly",
								),
								"gross",
							),
							`${value} in ${location}`,
						);
					return {
						micros: micros(
							(hourly("server_types", "name", serverType) +
								hourly("primary_ips", "type", "ipv4")) *
								BILLED_HOURS,
						),
						currency: "EUR",
					};
				},
			};
		},
	},
	{
		slug: "hostinger",
		title: "Hostinger (a website in a hosting plan you own)",
		limitVariable: "HOBO_HOSTINGER_LIVE_MAX_USD",
		currency: "USD",
		entries: ["HOSTINGER_API_TOKEN"],
		variables: ["HOBO_HOSTINGER_LIVE_ORDER_ID", "HOBO_HOSTINGER_LIVE_DOMAIN"],
		open({ read, secret, deps }) {
			const domain = read("HOBO_HOSTINGER_LIVE_DOMAIN");
			if (!DOMAIN.test(domain))
				throw new CloudLaneFailure(
					"HOBO_HOSTINGER_LIVE_DOMAIN must be a lower-case domain such as lane.example.com",
				);
			return {
				resolver: resolverOf(
					hostingerResolverRegistry({
						resolveCredential: async () => secret("HOSTINGER_API_TOKEN"),
					}),
					HOSTINGER_WEB_HOSTING_PRODUCT_ID,
				),
				transport: createBoundedFetchTransport(deps),
				slot: "web",
				credentialRef: ownerEntry("HOSTINGER_API_TOKEN"),
				desired: {
					domain,
					orderId: Number(read("HOBO_HOSTINGER_LIVE_ORDER_ID")),
				},
				recordedId: domain,
				settled: reportsReady,
				quote: async () => ({ micros: 0, currency: "USD" }),
			};
		},
	},
];
