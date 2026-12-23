import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/better-auth-issuer-boundary.pact.json" with {
	type: "json",
};
import {
	assertBetterAuthRuntimeAvailable,
	BetterAuthClaimsError,
	BetterAuthConfigError,
	BetterAuthRuntimeUnavailableError,
	mapClaimsToPrincipal,
	parseBetterAuthConfig,
} from "../src/index.js";

type Body = (typeof pact.interactions)[number]["request"]["body"];

const ROUTES = new Map<string, (body: Body) => object>([
	[
		"/auth-adapters/better-auth/config",
		(body) => {
			const config = parseBetterAuthConfig(body);
			return {
				contract: config.contract,
				adapterId: config.adapterId,
				basePath: config.basePath,
				signingSecretRef: config.secretRef,
				databaseProfile: config.database.profile,
				emailAndPasswordEnabled: config.emailAndPassword.enabled,
				socialProviders: config.socialProviders,
				organizationsEnabled: config.organizations.enabled,
			};
		},
	],
	["/auth-adapters/better-auth/principal", mapClaimsToPrincipal],
	[
		"/auth-adapters/better-auth/serve",
		(body) => {
			assertBetterAuthRuntimeAvailable(body);
			return {};
		},
	],
]);

function answer(path: string, body: Body) {
	const route = ROUTES.get(path);
	if (!route) throw new Error(`No adapter entry point serves ${path}`);
	try {
		return { status: 200, body: { status: "ok", ...route(body) } };
	} catch (error) {
		if (
			error instanceof BetterAuthConfigError ||
			error instanceof BetterAuthClaimsError ||
			error instanceof BetterAuthRuntimeUnavailableError
		) {
			const { code, remediation } = error;
			return {
				status: error instanceof BetterAuthRuntimeUnavailableError ? 503 : 422,
				body: { status: "refused", code, remediation },
			};
		}
		throw error;
	}
}

describe("Better Auth issuer boundary Pact", () => {
	it.each(pact.interactions)("$description", ({ request, response }) => {
		expect(answer(request.path, request.body)).toEqual({
			status: response.status,
			body: response.body,
		});
	});
});
