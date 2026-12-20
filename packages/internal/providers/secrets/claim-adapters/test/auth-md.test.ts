import { Buffer } from "node:buffer";
import { type EpochMs, epochMs, epochMsFromUtc } from "@hobo/core/measure";
import { parseScopes, parseSessionBinding } from "@hobo/identity-auth-md";
import { openOwnedClaimAction } from "@hobo/identity-secret-store-claim";
import { describe, expect, it } from "vitest";
import {
	AUTH_MD_PROVIDER_ID,
	authMdClaimActionOpener,
	probeAuthMdStore,
	provisionAuthMdStore,
} from "../src/index.js";
import {
	AUTH_MD_RESOURCE,
	AUTH_MD_STATES,
	authMdService,
	claimAttemptVerificationUri,
} from "./support/auth-md-service.js";
import { ownedCustody } from "./support/owned-custody.js";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const CLAIM_STARTED = "starts a claim ceremony bound to the human's email";
const VERIFICATION_URI = claimAttemptVerificationUri(CLAIM_STARTED);
const passthrough = {
	seal: (value: string) => Buffer.from(value).toString("base64"),
	open: (value: string) => Buffer.from(value, "base64").toString("utf8"),
};

const binding = parseSessionBinding({
	sessionId: "ci-vercel",
	tenantId: "default",
	projectId: "ci-vercel",
	audience: `${AUTH_MD_RESOURCE}/`,
	service: `${AUTH_MD_RESOURCE}/`,
});

describe("any store that publishes auth.md", () => {
	it("is unavailable when its metadata advertises no anonymous registration", async () => {
		const { port, unmatched } = authMdService([AUTH_MD_STATES.noAnonymous]);
		const probe = await probeAuthMdStore({
			port,
			resource: AUTH_MD_RESOURCE,
		});
		expect(unmatched).toEqual([]);
		expect(probe.evidence).toEqual({
			kind: "auth-md",
			available: false,
			detail: "auth.md metadata advertises no anonymous registration",
		});
	});

	it("is unavailable when nothing answers", async () => {
		const { port, matched, unmatched } = authMdService([]);
		const probe = await probeAuthMdStore({
			port,
			resource: AUTH_MD_RESOURCE,
		});
		expect(matched).toEqual([]);
		expect(unmatched).toContain(
			`GET ${AUTH_MD_RESOURCE}/.well-known/oauth-protected-resource`,
		);
		expect(probe.evidence.available).toBe(false);
		expect(probe.evidence.detail).toMatch(/^no usable auth\.md metadata/u);
	});

	it("registers anonymously and seals a claim that opens a fresh, unexpired code", async () => {
		const { port, matched, unmatched } = authMdService([
			AUTH_MD_STATES.accepting,
			AUTH_MD_STATES.awaitingClaim,
		]);
		const probe = await probeAuthMdStore({
			port,
			resource: AUTH_MD_RESOURCE,
			requiredScopes: parseScopes(["repo:read"]),
		});
		expect(probe.evidence.available).toBe(true);
		if (!probe.discovery) throw new Error("no discovery");
		const { store, owner } = ownedCustody(passthrough);
		const { registration, bundle } = await provisionAuthMdStore({
			port,
			discovery: probe.discovery,
			binding,
			requestedScopes: parseScopes(["repo:read"]),
			email: "owner@example.test",
			deploymentRef: "ci-vercel",
			store,
			owner,
			now: NOW,
		});
		expect(registration.registrationRef).toBe("reg_01H8XABCDEF");
		expect(matched).toContain("registers an anonymous agent");
		expect(matched).not.toContain(CLAIM_STARTED);
		const [item] = bundle.items;
		expect(item).toMatchObject({
			providerId: AUTH_MD_PROVIDER_ID,
			mode: "account-claim",
			deadline: Date.parse("2026-08-09T12:00:00.000Z"),
			verificationRef: "authmd-registration:reg_01H8XABCDEF",
		});
		expect(JSON.stringify(bundle)).not.toContain("fixture-claim-token");
		const open = (nowMs: EpochMs) =>
			openOwnedClaimAction({
				store,
				principal: owner,
				id: item?.oneTimeActionRef ?? "",
				audience: AUTH_MD_PROVIDER_ID,
				nowMs,
				opener: authMdClaimActionOpener(port),
			});
		const opened = await open(epochMs(NOW.getTime() + 1000));
		expect(matched).toContain(CLAIM_STARTED);
		expect(unmatched).toEqual([]);
		expect(opened).toMatchObject({
			verificationUri: VERIFICATION_URI,
			userCode: "123456",
			expiresAtMs: Date.parse("2026-08-08T12:10:00.000Z"),
		});
		await expect(
			open(epochMsFromUtc("2026-08-08T12:20:00.000Z")),
		).rejects.toMatchObject({ code: "SECRET_STORE_CLAIM_EXPIRED" });
	});
});
