import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPactDirectory } from "@hobo/testing-contract-harness";
import { pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { requirePact } from "../contracts/helpers/pact-fetch.js";
import {
	createBoundaryPamGateway,
	createJumpServerPamGateway,
	createNativePamGateway,
	createTeleportPamGateway,
	mintElevatedAccessCapability,
	PAM_RAIL_CAPABILITY,
	railEnablesPam,
} from "../src/index.js";
import { createTestElevatedIssuer } from "./support/elevated-issuer.js";

const PAM_PACTS = join(
	dirname(fileURLToPath(import.meta.url)),
	"../contracts/pam",
);
const ISSUER = createTestElevatedIssuer();
const TRUST = { issuer: ISSUER.issuerUrl, verify: ISSUER.verify };

describe("Privileged Access Gateway (full secretless)", () => {
	it("Teleport path requires real elevated JWT for production and mints verifiable session", async () => {
		const elevated = await mintElevatedAccessCapability({
			subject: "user:alice",
			isolationClass: "production",
			issuedBy: "cp-admin",
			evidence: { kind: "dual-approval", ref: "apr-1" },
			priorAuthnClass: "development",
			issuer: ISSUER,
			ttlSeconds: 600,
		});

		const gw = createTeleportPamGateway({
			isolationClass: "production",
			elevatedTrust: TRUST,
		});
		await gw.start({
			stationId: "station-prod",
			tenant: "acme",
			isolationClass: "production",
			trustDomain: "yard.local",
		});

		await expect(
			gw.brokerSession({
				subject: "user:alice",
				target: "ssh:db",
				preferSecretless: true,
			}),
		).rejects.toMatchObject({ code: "elevated-required" });

		await expect(
			gw.brokerSession({
				subject: "user:alice",
				target: "ssh:db",
				preferSecretless: true,
				elevatedToken: "not-a-jwt",
			}),
		).rejects.toBeTruthy();

		const session = await gw.brokerSession({
			subject: "user:alice",
			target: "ssh:db",
			preferSecretless: true,
			elevatedToken: elevated.token,
			reason: "incident",
			ttlSeconds: 300,
		});
		expect(session.isolationClass).toBe("production");
		expect(session.protocol).toBe("ssh-cert");
		expect(session.credentialRef.startsWith("tokenref://pam/")).toBe(true);
		expect(session.sessionToken.length).toBeGreaterThan(20);

		const verified = gw.verifyLocalSession(session.sessionToken);
		expect(verified.ok).toBe(true);
		if (verified.ok) {
			expect(verified.claims.sub).toBe("user:alice");
			expect(verified.claims.env).toBe("production");
		}

		const renewed = await gw.renewSession(session.sessionId, {
			subject: "user:alice",
			elevatedToken: elevated.token,
			ttlSeconds: 600,
		});
		expect(Date.parse(renewed.expiresAt) - Date.now()).toBeLessThanOrEqual(
			300_000,
		);
		expect(renewed.sessionId).toBe(session.sessionId);
		expect(gw.listSessions()).toHaveLength(1);

		await gw.endSession(session.sessionId, "done");
		expect(gw.listSessions()).toHaveLength(0);
		expect(gw.auditEvents.some((e) => e.type === "pam.SessionStarted")).toBe(
			true,
		);
		expect(gw.auditEvents.some((e) => e.type === "pam.SessionEnded")).toBe(
			true,
		);
		expect(gw.yardDrainCount).toBeGreaterThan(0);
		await gw.stop();
	});

	it("rejects Station context isolation class mismatch", async () => {
		const gw = createJumpServerPamGateway({
			isolationClass: "staging",
		});
		await expect(
			gw.start({
				stationId: "s1",
				tenant: "acme",
				isolationClass: "production",
				trustDomain: "yard.local",
			}),
		).rejects.toMatchObject({ code: "pam-env-mismatch" });
	});

	it("cannot register cross-env target on gateway", async () => {
		const gw = createTeleportPamGateway({ isolationClass: "development" });
		await gw.start({
			stationId: "s-dev",
			tenant: "acme",
			isolationClass: "development",
			trustDomain: "yard.local",
		});
		expect(() =>
			gw.registerTarget({
				id: "ssh:prod-box",
				kind: "ssh",
				isolationClass: "production",
			}),
		).toThrow(/match gateway/);
		await gw.stop();
	});

	it("remote transport authorizes and cancels a Boundary session from its pact", async () => {
		const world = pactBackedTransport(
			requirePact(await loadPactDirectory(PAM_PACTS), "BoundaryControllerApi"),
		);
		const elevated = await mintElevatedAccessCapability({
			subject: "user:alice",
			isolationClass: "staging",
			issuedBy: "cp",
			evidence: { kind: "lower-env-authn", ref: "x" },
			issuer: ISSUER,
		});
		const gw = createBoundaryPamGateway({
			isolationClass: "staging",
			elevatedTrust: TRUST,
			transport: {
				endpoint: "https://boundary.example.test",
				authToken: "at_1234567890_pam",
				fetchImpl: world.fetchImpl,
			},
		});
		await gw.start({
			stationId: "s-stage",
			tenant: "acme",
			isolationClass: "staging",
			trustDomain: "yard.local",
		});
		const session = await gw.brokerSession({
			subject: "user:alice",
			target: "ttcp_1234567890",
			preferSecretless: true,
			elevatedToken: elevated.token,
		});
		expect(session.credentialRef).toContain("remote=s_1234567890");
		expect(session.sessionToken).toContain(
			"~remote:boundary-authorization-token",
		);
		const renewed = await gw.renewSession(session.sessionId, {
			subject: "user:alice",
			elevatedToken: elevated.token,
		});
		expect(renewed.sessionToken.split("~").slice(1)).toEqual(
			session.sessionToken.split("~").slice(1),
		);
		await gw.endSession(session.sessionId);
		expect(world.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /v1/targets/ttcp_1234567890:authorize-session",
			"GET /v1/sessions/s_1234567890",
			"POST /v1/sessions/s_1234567890:cancel",
		]);
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
		await gw.stop();
	});

	it("refuses a remote transport for kinds with no HTTP control plane", () => {
		const transport = {
			endpoint: "https://pam.example.test",
			authToken: "unused",
			fetchImpl: () => Promise.reject(new Error("never called")),
		};
		expect(() =>
			createTeleportPamGateway({ isolationClass: "staging", transport }),
		).toThrow(expect.objectContaining({ code: "pam-transport-unsupported" }));
		expect(() =>
			createNativePamGateway({ isolationClass: "staging", transport }),
		).toThrow(expect.objectContaining({ code: "pam-transport-unsupported" }));
	});

	it("railEnablesPam detects capability packs", () => {
		expect(railEnablesPam([PAM_RAIL_CAPABILITY])).toBe(true);
		expect(railEnablesPam(["hobo.bootstrap.least-privilege/v1"])).toBe(false);
		expect(railEnablesPam([], { privilegedAccessGateway: "true" })).toBe(true);
	});
});
