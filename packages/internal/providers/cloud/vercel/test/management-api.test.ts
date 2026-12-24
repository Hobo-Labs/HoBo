import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createOwnedOneTimeActionStore,
	createOwnerAuthority,
} from "@hobo/claims";
import { SecretValue } from "@hobo/manifest-bindings";
import { parseSecretRef } from "@hobo/secrets-locators";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";

import {
	type AssociatedResourceOwnershipProbe,
	assertAllowedEndpoint,
	buildClaimAction,
	createGuardedTransport,
	createProjectTransferRequest,
	DEFAULT_TRANSPORT_POLICY,
	getProject,
	isVercelProviderError,
	observeOrAdoptProject,
	removeSponsoredProject,
	revokeSponsorAuthority,
	revokeSponsoringToken,
	rotateAssociatedResourceBinding,
	SPONSORED_PROJECT_REMOVAL_DELAY_MS,
	type SponsoringCredential,
	storeClaimAction,
	summarizePostClaimVerification,
	type TransportResponse,
	VERCEL_API_ALLOWED_HOSTS,
	type VercelTransport,
	verifyAssociatedResourceOwnership,
	verifyProjectOwnership,
	verifyTransferAcceptanceCallback,
} from "../src/index.js";

const FIXTURES = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"fixtures",
);

function fixture(name: string): string {
	return readFileSync(path.join(FIXTURES, name), "utf8");
}

const SPONSOR_ACCOUNT = "team_FAKEhobosponsor0000000";
const CLAIMING_ACCOUNT = "team_FAKEclaiminguser000000";
const PROJECT_ID = "prj_FAKEsponsoredproject000000";
const TRANSFERRED_PROJECT_ID = "prj_FAKEtransferredproject0000";
const UNREACHABLE_PROJECT_ID = "prj_FAKEunreachableproject0000";

const MANAGEMENT_PACT_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"contracts",
	"provider-vercel-management-api.pact.json",
);
const MANAGEMENT_PACT = parsePactDocument(
	JSON.parse(readFileSync(MANAGEMENT_PACT_PATH, "utf8")),
	MANAGEMENT_PACT_PATH,
);

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

type PactBackedVercel = {
	readonly transport: VercelTransport;
	readonly world: PactWorld;
};

function pactTransport(): PactBackedVercel {
	const world = pactBackedTransport(MANAGEMENT_PACT);
	worlds.push(world);
	return {
		transport: createGuardedTransport({ request: world.transport }),
		world,
	};
}

/** Obviously fake, and wrapped so it cannot be stringified by accident. */
function sponsoringCredential(): SponsoringCredential {
	return {
		token: new SecretValue(
			parseSecretRef("hobo-token://vercel/sponsor/example"),
			"FAKE-sponsor-token-000000000000",
		),
		sponsorAccountId: SPONSOR_ACCOUNT,
		tokenId: "FAKEtokenid0000000000000",
	};
}

function answering(response: TransportResponse): VercelTransport {
	return createGuardedTransport({
		async request() {
			return response;
		},
	});
}

