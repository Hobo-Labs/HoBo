import { createServer, type IncomingMessage } from "node:http";
import { isJsonString } from "@hobo/core/json";
import { guardLoopbackRequests } from "@hobo/core/loopback";

type StubJson =
	| string
	| number
	| boolean
	| null
	| readonly StubJson[]
	| { readonly [key: string]: StubJson | undefined };

export type StubBody = {
	readonly email?: string;
	readonly organization?: string;
	readonly slug?: string;
	readonly projectDescription?: string;
	readonly metadata?: readonly {
		readonly key: string;
		readonly value: string;
	}[];
	readonly workspaceId?: string;
	readonly environment?: string;
	readonly name?: string;
	readonly roles?: readonly { readonly role?: string }[];
	readonly boundIssuer?: string;
	readonly boundAudiences?: string;
	readonly boundSubject?: string;
	readonly boundClaims?: Readonly<Record<string, string>>;
};

export type StubInfisical = {
	readonly url: string;
	readonly bootstrapped: () => boolean;
	readonly projects: { id: string; slug: string; description?: string }[];
	readonly folders: { projectId: string; environment: string; name: string }[];
	readonly identities: {
		id: string;
		name: string;
		projectId?: string;
		role?: string;
		metadata?: NonNullable<StubBody["metadata"]>;
		oidc?: StubBody;
	}[];
	readonly bodies: string[];
	readonly patches: string[];
	readonly adminToken: () => string;
	close(): Promise<void>;
};

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

