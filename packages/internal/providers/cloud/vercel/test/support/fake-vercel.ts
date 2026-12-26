import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { heldToPact } from "@hobo/testing-conformance/cloud";

export const FAKE_TEAM = "team_hobo";

export interface FakeTeam {
	readonly projects: Map<string, JsonObject>;
	readonly deployments: Map<string, JsonObject>;
	readonly globalConfigs: Map<string, JsonObject>;
	readonly stores: Map<string, JsonObject>;
	readonly schedules: Map<string, JsonObject>;
}

export function emptyTeam(): FakeTeam {
	return {
		projects: new Map(),
		deployments: new Map(),
		globalConfigs: new Map(),
		stores: new Map(),
		schedules: new Map(),
	};
}

export function inventoryOf(team: FakeTeam): string {
	return JSON.stringify(
		Object.entries(team).map(([kind, items]) => [kind, [...items.entries()]]),
	);
}

export function fakeProject(
	id: string,
	name: string,
	settings: JsonObject = {},
): JsonObject {
	return {
		id,
		name,
		accountId: FAKE_TEAM,
		framework: null,
		createdAt: 1,
		updatedAt: 1,
		...settings,
	};
}

export function fakeDeployment(
	id: string,
	projectId: string,
	details: JsonObject,
): JsonObject {
	return {
		id,
		name: "site",
		projectId,
		ownerId: FAKE_TEAM,
		team: { id: FAKE_TEAM, name: "HoBo", slug: "hobo" },
		target: null,
		readyState: "READY",
		status: "READY",
		source: "api",
		url: `${id.replace("_", "-")}.vercel.app`,
		meta: {},
		alias: [],
		createdAt: 1,
		ready: 1,
		...details,
	};
}

export function fakeStore(
	id: string,
	name: string,
	projectsMetadata: readonly JsonObject[],
): JsonObject {
	return {
		id,
		name,
		type: "blob",
		region: "iad1",
		access: "private",
		ownerId: FAKE_TEAM,
		billingState: "active",
		count: 0,
		projectsMetadata: [...projectsMetadata],
	};
}

export function fakeConnection(id: string, projectId: string): JsonObject {
	return {
		id,
		projectId,
		environments: ["production"],
		environmentVariables: ["BLOB_STORE_ID"],
	};
}

function answer(status: number, body: JsonValue): TransportResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

const NO_CONTENT: TransportResponse = { status: 204, headers: {}, body: "" };
const missing = () => answer(404, { error: { code: "not_found" } });

interface FakeCall {
	readonly method: string;
	readonly path: readonly string[];
	readonly body: JsonObject;
	readonly mint: (prefix: string) => string;
}

function answerItem(
	items: Map<string, JsonObject>,
	id: string,
	call: FakeCall,
	wrap: (item: JsonObject) => JsonObject = (item) => item,
	deleted = NO_CONTENT,
): TransportResponse {
	const found = items.get(id);
	if (found === undefined) return missing();
	if (call.method === "GET") return answer(200, wrap(found));
	if (call.method === "DELETE") {
		items.delete(id);
		return deleted;
	}
	const updated = { ...found, ...call.body };
	items.set(id, updated);
	return answer(200, wrap(updated));
}

function answerProjects(team: FakeTeam, call: FakeCall): TransportResponse {
	const [, , selector, listing] = call.path;
	if (selector === undefined) {
		const id = call.mint("prj");
		const project = fakeProject(id, String(call.body.name), call.body);
		team.projects.set(id, project);
		return answer(200, project);
	}
	const id =
		[...team.projects.values()].find((item) => item.name === selector)?.id ??
		selector;
	if (listing === "env") {
		const project = team.projects.get(String(id));
		return project === undefined
			? missing()
			: answer(200, {
					envs: project.environmentVariables ?? [],
					pagination: { count: 1, next: null, prev: null },
				});
	}
	return answerItem(team.projects, String(id), call);
}

function gitMeta(body: JsonObject): JsonObject {
	const source = body.gitSource;
	return isJsonObject(source)
		? {
				githubCommitSha: source.sha ?? null,
				githubOrg: source.org ?? null,
				githubRepo: source.repo ?? null,
			}
		: {};
}

function answerDeployments(team: FakeTeam, call: FakeCall): TransportResponse {
	const [version, , id, listing] = call.path;
	if (listing === "builds")
		return answer(200, {
			builds: [{ entrypoint: FAKE_ENTRY, output: [{ type: "lambda" }] }],
		});
	if (version === "v7")
		return answer(200, {
			deployments: [...team.deployments.values()].map((item) => ({
				uid: item.id ?? null,
				meta: item.meta ?? null,
			})),
			pagination: { next: null },
		});
	if (id !== undefined)
		return answerItem(
			team.deployments,
			id,
			call,
			undefined,
			answer(200, { uid: id, state: "DELETED" }),
		);
	const minted = call.mint("dpl");
	const { meta, name, project, target, files } = call.body;
	const deployment = fakeDeployment(minted, String(project), {
		name: name ?? "",
		target: target ?? null,
		meta: Object.assign({}, isJsonObject(meta) && meta, gitMeta(call.body)),
		files: files ?? [],
	});
	team.deployments.set(minted, deployment);
	return answer(200, deployment);
}

function answerServedFile(team: FakeTeam, url: URL): TransportResponse {
	const served = [...team.deployments.values()].find(
		(item) => item.url === url.hostname,
	)?.files;
	const file = isJsonArray(served)
		? served.find(
				(item) => isJsonObject(item) && `/${item.file}` === url.pathname,
			)
		: undefined;
	return isJsonObject(file)
		? { status: 200, headers: {}, body: String(file.data) }
		: missing();
}

