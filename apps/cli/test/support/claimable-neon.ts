import { createHash } from "node:crypto";
import type { JsonObject } from "@hobo/core";

const EXPIRES_AT = "2099-01-01T00:00:00.000Z";

type Project = {
	readonly id: string;
	readonly assertion: string;
	readonly databaseUrl: string;
	state: "unclaimed" | "transferring" | "reconciled" | "expired";
	tokens: Set<string>;
	codes: number;
};

type Call = Readonly<{
	method: string;
	path: string;
	authorization?: string;
	body: string;
}>;

type Answer = Readonly<{ status: number; body: JsonObject }>;

const refuse = (status: number, code: string): Answer => ({
	status,
	body: {
		error: {
			code,
			origin: "proxy",
			message: `The stand-in answered ${code}.`,
			retryable: false,
			request_id: "req_synthetic",
		},
	},
});

export function fakeClaimableNeon(
	databaseUrlFor: (index: number) => string = (index) =>
		`postgresql://neondb_owner:fixture@ep-fake-00000${index}-pooler.c-2.us-east-2.aws.neon.tech/neondb?sslmode=require`,
) {
	const calls: string[] = [];
	const projects: Project[] = [];

	function respond(call: Call): Answer {
		const route = `${call.method} ${call.path}`;
		calls.push(route);
		if (route === "POST /v1/agent/identity") {
			const index = projects.length + 1;
			const project: Project = {
				id: `quiet-fog-0000000${index}`,
				assertion: `synthetic-assertion-${index}`,
				databaseUrl: databaseUrlFor(index),
				state: "unclaimed",
				tokens: new Set(),
				codes: 0,
			};
			projects.push(project);
			return {
				status: 201,
				body: {
					registration_id: `reg_${index}`,
					identity_assertion: project.assertion,
					project: {
						id: project.id,
						branch_id: `br-quiet-fog-${index}`,
						region_id: "aws-us-east-2",
						expires_at: EXPIRES_AT,
					},
					capabilities: [
						{
							capability: "postgres",
							granted: true,
							scopes: ["postgres.read", "postgres.write"],
						},
					],
				},
			};
		}
		if (route === "POST /v1/oauth2/token") {
			const assertion = new URLSearchParams(call.body).get("assertion");
			const project = projects.find((held) => held.assertion === assertion);
			if (project === undefined) return refuse(400, "invalid_grant");
			if (project.state === "reconciled") return refuse(400, "project_claimed");
			if (project.state === "expired") return refuse(400, "project_expired");
			const token = createHash("sha256")
				.update(`${project.assertion}:${calls.length}`)
				.digest("hex");
			project.tokens.add(token);
			return {
				status: 200,
				body: {
					access_token: token,
					token_type: "Bearer",
					expires_in: 900,
					scope:
						project.state === "unclaimed" ? "postgres.read postgres.write" : "",
				},
			};
		}
		const [, id, resource] =
			/^\/v1\/projects\/([a-z0-9-]+)\/(credentials|claim)$/u.exec(call.path) ??
			[];
		const project = projects.find((held) => held.id === id);
		if (project === undefined) return refuse(404, "invalid_request");
		if (!project.tokens.has(call.authorization?.replace("Bearer ", "") ?? ""))
			return refuse(401, "unauthorized");
		if (call.method === "GET" && resource === "credentials")
			return project.state === "unclaimed"
				? {
						status: 200,
						body: {
							project_id: project.id,
							branch_id: "br-quiet-fog",
							database_url: project.databaseUrl,
							expires_at: EXPIRES_AT,
							services: {},
						},
					}
				: refuse(403, "scope_insufficient");
		if (call.method === "POST" && resource === "claim") {
			if (project.state === "transferring")
				return refuse(409, "claim_in_progress");
			project.codes += 1;
			const code = `${project.id.slice(-4)}-${2344 + project.codes}`;
			return {
				status: 200,
				body: {
					user_code: code,
					verification_uri: "https://claimable.neon.tech/claim",
					verification_uri_complete: `https://claimable.neon.tech/claim?user_code=${code}`,
					expires_in: 900,
					interval: 5,
				},
			};
		}
		return refuse(404, "invalid_request");
	}

	return {
		calls,
		projects,
		respond,
		registrations: () => projects.length,
		fetch: (async (input, init) => {
			const answer = respond({
				method: init?.method ?? "GET",
				path: new URL(String(input)).pathname,
				authorization:
					new Headers(init?.headers).get("authorization") ?? undefined,
				body: String(init?.body ?? ""),
			});
			return Response.json(answer.body, { status: answer.status });
		}) as typeof globalThis.fetch,
	};
}