export async function startStubInfisical(): Promise<StubInfisical> {
	let bootstrapped = false;
	let adminToken: string | undefined;
	let adminIdentity: string | undefined;
	const projects: StubInfisical["projects"] = [];
	const folders: StubInfisical["folders"] = [];
	const identities: StubInfisical["identities"] = [];
	const bodies: string[] = [];
	const patches: string[] = [];
	let counter = 0;
	const next = (prefix: string) => `${prefix}-${++counter}`;

	const server = createServer(
		guardLoopbackRequests(async (request, response) => {
			const raw = await bodyOf(request);
			bodies.push(raw);
			const body: StubBody = raw ? JSON.parse(raw) : {};
			const send = (status: number, payload: StubJson) => {
				response.writeHead(status, { "content-type": "application/json" });
				response.end(JSON.stringify(payload));
			};
			const path = request.url ?? "/";
			if (request.method === "POST" && path === "/api/v1/admin/bootstrap") {
				if (bootstrapped)
					return send(400, {
						reqId: "req-1",
						statusCode: 400,
						error: "BadRequest",
					});
				bootstrapped = true;
				adminToken = `stub-admin-token-${next("t")}`;
				adminIdentity = next("bootstrap-identity");
				identities.push({ id: adminIdentity, name: "Instance Admin Identity" });
				return send(200, {
					message: "Successfully bootstrapped instance",
					user: { id: "user-1", email: body.email, superAdmin: true },
					organization: { id: "org-1", name: body.organization, slug: "hobo" },
					identity: {
						id: adminIdentity,
						name: "Instance Admin Identity",
						credentials: { token: adminToken },
					},
				});
			}
			const live = identities.some((identity) => identity.id === adminIdentity);
			if (
				adminToken === undefined ||
				request.headers.authorization !== `Bearer ${adminToken}` ||
				!live
			)
				return send(401, {
					reqId: "req-401",
					statusCode: 401,
					error: "Unauthorized",
				});

			const missing = () => send(404, { reqId: "req-404", statusCode: 404 });
			const refused = () =>
				send(400, { reqId: "req-400", statusCode: 400, error: "BadRequest" });
			const url = new URL(path, "http://stub.invalid");
			const bySlug = /^\/api\/v1\/projects\/slug\/([^/]+)$/u.exec(path);
			if (request.method === "GET" && bySlug) {
				const project = projects.find((entry) => entry.slug === bySlug[1]);
				if (!project) return missing();
				return send(200, { ...project, type: "secret-manager" });
			}
			if (request.method === "GET" && url.pathname === "/api/v2/folders") {
				return send(200, {
					folders: folders.filter(
						(folder) =>
							folder.projectId === url.searchParams.get("projectId") &&
							folder.environment === url.searchParams.get("environment"),
					),
				});
			}
			const members =
				/^\/api\/v1\/projects\/([^/]+)\/memberships\/identities$/u.exec(
					url.pathname,
				);
			if (request.method === "GET" && members) {
				const offset = Number(url.searchParams.get("offset"));
				const limit = Number(url.searchParams.get("limit"));
				const found = identities.filter(
					(entry) => entry.projectId === members[1],
				);
				return send(200, {
					identityMemberships: found
						.slice(offset, offset + limit)
						.map(({ id, name, projectId, role }) => ({
							identityId: id,
							roles: [{ role }],
							identity: { id, name, projectId },
						})),
					totalCount: found.length,
				});
			}
			if (
				request.method === "POST" &&
				path === "/api/v1/projects" &&
				projects.some((entry) => entry.slug === body.slug)
			)
				return refused();
			if (
				request.method === "POST" &&
				path === "/api/v1/folders" &&
				folders.some(
					(folder) =>
						folder.projectId === body.workspaceId &&
						folder.environment === body.environment &&
						folder.name === body.name,
				)
			)
				return refused();
			if (request.method === "POST" && path === "/api/v1/projects") {
				const id = next("proj");
				projects.push({
					id,
					slug: String(body.slug),
					...(body.projectDescription === undefined
						? undefined
						: { description: body.projectDescription }),
				});
				return send(200, { project: { id, slug: body.slug, orgId: "org-1" } });
			}
			if (request.method === "POST" && path === "/api/v1/folders") {
				folders.push({
					projectId: String(body.workspaceId),
					environment: String(body.environment),
					name: String(body.name),
				});
				return send(200, { folder: { id: next("folder"), name: body.name } });
			}
			const describedIdentity =
				/^\/api\/v1\/projects\/([^/]+)\/identities\/([^/]+)$/u.exec(path);
			if (request.method === "GET" && describedIdentity) {
				const identity = identities.find(
					(entry) =>
						entry.projectId === describedIdentity[1] &&
						entry.id === describedIdentity[2],
				);
				if (!identity) return missing();
				const { id, name, projectId, metadata } = identity;
				return send(200, {
					identity: { id, name, projectId, metadata: metadata ?? [] },
				});
			}
			const projectIdentity =
				/^\/api\/v1\/projects\/([^/]+)\/identities$/u.exec(path);
			if (request.method === "POST" && projectIdentity) {
				const id = next("identity");
				const first = body.roles?.[0] ?? {};
				identities.push({
					id,
					name: String(body.name),
					projectId: projectIdentity[1] ?? "",
					role: String(first.role),
					metadata: body.metadata ?? [],
				});
				return send(200, { identity: { id, name: body.name } });
			}
			const oidc = /^\/api\/v1\/auth\/oidc-auth\/identities\/([^/]+)$/u.exec(
				path,
			);
			if (request.method === "GET" && oidc) {
				const identity = identities.find((entry) => entry.id === oidc[1]);
				if (!identity) return missing();
				if (!identity.oidc) return refused();
				return send(200, {
					identityOidcAuth: { id: "oidc", identityId: identity.id },
				});
			}
			if (request.method === "POST" && oidc) {
				const identity = identities.find((entry) => entry.id === oidc[1]);
				if (!identity) return send(404, { reqId: "req-404", statusCode: 404 });
				if (identity.oidc) return refused();
				identity.oidc = body;
				return send(200, {
					identityOidcAuth: { id: next("oidc"), identityId: identity.id },
				});
			}
			if (request.method === "PATCH" && oidc) {
				const identity = identities.find((entry) => entry.id === oidc[1]);
				if (!identity?.oidc)
					return send(404, { reqId: "req-404", statusCode: 404 });
				identity.oidc = body;
				patches.push(identity.id);
				return send(200, {
					identityOidcAuth: { id: next("oidc"), identityId: identity.id },
				});
			}
			const one = /^\/api\/v1\/identities\/([^/]+)$/u.exec(path);
			if (one) {
				const index = identities.findIndex((entry) => entry.id === one[1]);
				if (index < 0) return send(404, { reqId: "req-404", statusCode: 404 });
				const identity = identities[index];
				if (request.method === "DELETE") identities.splice(index, 1);
				return send(200, {
					identity: { id: identity?.id, name: identity?.name },
				});
			}
			return send(404, { reqId: "req-404", statusCode: 404 });
		}),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || isJsonString(address))
		throw new Error("stub Infisical is not listening on a TCP port");
	return {
		url: `http://127.0.0.1:${address.port}`,
		bootstrapped: () => bootstrapped,
		projects,
		folders,
		identities,
		bodies,
		patches,
		adminToken: () => adminToken ?? "",
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
