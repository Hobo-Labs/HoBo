import { createHash, randomBytes } from "node:crypto";
import {
	GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID,
	gcpResolverRegistry,
} from "@hobo/cloud-gcp";
import {
	createBoundedFetchTransport,
	parseResolveRequest,
	type ResolveRequest,
} from "@hobo/core";
import { cloneAsJson, type JsonObject, type JsonValue } from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { NEON_MANAGED_POSTGRES_PRODUCT_ID } from "@hobo/data-neon";

import { LaneFailure, type ManagedPostgres } from "./managed-postgres-lane.js";
import type { PostgresSession } from "./postgres-session.js";

const REQUEST_TIMEOUT_MS = 120_000;
const MAX_PAGES = 100;
const OPERATION_POLLS = 100;
const OPERATION_POLL_MS = 15_000;

export interface ProviderDeps {
	readonly fetchImpl: typeof fetch;
	readonly sleep: (ms: number) => Promise<void>;
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

interface Answer {
	readonly status: number;
	readonly body: JsonObject;
}

function createApi(
	label: string,
	base: string,
	token: string,
	{ fetchImpl }: ProviderDeps,
) {
	return async function call(
		method: Method,
		path: string,
		what: string,
		accept: readonly number[],
		payload?: JsonObject,
	): Promise<Answer> {
		let response: Response;
		try {
			response = await fetchImpl(`${base}${path}`, {
				method,
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				headers: {
					accept: "application/json",
					authorization: `Bearer ${token}`,
					...(payload ? { "content-type": "application/json" } : undefined),
				},
				...(payload ? { body: JSON.stringify(payload) } : undefined),
			});
		} catch {
			throw new LaneFailure(`${label} did not answer the request to ${what}`);
		}
		if (!accept.includes(response.status))
			throw new LaneFailure(
				`${label} answered ${response.status} to the request to ${what}`,
			);
		const body = cloneAsJson(await response.json().catch(() => ({})));
		return { status: response.status, body: isJsonObject(body) ? body : {} };
	};
}

function field(value: JsonValue | undefined, ...path: readonly string[]) {
	let current = value;
	for (const key of path)
		current = isJsonObject(current) ? current[key] : undefined;
	return current;
}

function text(what: string, value: JsonValue | undefined): string {
	if (!isJsonString(value) || value === "")
		throw new LaneFailure(`the provider's answer has no ${what}`);
	return value;
}

function items(what: string, value: JsonValue | undefined) {
	if (!isJsonArray(value))
		throw new LaneFailure(`the provider's answer has no list of ${what}`);
	return value;
}

async function findByName(
	name: string,
	readPage: (cursor: string | undefined) => Promise<{
		readonly rows: readonly JsonValue[];
		readonly next: JsonValue | undefined;
	}>,
): Promise<readonly string[]> {
	const found: string[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const { rows, next } = await readPage(cursor);
		for (const row of rows)
			if (field(row, "name") === name)
				found.push(text("project id", field(row, "id")));
		if (!isJsonString(next) || next === "" || next === cursor) return found;
		cursor = next;
	}
	throw new LaneFailure("the provider's project list did not end");
}

export function neonPostgres(
	site: { readonly organizationId: string; readonly region: string },
	token: string,
	deps: ProviderDeps,
): ManagedPostgres {
	const call = createApi(
		"Neon",
		"https://console.neon.tech/api/v2",
		token,
		deps,
	);
	return {
		product: NEON_MANAGED_POSTGRES_PRODUCT_ID,
		async provision(name, created) {
			const { body } = await call(
				"POST",
				"/projects",
				"create a project",
				[201],
				{
					project: {
						name,
						org_id: site.organizationId,
						region_id: site.region,
					},
				},
			);
			created(text("project id", field(body, "project", "id")));
			const [uri] = items("connection URIs", body.connection_uris);
			const parameters = field(uri, "connection_parameters");
			return {
				host: text("direct host", field(parameters, "host")),
				port: 5432,
				database: text("database", field(parameters, "database")),
				user: text("role", field(parameters, "role")),
				password: text("password", field(parameters, "password")),
				certificateNamesHost: true,
			};
		},
		find: (name) =>
			findByName(name, async (cursor) => {
				const query = new URLSearchParams({
					org_id: site.organizationId,
					search: name,
					limit: "100",
					...(cursor === undefined ? undefined : { cursor }),
				});
				const { body } = await call(
					"GET",
					`/projects?${query}`,
					"list projects",
					[200],
				);
				const rows = items("projects", body.projects);
				const unlisted = [body.unavailable, body.unavailable_project_ids];
				if (unlisted.some((ids) => isJsonArray(ids) && ids.length > 0))
					throw new LaneFailure("Neon's project list is incomplete");
				return {
					rows,
					next:
						rows.length === 0 ? undefined : field(body, "pagination", "cursor"),
				};
			}),
		async remove(id) {
			await call(
				"DELETE",
				`/projects/${encodeURIComponent(id)}`,
				"delete the project",
				[200, 404],
			);
		},
	};
}

export function prismaPostgres(
	site: { readonly region: string },
	token: string,
	deps: ProviderDeps,
): ManagedPostgres {
	const call = createApi("Prisma", "https://api.prisma.io/v1", token, deps);
	return {
		product: "prisma.postgres/v1",
		async provision(name, created) {
			const { body } = await call(
				"POST",
				"/projects",
				"create a project",
				[201],
				{ name, region: site.region, createDatabase: true },
			);
			created(text("project id", field(body, "data", "id")));
			const direct = items(
				"connections",
				field(body, "data", "database", "connections"),
			)
				.map((row) => field(row, "endpoints", "direct", "connectionString"))
				.find(isJsonString);
			const url = URL.parse(text("direct connection string", direct));
			if (url === null)
				throw new LaneFailure("the direct connection string is not a URL");
			return {
				host: url.hostname,
				port: Number(url.port || 5432),
				database: decodeURIComponent(url.pathname.slice(1)),
				user: decodeURIComponent(url.username),
				password: decodeURIComponent(url.password),
				certificateNamesHost: true,
			};
		},
		find: (name) =>
			findByName(name, async (cursor) => {
				const query = new URLSearchParams({
					limit: "100",
					...(cursor === undefined ? undefined : { cursor }),
				});
				const { body } = await call(
					"GET",
					`/projects?${query}`,
					"list projects",
					[200],
				);
				return {
					rows: items("projects", body.data),
					next:
						field(body, "pagination", "hasMore") === true
							? text("next cursor", field(body, "pagination", "nextCursor"))
							: undefined,
				};
			}),
		async remove(id) {
			const project = `/projects/${encodeURIComponent(id)}`;
			const refused = 400;
			const { status } = await call("DELETE", project, "delete the project", [
				204,
				404,
				refused,
			]);
			if (status !== refused) return;
			const { body } = await call(
				"GET",
				`${project}/databases?limit=100`,
				"list the project's databases",
				[200],
			);
			for (const row of items("databases", body.data))
				await call(
					"DELETE",
					`/databases/${encodeURIComponent(text("database id", field(row, "id")))}`,
					"delete the database",
					[204, 403, 404],
				);
			await call("DELETE", project, "delete the emptied project", [204, 404]);
		},
	};
}

export function cloudSqlPostgres(
	site: {
		readonly projectId: string;
		readonly region: string;
		readonly tier: string;
		readonly clientCidr: string;
	},
	token: string,
	deps: ProviderDeps,
): ManagedPostgres {
	const call = createApi(
		"Cloud SQL",
		`https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(site.projectId)}`,
		token,
		deps,
	);
	const wait = () => deps.sleep(OPERATION_POLL_MS);
	const resolver = gcpResolverRegistry({
		projectId: site.projectId,
		resolveCredential: async () => token,
		operationPoll: { attempts: OPERATION_POLLS, beforeAttempt: wait },
	}).get(GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID);
	if (resolver === undefined)
		throw new Error("@hobo/cloud-gcp has no Cloud SQL for PostgreSQL resolver");
	const transport = createBoundedFetchTransport({ fetchImpl: deps.fetchImpl });
	const request = (name: string): ResolveRequest =>
		parseResolveRequest({
			ref: {
				slot: "data",
				productId: GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID,
				logicalId: name,
			},
			desired: {
				region: site.region,
				tier: site.tier,
				storageGb: 10,
				highAvailability: false,
				engineVersion: "POSTGRES_15",
			},
			credentialRef: "owner://GOOGLE_OAUTH_ACCESS_TOKEN",
			owner: `sha256:${createHash("sha256").update(name).digest("hex")}`,
		});
	const instancePath = (name: string) =>
		`/instances/${encodeURIComponent(name)}`;

	async function change(
		method: "POST" | "PATCH",
		path: string,
		what: string,
		payload: JsonObject,
	): Promise<void> {
		let { body } = await call(method, path, what, [200], payload);
		const operation = encodeURIComponent(text("operation", body.name));
		for (let poll = 0; body.status !== "DONE"; poll += 1) {
			if (poll === OPERATION_POLLS)
				throw new LaneFailure(`Cloud SQL did not finish to ${what}`);
			await wait();
			({ body } = await call("GET", `/operations/${operation}`, what, [200]));
		}
		if (body.error !== undefined)
			throw new LaneFailure(`Cloud SQL failed to ${what}`);
	}

	return {
		product: GCP_CLOUD_SQL_POSTGRES_PRODUCT_ID,
		async provision(name, created): Promise<PostgresSession> {
			const outcome = await resolver
				.reconcile(request(name), transport)
				.catch(() => {
					throw new LaneFailure("Cloud SQL did not create the instance");
				});
			created(name);
			if (outcome.outputs.operationConfirmed !== true)
				throw new LaneFailure("Cloud SQL did not finish creating the instance");
			const password = randomBytes(24).toString("base64url");
			await change(
				"PATCH",
				instancePath(name),
				"open the instance to the lane",
				{
					settings: {
						ipConfiguration: {
							ipv4Enabled: true,
							sslMode: "ENCRYPTED_ONLY",
							authorizedNetworks: [
								{ name: "hobo-live", value: site.clientCidr },
							],
						},
					},
				},
			);
			await change("POST", `${instancePath(name)}/users`, "create a user", {
				name: "hobo_live",
				password,
			});
			const { body } = await call(
				"GET",
				instancePath(name),
				"read the instance",
				[200],
			);
			const sharedAuthority =
				field(body, "settings", "ipConfiguration", "serverCaMode") ===
				"GOOGLE_MANAGED_CAS_CA";
			const address = items("addresses", body.ipAddresses).find(
				(row) => field(row, "type") === "PRIMARY",
			);
			return {
				host: sharedAuthority
					? text("DNS name", body.dnsName).replace(/\.$/u, "")
					: text("public address", field(address, "ipAddress")),
				port: 5432,
				database: "postgres",
				user: "hobo_live",
				password,
				ca: text(
					"server certificate authority",
					field(body, "serverCaCert", "cert"),
				),
				certificateNamesHost: sharedAuthority,
			};
		},
		async find(name) {
			const { status } = await call(
				"GET",
				instancePath(name),
				"read the instance",
				[200, 404],
			);
			return status === 404 ? [] : [name];
		},
		async remove(id) {
			await resolver.delete(request(id), transport).catch(() => {
				throw new LaneFailure("Cloud SQL did not confirm the deletion");
			});
		},
	};
}