describe("outbound requests are pinned to the official API", () => {
	it("accepts only https, the allowlisted host, and documented path prefixes", () => {
		expect(VERCEL_API_ALLOWED_HOSTS).toEqual(["api.vercel.com"]);
		expect(
			assertAllowedEndpoint(
				"https://api.vercel.com/v9/projects/prj_1",
				DEFAULT_TRANSPORT_POLICY,
			).hostname,
		).toBe("api.vercel.com");

		// Six distinct refusals — scheme, lookalike host, userinfo, non-default
		// port, off-prefix path, unparseable. The previous matcher was
		// `/PROVIDER|https|host|path|url/iu`, which every one of core's guard
		// messages satisfies, so the six rows were interchangeable: any single
		// check could have been deleted and this loop would still have gone
		// green on a neighbouring refusal's wording. Each row now names the
		// guard branch it is here to exercise.
		const refusals: readonly [url: string, guard: string, fragment: RegExp][] =
			[
				[
					"http://api.vercel.com/v9/projects/prj_1",
					"TRANSPORT_SCHEME_FORBIDDEN",
					/^request url must use https, got http$/u,
				],
				[
					"https://api.vercel.com.attacker.example/v9/projects/prj_1",
					"TRANSPORT_HOST_FORBIDDEN",
					/^host api\.vercel\.com\.attacker\.example is not exactly one of the allowlisted provider hosts \(api\.vercel\.com\)$/u,
				],
				[
					"https://user:pass@api.vercel.com/v9/projects/prj_1",
					"TRANSPORT_HOST_FORBIDDEN",
					/must not embed userinfo/u,
				],
				[
					"https://api.vercel.com:8443/v9/projects/prj_1",
					"TRANSPORT_HOST_FORBIDDEN",
					// Vercel names no extra port, so the allowed set is 443 alone.
					// Anchored on both the set and the rejected port: a policy that
					// silently widened would no longer match.
					/^request url must use the default https port or one this policy allows \(443\), got 8443$/u,
				],
				[
					"https://api.vercel.com/v1/undocumented/thing",
					"TRANSPORT_PATH_FORBIDDEN",
					/^path \/v1\/undocumented\/thing is outside the allowlisted prefixes \(/u,
				],
				[
					"not a url",
					"TRANSPORT_SCHEME_FORBIDDEN",
					/^request url is not a valid absolute URL$/u,
				],
			];
		for (const [url, guard, fragment] of refusals) {
			try {
				assertAllowedEndpoint(url, DEFAULT_TRANSPORT_POLICY);
				throw new Error(`${url} was admitted`);
			} catch (cause) {
				if (!(cause instanceof Error)) throw cause;
				expect(isVercelProviderError(cause), `${url} was admitted`).toBe(true);
				if (!isVercelProviderError(cause)) continue;
				expect(cause.code).toBe("PROVIDER_CONTRACT_CHANGED");
				// `detail.guard` carries core's own refusal code and is the only
				// thing that distinguishes one refusal from another here: every
				// guard failure surfaces as the same provider-level code.
				expect(cause.detail).toMatchObject({ guard });
				expect(cause.message).toMatch(fragment);
			}
		}
	});

	it("refuses an encoded separator that survives URL parsing", () => {
		// Regression, and the reason this package's guard delegates to core.
		// Precision matters here and an earlier version of this test lacked it:
		// `/v9/projects/%2e%2e/user/tokens` is NOT one of these cases — WHATWG
		// treats `%2e` as a dot and collapses it to `/v9/user/tokens` during
		// parsing, which the old prefix check refused on its own. Asserting a
		// generic throw made that case look like a hole when it never was.
		//
		// `%2f` and `%5c` are the real ones: not separators to the parser, so
		// they keep the prefix intact, pass `startsWith`, and are decoded only
		// by the origin — with the sponsoring credential attached.
		for (const url of [
			"https://api.vercel.com/v9/projects/%2f%2e%2e%2fv3/user/tokens/abc",
			"https://api.vercel.com/v9/projects/..%5cadmin",
		]) {
			expect(() =>
				assertAllowedEndpoint(url, DEFAULT_TRANSPORT_POLICY),
			).toThrow(/percent-encodes/u);
		}

		// The legitimate path must survive the tightening.
		expect(
			assertAllowedEndpoint(
				"https://api.vercel.com/v9/projects/prj_1",
				DEFAULT_TRANSPORT_POLICY,
			).pathname,
		).toBe("/v9/projects/prj_1");
	});

	it("never follows a redirect and never reads past the byte cap", async () => {
		const redirecting = createGuardedTransport({
			async request() {
				return {
					status: 302,
					headers: { location: "https://attacker.example/steal" },
					body: "",
				};
			},
		});
		await expect(
			redirecting.request({
				method: "GET",
				url: "https://api.vercel.com/v9/projects/prj_1",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrow(/redirect/u);

		const oversized = createGuardedTransport(
			{
				async request() {
					return { status: 200, headers: {}, body: "x".repeat(4096) };
				},
			},
			{ ...DEFAULT_TRANSPORT_POLICY, maxResponseBytes: 512 },
		);
		await expect(
			oversized.request({
				method: "GET",
				url: "https://api.vercel.com/v9/projects/prj_1",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 512,
			}),
		).rejects.toThrow(/byte cap/u);
	});
});

describe("transfer request and project reads", () => {
	it("seals the returned code and derives the documented 24 hour expiry", async () => {
		const { transport, world } = pactTransport();
		const issuedAt = Date.UTC(2026, 7, 8, 12, 0, 0);
		const request = await createProjectTransferRequest(
			transport,
			sponsoringCredential(),
			{ projectId: PROJECT_ID, issuedAt },
		);
		expect(request.expiresAt).toBe(issuedAt + 24 * 60 * 60 * 1000);
		// The code is a SecretValue: printing it yields a redacted locator.
		expect(String(request.code)).not.toContain("FAKE-00000000");
		expect(JSON.stringify(request)).not.toContain("FAKE-00000000");
		expect(request.code.expose()).toBe(
			"FAKE-00000000-0000-4000-8000-000000000000",
		);
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`POST /projects/${PROJECT_ID}/transfer-request`,
		]);
	});

	it("reports a transfer request sent with an unrecorded credential as a fidelity violation", async () => {
		const world = pactBackedTransport(MANAGEMENT_PACT);
		const credential = sponsoringCredential();
		await createProjectTransferRequest(
			createGuardedTransport({ request: world.transport }),
			{
				...credential,
				token: new SecretValue(
					parseSecretRef("hobo-token://vercel/sponsor/unrecorded"),
					"FAKE-unrecorded-token-0000000000",
				),
			},
			{ projectId: PROJECT_ID, issuedAt: 0 },
		);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});

	it("maps provider statuses onto stable HoBo codes", async () => {
		const cases: readonly {
			readonly status: number;
			readonly method: "GET" | "POST";
			readonly code: string;
			readonly retryable: boolean;
		}[] = [
			{
				status: 429,
				method: "POST",
				code: "PROVIDER_RATE_LIMITED",
				retryable: true,
			},
			{
				status: 401,
				method: "POST",
				code: "PROVIDER_AUTH_FAILED",
				retryable: false,
			},
			{ status: 410, method: "POST", code: "CLAIM_EXPIRED", retryable: false },
			{
				status: 503,
				method: "POST",
				code: "PROVIDER_OPERATION_AMBIGUOUS",
				retryable: false,
			},
			{
				status: 503,
				method: "GET",
				code: "PROVIDER_CONTRACT_CHANGED",
				retryable: true,
			},
			{
				status: 418,
				method: "GET",
				code: "PROVIDER_CONTRACT_CHANGED",
				retryable: false,
			},
		];
		for (const scenario of cases) {
			const transport = answering({
				status: scenario.status,
				headers: { "retry-after": "2" },
				body: fixture("transfer-request.expired.json"),
			});
			const call =
				scenario.method === "POST"
					? createProjectTransferRequest(transport, sponsoringCredential(), {
							projectId: PROJECT_ID,
							issuedAt: 0,
						})
					: getProject(transport, sponsoringCredential(), {
							projectId: PROJECT_ID,
						});
			await call.then(
				() => expect.unreachable(`expected ${scenario.status} to fail`),
				(error: Error) => {
					expect(isVercelProviderError(error)).toBe(true);
					if (isVercelProviderError(error)) {
						expect(error.code).toBe(scenario.code);
						expect(error.retryable).toBe(scenario.retryable);
					}
				},
			);
		}
	});

	it("rejects a response missing a documented field instead of guessing", async () => {
		const transport = answering({
			status: 200,
			headers: {},
			body: '{"name":"x","accountId":"y"}',
		});
		await expect(
			getProject(transport, sponsoringCredential(), { projectId: PROJECT_ID }),
		).rejects.toThrow(/missing the documented id field/u);
	});

	it("observes nothing from an answer without the documented fields", async () => {
		await expect(
			observeOrAdoptProject(
				answering({ status: 200, headers: {}, body: '{"accountId":"y"}' }),
				sponsoringCredential(),
				{ projectId: PROJECT_ID },
			),
		).rejects.toThrow(/missing the documented id field/u);
	});

	it("adopts an already-transferred project after an ambiguous mutation", async () => {
		const { transport } = pactTransport();
		await expect(
			observeOrAdoptProject(transport, sponsoringCredential(), {
				projectId: TRANSFERRED_PROJECT_ID,
			}),
		).resolves.toEqual({
			state: "already-transferred",
			accountId: CLAIMING_ACCOUNT,
		});

		const stillOurs = pactTransport();
		await expect(
			observeOrAdoptProject(stillOurs.transport, sponsoringCredential(), {
				projectId: PROJECT_ID,
			}),
		).resolves.toEqual({
			state: "owned-by-sponsor",
			accountId: SPONSOR_ACCOUNT,
		});

		const denied = pactTransport();
		await expect(
			observeOrAdoptProject(denied.transport, sponsoringCredential(), {
				projectId: UNREACHABLE_PROJECT_ID,
			}),
		).resolves.toEqual({ state: "unreachable-by-sponsor" });
	});
});

describe("an unclaimed sponsored project is removed from the sponsor team", () => {
	const TEAM = "team_000000000000000000000000";
	const EXPIRES_AT = 1_794_600_000_000;
	const READ = `GET /v9/projects/${PROJECT_ID}?teamId=${TEAM}`;
	const DELETE = `DELETE /v9/projects/${PROJECT_ID}?teamId=${TEAM}`;
	const remove = (
		projectId: string,
		options: {
			answer?: TransportResponse;
			answerTo?: string;
			nowMs?: number;
		} = {},
	) => {
		const methods: string[] = [];
		const { answer, answerTo } = options;
		const world = pactBackedTransport(MANAGEMENT_PACT, {
			lifecycle: {
				initial: "present",
				created: "present",
				creates: [],
				answers: {
					present: { [READ]: "team-scoped read of an unclaimed project" },
					deleted: {
						[READ]:
							"team-scoped read of an unclaimed project after its deletion",
					},
				},
				transitions: { [DELETE]: "deleted" },
			},
		});
		worlds.push(world);
		const result = removeSponsoredProject(
			createGuardedTransport({
				request: async (request) => {
					methods.push(request.method);
					const replaced = !answerTo || methods.join() === answerTo;
					return answer && replaced ? answer : world.transport(request);
				},
			}),
			{ ...sponsoringCredential(), sponsorAccountId: TEAM },
			{
				projectId,
				lastTransferCodeExpiresAt: EXPIRES_AT,
				nowMs: options.nowMs ?? EXPIRES_AT + SPONSORED_PROJECT_REMOVAL_DELAY_MS,
			},
		);
		return { result, methods };
	};

	it.each([
		["removed", PROJECT_ID, ["GET", "DELETE", "GET"]],
		["claimed", TRANSFERRED_PROJECT_ID, ["GET"]],
		["not-visible", "prj_FAKEremovedproject00000000", ["GET"]],
	])("answers %s for %s", async (outcome, projectId, calls) => {
		const { result, methods } = remove(projectId);
		await expect(result).resolves.toBe(outcome);
		expect(methods).toEqual(calls);
	});

	it.each([
		["another try later", "prj_FAKEmovingproject000000000", true, ["GET"]],
		[
			"another try later",
			"prj_FAKEraced0project000000000",
			true,
			["GET", "DELETE"],
		],
		[
			"another try later",
			"prj_FAKElistedproject000000000",
			true,
			["GET", "DELETE", "GET"],
		],
		["a better credential", UNREACHABLE_PROJECT_ID, false, ["GET"]],
	])("needs %s for %s", async (_need, projectId, retryable, calls) => {
		const { result, methods } = remove(projectId);
		await expect(result).rejects.toMatchObject({ retryable });
		expect(methods).toEqual(calls);
	});

	it.each([EXPIRES_AT, Number.NaN])(
		"calls nothing while the project can still be claimed (%s)",
		async (nowMs) => {
			const { result, methods } = remove(PROJECT_ID, { nowMs });
			await expect(result).rejects.toMatchObject({ retryable: true });
			expect(methods).toEqual([]);
		},
	);

	it.each(["GET,DELETE", "GET,DELETE,GET"])(
		"asks for another try when Vercel fails at %s",
		async (answerTo) => {
			const answer = { status: 503, headers: {}, body: "{}" };
			const { result, methods } = remove(PROJECT_ID, { answer, answerTo });
			await expect(result).rejects.toMatchObject({ retryable: true });
			expect(methods.join()).toBe(answerTo);
		},
	);

	it("hands a transfer that never finishes to a person", async () => {
		const { result, methods } = remove("prj_FAKEmovingproject000000000", {
			nowMs: EXPIRES_AT + 25 * 60 * 60_000,
		});
		await expect(result).rejects.toMatchObject({ retryable: false });
		expect(methods).toEqual(["GET"]);
	});

	it.each([
		["another project", { id: "prj_other", accountId: TEAM }],
		[
			"an unreadable transfer",
			{ id: PROJECT_ID, accountId: TEAM, transferStartedAt: "2026-11-13" },
		],
	])("deletes nothing when Vercel answers with %s", async (_answer, body) => {
		const { result, methods } = remove(PROJECT_ID, {
			answer: { status: 200, headers: {}, body: JSON.stringify(body) },
		});
		await expect(result).rejects.toMatchObject({
			code: "PROVIDER_CONTRACT_CHANGED",
		});
		expect(methods).toEqual(["GET"]);
	});
});

describe("both ownership facts are verified independently", () => {
	const probe = (result: {
		readonly ownerAccountRef: string;
		readonly resourceReachable: boolean;
	}): AssociatedResourceOwnershipProbe => ({
		async probe() {
			return { ...result, evidenceRef: "evidence://prisma-postgres/FAKE" };
		},
	});

	it("verifies the project through the account id that owns it", async () => {
		const { transport } = pactTransport();
		const verification = await verifyProjectOwnership(
			transport,
			sponsoringCredential(),
			{
				projectId: TRANSFERRED_PROJECT_ID,
				expectedAccountId: CLAIMING_ACCOUNT,
				acceptanceVerified: true,
				evidenceRef: "evidence://vercel/project/FAKE",
			},
		);
		expect(verification.status).toBe("verified");
		expect(verification.observedAccountId).toBe(CLAIMING_ACCOUNT);
	});

	it("does not accept sponsor access loss alone as proof of a claim", async () => {
		const { transport } = pactTransport();
		const unsigned = await verifyProjectOwnership(
			transport,
			sponsoringCredential(),
			{
				projectId: UNREACHABLE_PROJECT_ID,
				expectedAccountId: CLAIMING_ACCOUNT,
				acceptanceVerified: false,
				evidenceRef: "evidence://vercel/project/FAKE",
			},
		);
		expect(unsigned.status).toBe("not-verified");
		expect(unsigned.failureCode).toBe("CLAIM_NOT_VERIFIED");
		expect(unsigned.sponsorAccessRemoved).toBe(true);
	});

	const verifyAnswer = async (
		fields: Readonly<Record<string, string | number>>,
		acceptanceVerified = true,
	) =>
		await verifyProjectOwnership(
			answering({
				status: 200,
				headers: {},
				body: JSON.stringify({ id: PROJECT_ID, name: "example", ...fields }),
			}),
			sponsoringCredential(),
			{
				projectId: PROJECT_ID,
				expectedAccountId: CLAIMING_ACCOUNT,
				acceptanceVerified,
				evidenceRef: "evidence://vercel/project/FAKE",
			},
		);

	it.each([
		[
			"the sponsor still owns it and the transfer has started",
			{
				accountId: SPONSOR_ACCOUNT,
				transferStartedAt: 2,
				transferToAccountId: CLAIMING_ACCOUNT,
			},
		],
		[
			"the new account is shown but the transfer has not completed",
			{ accountId: CLAIMING_ACCOUNT, transferStartedAt: 2 },
		],
		[
			"only an earlier transfer completed",
			{
				accountId: CLAIMING_ACCOUNT,
				transferStartedAt: 3,
				transferCompletedAt: 2,
			},
		],
		["the accepted transfer has not started", { accountId: SPONSOR_ACCOUNT }],
	])("reports pending while %s", async (_when, fields) => {
		const verification = await verifyAnswer(fields);
		expect(verification.status).toBe("pending");
		expect(verification.failureCode).toBeUndefined();
	});

	it("verifies once the transfer to the expected account has completed", async () => {
		const verification = await verifyAnswer({
			accountId: CLAIMING_ACCOUNT,
			transferStartedAt: 2,
			transferCompletedAt: 3,
			transferToAccountId: CLAIMING_ACCOUNT,
		});
		expect(verification.status).toBe("verified");
	});

	it.each([
		[
			"a transfer to somebody else",
			{
				accountId: SPONSOR_ACCOUNT,
				transferStartedAt: 2,
				transferToAccountId: "team_FAKEsomebodyelse000000",
			},
		],
		[
			"a project somebody else owns",
			{ accountId: "team_FAKEsomebodyelse000000" },
		],
	])("does not wait for %s", async (_what, fields) => {
		const verification = await verifyAnswer(fields);
		expect(verification.status).toBe("not-verified");
		expect(verification.failureCode).toBe("CLAIM_NOT_VERIFIED");
	});

	it("does not call an unclaimed project pending", async () => {
		const verification = await verifyAnswer(
			{ accountId: SPONSOR_ACCOUNT },
			false,
		);
		expect(verification.status).toBe("not-verified");
	});

	it("keeps an accepted transfer pending when the sponsor cannot read the project", async () => {
		const { transport } = pactTransport();
		const project = await verifyProjectOwnership(
			transport,
			sponsoringCredential(),
			{
				projectId: UNREACHABLE_PROJECT_ID,
				expectedAccountId: CLAIMING_ACCOUNT,
				acceptanceVerified: true,
				evidenceRef: "evidence://vercel/project/FAKE",
			},
		);
		expect(project).toMatchObject({
			status: "pending",
			sponsorAccessRemoved: true,
		});
		expect(
			summarizePostClaimVerification({
				project,
				associatedResource: {
					verified: true,
					evidenceRef: "evidence://prisma-postgres/FAKE",
				},
				projectItemId: "vercel-project",
				resourceItemId: "prisma-resource",
			}),
		).toMatchObject({
			projectVerified: false,
			bothSubjectsVerified: false,
			pendingFor: ["vercel-project"],
			repairRequiredFor: [],
		});
	});

	it("catches the project-moved-database-did-not case", async () => {
		const resource = await verifyAssociatedResourceOwnership(
			probe({ ownerAccountRef: SPONSOR_ACCOUNT, resourceReachable: true }),
			{
				resourceRef: "hobo://resource/prisma-postgres/FAKEresource000000",
				expectedOwnerAccountRef: CLAIMING_ACCOUNT,
			},
		);
		expect(resource.verified).toBe(false);

		const summary = summarizePostClaimVerification({
			project: {
				status: "verified",
				evidenceRef: "evidence://vercel/project/FAKE",
				sponsorAccessRemoved: false,
			},
			associatedResource: resource,
			projectItemId: "vercel-project",
			resourceItemId: "prisma-resource",
		});
		expect(summary.bothSubjectsVerified).toBe(false);
		expect(summary.repairRequiredFor).toEqual(["prisma-resource"]);
	});

	it("verifies the acceptance callback signature before believing the body", () => {
		const secret = new SecretValue(
			parseSecretRef("hobo-secret://vercel/callback/example"),
			"FAKE-callback-secret-0000",
		);
		const rawBody = JSON.stringify({
			projectId: PROJECT_ID,
			targetAccountId: CLAIMING_ACCOUNT,
		});
		const signature = createHmac("sha256", secret.expose())
			.update(rawBody, "utf8")
			.digest("hex");

		expect(
			verifyTransferAcceptanceCallback(
				{ rawBody, signatureHeader: signature },
				secret,
			),
		).toEqual({ projectId: PROJECT_ID, targetAccountId: CLAIMING_ACCOUNT });

		expect(() =>
			verifyTransferAcceptanceCallback(
				{
					rawBody: rawBody.replace(CLAIMING_ACCOUNT, "team_attacker"),
					signatureHeader: signature,
				},
				secret,
			),
		).toThrow(/signature does not match/u);

		expect(() =>
			verifyTransferAcceptanceCallback(
				{ rawBody, signatureHeader: "not-hex" },
				secret,
			),
		).toThrow(/hex HMAC digest/u);
	});
});

describe("post-claim revocation and rotation", () => {
	it("refuses to report the sponsor's authority removed when a token answers 404", async () => {
		const { transport, world } = pactTransport();
		await expect(
			revokeSponsorAuthority(transport, sponsoringCredential(), {
				tokenIdsKnownBeforeClaim: [
					"FAKEtokenid0000000000000",
					"FAKEtokenidgone00000000",
				],
				evidenceRef: "evidence://vercel/revocation/FAKE",
			}),
		).rejects.toMatchObject({
			code: "CLAIM_NOT_VERIFIED",
			message: expect.stringMatching(/FAKEtokenidgone00000000/u),
		});
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"DELETE /v3/user/tokens/FAKEtokenid0000000000000",
			"DELETE /v3/user/tokens/FAKEtokenidgone00000000",
		]);
	});

	it("refuses to claim revocation when the caller recorded no tokens", async () => {
		const { transport, world } = pactTransport();
		await expect(
			revokeSponsorAuthority(transport, sponsoringCredential(), {
				tokenIdsKnownBeforeClaim: [],
				evidenceRef: "evidence://vercel/revocation/FAKE",
			}),
		).rejects.toThrow(/tokens known before the claim/u);
		expect(world.calls).toEqual([]);
	});

	it("leaves a 404 unconfirmed rather than revoked", async () => {
		const { transport } = pactTransport();
		await expect(
			revokeSponsoringToken(transport, sponsoringCredential(), {
				tokenId: "gone",
			}),
		).resolves.toMatchObject({ kind: "unknown" });
	});

	it("rotates the database binding through a reference, never a value", () => {
		const rotated = rotateAssociatedResourceBinding({
			bindingId: "binding-rotated-1",
			resourceRef: "hobo://resource/prisma-postgres/FAKEresource000000",
			rotatedCredentialRef: "hobo-secret://prisma/postgres/rotated-example",
			host: "db.example.invalid",
			port: 5432,
			producerEvidenceRef: "evidence://prisma-postgres/rotation/FAKE",
			rotatedAtMs: Date.UTC(2026, 7, 8),
		});
		expect(rotated.binding.credentialRef).toBe(
			"hobo-secret://prisma/postgres/rotated-example",
		);
		expect(rotated.binding.bindingProfileRef).toBe("binding.postgresql/v1");
		expect(rotated.binding.rotationSupported).toBe(true);

		expect(() =>
			rotateAssociatedResourceBinding({
				bindingId: "binding-bad",
				resourceRef: "hobo://resource/prisma-postgres/FAKEresource000000",
				// A connection string is not a locator, and the boundary says so.
				rotatedCredentialRef:
					"postgres://example:FAKE-password@db.example.invalid:5432/app",
				host: "db.example.invalid",
				producerEvidenceRef: "evidence://prisma-postgres/rotation/FAKE",
				rotatedAtMs: 0,
			}),
		).toThrow(/plaintext credential/u);
	});
});

