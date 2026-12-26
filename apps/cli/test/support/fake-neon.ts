import { vi } from "vitest";

const HOUR_MS = 3_600_000;
const CREATES = new Set([
	"https://neon.new/api/v1/database",
	"https://claimable.neon.tech/v1/agent/identity",
]);

export const NEON_FIXTURE_ID = "01999999-0000-7000-8000-000000000001";
export const NEON_FIXTURE_CONNECTION =
	"postgresql://neondb_owner:fixture@ep-fake-000001-pooler.c-2.us-east-2.aws.neon.tech/neondb?sslmode=require";

export function fakeNeonApi(intercept?: (url: string) => Response | undefined) {
	const now = Date.now();
	const expiresAt = new Date(now + 72 * HOUR_MS).toISOString();
	const database = {
		id: NEON_FIXTURE_ID,
		status: "UNCLAIMED",
		neon_project_id: "fake-project-00000001",
		connection_string: NEON_FIXTURE_CONNECTION,
		claim_url: `https://neon.new/claim/${NEON_FIXTURE_ID}`,
		expires_at: expiresAt,
		created_at: new Date(now).toISOString(),
		updated_at: new Date(now).toISOString(),
	};
	const project = {
		id: "fake-project-00000001",
		branch_id: "br-fixture",
		region_id: "aws-us-east-2",
		expires_at: expiresAt,
	};
	const routes = new Map([
		["POST https://neon.new/api/v1/database", { status: 201, body: database }],
		[
			`GET https://neon.new/api/v1/database/${NEON_FIXTURE_ID}`,
			{ status: 200, body: database },
		],
		[
			"POST https://claimable.neon.tech/v1/agent/identity",
			{
				status: 201,
				body: {
					registration_id: "reg_fixture",
					identity_assertion: "fixture-identity-assertion",
					project,
					capabilities: [
						{ capability: "postgres", granted: true, scopes: ["project:read"] },
					],
				},
			},
		],
		[
			"POST https://claimable.neon.tech/v1/oauth2/token",
			{
				status: 200,
				body: {
					access_token: "fixture-access-token",
					token_type: "Bearer",
					expires_in: 900,
					scope: "project:read",
				},
			},
		],
		[
			`GET https://claimable.neon.tech/v1/projects/${project.id}/credentials`,
			{
				status: 200,
				body: {
					project_id: project.id,
					branch_id: project.branch_id,
					database_url: NEON_FIXTURE_CONNECTION,
					expires_at: expiresAt,
					services: {},
				},
			},
		],
	]);
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const url = String(input);
		const intercepted = intercept?.(url);
		if (intercepted) return intercepted;
		const route = routes.get(`${init?.method ?? "GET"} ${url}`);
		if (!route) throw new Error(`Neon does not document ${url}`);
		return Response.json(route.body, { status: route.status });
	});
	return {
		fetch,
		creates: () =>
			fetch.mock.calls.filter(([input]) => CREATES.has(String(input))).length,
	};
}