function answerGlobalConfigs(
	team: FakeTeam,
	call: FakeCall,
): TransportResponse {
	const [, , id] = call.path;
	if (id !== undefined) return answerItem(team.globalConfigs, id, call);
	if (call.method === "GET")
		return answer(200, [...team.globalConfigs.values()]);
	const minted = call.mint("ecfg");
	const config = {
		...call.body,
		id: minted,
		ownerId: FAKE_TEAM,
		digest: "digest",
		itemCount: 0,
		sizeInBytes: 2,
		createdAt: 1,
		updatedAt: 1,
	};
	team.globalConfigs.set(minted, config);
	return answer(201, config);
}

function answerConnections(
	store: JsonObject,
	call: FakeCall,
	connectionId: string | undefined,
): JsonObject {
	const connections = isJsonArray(store.projectsMetadata)
		? store.projectsMetadata
		: [];
	const environments = call.body.envVarEnvironments ?? [];
	if (connectionId === undefined)
		return {
			...store,
			projectsMetadata: [
				...connections,
				{
					...fakeConnection(call.mint("conn"), String(call.body.projectId)),
					environments,
				},
			],
		};
	return {
		...store,
		projectsMetadata: connections.flatMap((item) => {
			if (!isJsonObject(item) || item.id !== connectionId) return [item];
			return call.method === "DELETE" ? [] : [{ ...item, environments }];
		}),
	};
}

function answerStores(team: FakeTeam, call: FakeCall): TransportResponse {
	const [, , , first, second, connectionId] = call.path;
	const wrap = (store: JsonObject) => ({ store });
	if (first === undefined)
		return answer(200, { stores: [...team.stores.values()] });
	if (first === "blob") {
		if (second !== undefined)
			return answerItem(
				team.stores,
				second,
				call,
				wrap,
				answer(200, { id: second }),
			);
		const id = call.mint("store").replace("store_", "store_h");
		const store = {
			...fakeStore(id, String(call.body.name), []),
			...call.body,
		};
		team.stores.set(id, store);
		return answer(200, wrap(store));
	}
	const store = team.stores.get(first);
	if (store === undefined) return missing();
	if (second === "connections") {
		team.stores.set(first, answerConnections(store, call, connectionId));
		if (call.method === "DELETE") return NO_CONTENT;
	}
	return answer(200, wrap(team.stores.get(first) ?? store));
}

export const FAKE_ENTRY = "api/queue.ts";

export function fakeSchedule(
	projectId: string,
	{ name, cron, topic }: Record<"name" | "cron" | "topic", string>,
): JsonObject {
	return {
		ownerId: FAKE_TEAM,
		projectId,
		name,
		namespace: "default",
		source: "static",
		timezone: "UTC",
		jitter: 1,
		expression: { type: "cron", cron },
		target: { type: "queue", topic },
		state: "inactive",
		updatedAt: 1,
	};
}

function answerSchedule(team: FakeTeam, call: FakeCall): TransportResponse {
	const [, , name, action] = call.path;
	const schedule = team.schedules.get(String(name));
	if (schedule === undefined) return missing();
	if (call.method === "POST")
		team.schedules.set(String(name), {
			...schedule,
			state: action === "enable" ? "active" : "inactive",
		});
	return answer(200, team.schedules.get(String(name)) ?? null);
}

function answerRepository(team: FakeTeam, url: URL): TransportResponse {
	if (!url.pathname.endsWith("/vercel.json"))
		return { status: 200, headers: {}, body: "export default () => {};" };
	const declared = [...team.schedules.values()].map((schedule) => {
		const { name, expression, target } = schedule;
		return [
			String(name),
			{
				schedule: isJsonObject(expression) ? (expression.cron ?? "") : "",
				topic: isJsonObject(target) ? (target.topic ?? "") : "",
			},
		] as const;
	});
	const topics = declared.map(([, { topic }]) => ({
		type: "queue/v2beta",
		topic,
	}));
	return answer(200, {
		crons: [],
		routes: [],
		functions: { [FAKE_ENTRY]: { experimentalTriggers: topics } },
		schedules: Object.fromEntries(declared),
	});
}

export function createFakeVercel(team: FakeTeam): HttpTransport {
	let minted = 0;
	const mint = (prefix: string) => {
		minted += 1;
		return `${prefix}_new${minted}`;
	};
	return heldToPact(
		new URL("../../contracts/", import.meta.url),
		async (request) => {
			const url = new URL(request.url);
			if (url.hostname.endsWith(".vercel.app"))
				return answerServedFile(team, url);
			const call = {
				method: request.method,
				path: url.pathname.split("/").slice(1).map(decodeURIComponent),
				body: request.body === undefined ? {} : parseJsonObject(request.body),
				mint,
			};
			if (url.hostname === "api.github.com") return answerRepository(team, url);
			if (url.hostname === "vercel-schedules.com")
				return answerSchedule(team, call);
			if (url.pathname === "/api/v2/sandboxes")
				return answer(200, {
					pagination: { count: 0, next: null },
					sandboxes: [],
				});
			switch (call.path[1]) {
				case "teams":
					return answer(200, {
						id: FAKE_TEAM,
						slug: "hobo",
						name: "HoBo",
						billing: { plan: "pro" },
					});
				case "projects":
					return answerProjects(team, call);
				case "deployments":
					return answerDeployments(team, call);
				case "global-config":
					return answerGlobalConfigs(team, call);
				case "storage":
					return answerStores(team, call);
				default:
					return missing();
			}
		},
	);
}
