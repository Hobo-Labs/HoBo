import type { HttpTransport, JsonObject, TransportRequest } from "@hobo/core";
import {
	type ClaimableNeonIntent,
	type ClaimableNeonIntentStore,
	createClaimableNeonClient,
} from "../src/claimable-client.js";

export const NOW = Date.parse("2026-12-26T12:00:00.000Z");
export const EXPIRES_AT = "2026-12-29T12:00:00.000Z";
export const PROJECT_ID = "quiet-fog-12345678";
export const ASSERTION = "synthetic-identity-assertion";
export const ACCESS_TOKEN = "synthetic-access-token";
export const IDENTITY = { projectId: PROJECT_ID, assertion: ASSERTION };
export const DATABASE_URL =
	"postgresql://neondb_owner:synthetic@ep-quiet-fog-123456-pooler.c-2.us-east-2.aws.neon.tech/neondb?sslmode=require";
export const REGISTRATION = {
	source: "hobo-test",
	idempotencyKey: "hobo:test:database",
};

export type OwnerPhase =
	| "unclaimed"
	| "transferring"
	| "accepted"
	| "reconciled"
	| "expired";

type Answer = { readonly status: number; readonly body: JsonObject };

const refuse = (
	status: number,
	code: string,
	message: string,
	retryable = false,
): Answer => ({
	status,
	body: {
		error: {
			code,
			origin: "proxy",
			message,
			retryable,
			request_id: "req_synthetic",
		},
	},
});

export function fakeClaimableNeon() {
	const requests: TransportRequest[] = [];
	const issued = new Map<string, "project" | "poll">();
	let registrations = 0;
	let codes = 0;
	const world = {
		requests,
		phase: "unclaimed" as OwnerPhase,
		postgresGranted: true,
		databaseUrl: DATABASE_URL,
		fault: undefined as
			| ((request: TransportRequest) => Answer | "lost" | undefined)
			| undefined,
		get registrations() {
			return registrations;
		},
		sent: (method: string, path: string) =>
			requests.filter(
				(request) =>
					request.method === method && new URL(request.url).pathname === path,
			).length,
		continueToNeon() {
			world.phase = "transferring";
			issued.clear();
		},
		honour(token: string) {
			issued.set(token, world.phase === "unclaimed" ? "project" : "poll");
		},
		http: (async (request) => {
			requests.push(request);
			const answer = world.fault?.(request) ?? respond(request);
			if (answer === "lost") throw new Error("the connection was lost");
			return {
				status: answer.status,
				headers: { "content-type": "application/json" },
				body: JSON.stringify(answer.body),
			};
		}) satisfies HttpTransport,
	};

	const ended = (): Answer | undefined =>
		world.phase === "reconciled"
			? refuse(400, "project_claimed", "The project transferred.")
			: world.phase === "expired"
				? refuse(400, "project_expired", "The unclaimed window closed.")
				: undefined;

	function respond(request: TransportRequest): Answer {
		const { pathname } = new URL(request.url);
		const route = `${request.method} ${pathname}`;
		if (route === "POST /v1/agent/identity") {
			registrations += 1;
			return {
				status: 201,
				body: {
					registration_id: "reg_synthetic",
					identity_assertion: ASSERTION,
					project: {
						id: PROJECT_ID,
						branch_id: "br-quiet-fog-123456",
						region_id: "aws-us-east-2",
						expires_at: EXPIRES_AT,
					},
					capabilities: [
						world.postgresGranted
							? {
									capability: "postgres",
									granted: true,
									scopes: ["postgres.read", "postgres.write"],
								}
							: {
									capability: "postgres",
									granted: false,
									reason: "requires_claim",
								},
					],
				},
			};
		}
		if (route === "POST /v1/oauth2/token") {
			const form = new URLSearchParams(request.body ?? "");
			if (form.get("assertion") !== ASSERTION)
				return refuse(400, "invalid_grant", "The assertion is not valid.");
			const dead = ended();
			if (dead !== undefined) return dead;
			const value =
				issued.size === 0 ? ACCESS_TOKEN : `${ACCESS_TOKEN}-${issued.size + 1}`;
			world.honour(value);
			return {
				status: 200,
				body: {
					access_token: value,
					token_type: "Bearer",
					expires_in: 900,
					scope:
						world.phase === "unclaimed" ? "postgres.read postgres.write" : "",
				},
			};
		}
		const authorization = Object.entries(request.headers).find(
			([name]) => name.toLowerCase() === "authorization",
		)?.[1];
		const access = issued.get(authorization?.replace("Bearer ", "") ?? "");
		if (access === undefined)
			return refuse(401, "unauthorized", "The credential did not verify.");
		switch (route) {
			case `GET /v1/projects/${PROJECT_ID}/credentials`:
				return access === "project"
					? {
							status: 200,
							body: {
								project_id: PROJECT_ID,
								branch_id: "br-quiet-fog-123456",
								database_url: world.databaseUrl,
								expires_at: EXPIRES_AT,
								services: {},
							},
						}
					: refuse(403, "scope_insufficient", "The token has no scope.");
			case `POST /v1/projects/${PROJECT_ID}/claim`: {
				codes += 1;
				const userCode = `ABCD-${2344 + codes}`;
				return {
					status: 200,
					body: {
						user_code: userCode,
						verification_uri: "https://claimable.neon.tech/claim",
						verification_uri_complete: `https://claimable.neon.tech/claim?user_code=${userCode}`,
						expires_in: 900,
						interval: 5,
					},
				};
			}
			case `GET /v1/projects/${PROJECT_ID}/claim`:
				return {
					status: 200,
					body: {
						state:
							world.phase === "accepted" || world.phase === "reconciled"
								? world.phase
								: "pending",
						expires_at: EXPIRES_AT,
						reconciled: world.phase === "reconciled",
					},
				};
			default:
				return refuse(404, "invalid_request", "No such endpoint.");
		}
	}
	return world;
}

export function intentStore() {
	const intents = new Map<string, ClaimableNeonIntent>();
	return {
		visibility: "private-custody",
		intents,
		async get(key) {
			return intents.get(key);
		},
		async claim(intent) {
			const held = intents.get(intent.key);
			if (held !== undefined && held.state !== "failed") return false;
			intents.set(intent.key, intent);
			return true;
		},
		async settle(intent) {
			intents.set(intent.key, intent);
		},
	} satisfies ClaimableNeonIntentStore & {
		readonly intents: ReadonlyMap<string, ClaimableNeonIntent>;
	};
}

export function clientFor(
	http: HttpTransport,
	options: {
		readonly store?: ClaimableNeonIntentStore;
		readonly clock?: () => number;
		readonly slept?: number[];
	} = {},
) {
	return createClaimableNeonClient({
		http,
		store: options.store ?? intentStore(),
		clock: options.clock ?? (() => NOW),
		sleep: async (ms) => {
			options.slept?.push(ms);
		},
	});
}