describe("the claim action stays in custody", () => {
	it("stores the claim URL single-use and hands back only a reference", async () => {
		const cipher = {
			seal: (plaintext: string) =>
				Buffer.from(plaintext, "utf8").toString("base64"),
			open: (sealed: string) => Buffer.from(sealed, "base64").toString("utf8"),
		};
		const owners = createOwnerAuthority();
		const principal = (subject: string) =>
			owners.issue({
				subject,
				tenant: "tenant-1",
				namespace: PROJECT_ID,
				scope: [],
				expiresAt: "2026-08-09T12:00:00.000Z",
			});
		const owner = principal("owner:ada");
		const store = createOwnedOneTimeActionStore(cipher, { identity: owners });
		const code = new SecretValue(
			parseSecretRef("hobo-token://vercel/project-transfer/example"),
			"FAKE-00000000-0000-4000-8000-000000000000",
		);
		const action = buildClaimAction({
			transferCode: code,
			projectId: PROJECT_ID,
			returnUrl: "https://example.invalid/done",
		});
		expect(action.expose()).toContain(
			"https://vercel.com/claim-deployment?code=",
		);
		expect(String(action)).not.toContain("code=");

		const issuedAt = Date.UTC(2026, 7, 8, 12, 0, 0);
		const stored = await storeClaimAction({
			store,
			actionId: "ota-1",
			claimAction: action,
			owner,
			issuedAt,
		});
		expect(stored.deadline).toBe(issuedAt + 24 * 60 * 60 * 1000);
		expect(stored.redactedRef).not.toContain("FAKE-00000000");

		await expect(
			store.redeem({
				id: "ota-1",
				principal: principal("owner:bob"),
				audience: "human-owner",
				now: issuedAt + 500,
			}),
		).rejects.toThrow(/not available/u);
		const redeemed = await store.redeem({
			id: "ota-1",
			principal: owner,
			audience: "human-owner",
			now: issuedAt + 1000,
		});
		expect(redeemed.value).toContain("claim-deployment");
		await expect(
			store.redeem({
				id: "ota-1",
				principal: owner,
				audience: "human-owner",
				now: issuedAt + 2000,
			}),
		).rejects.toThrow(/already been redeemed/u);
	});

	it("refuses a non-https return url", () => {
		const code = new SecretValue(
			parseSecretRef("hobo-token://vercel/project-transfer/example"),
			"FAKE-code",
		);
		expect(() =>
			buildClaimAction({
				transferCode: code,
				projectId: PROJECT_ID,
				returnUrl: "http://example.invalid/done",
			}),
		).toThrow(/https/u);
	});
});
