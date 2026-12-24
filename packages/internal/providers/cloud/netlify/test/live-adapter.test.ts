import { DEFAULT_TRUST_REQUIREMENT, evaluateTrust } from "@hobo/manifest-trust";
import { UnsupportedCheckError } from "@hobo/testing-conformance";
import {
	LIVE_ENV_KEYS,
	runLiveAnonymousConformance,
} from "@hobo/testing-conformance/live";
import { afterEach, describe, expect, it } from "vitest";

import {
	createNetlifyLiveAdapter,
	NETLIFY_ANONYMOUS_LIFETIME_SOURCE,
	NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
	NETLIFY_EVIDENCE_CHECKED_AT,
} from "../src/index.js";
import {
	netlifyStandIn,
	type StandInBehaviour,
} from "./support/netlify-stand-in.js";

async function run(behaviour: StandInBehaviour = {}) {
	const standIn = netlifyStandIn(behaviour);
	const adapter = createNetlifyLiveAdapter({
		...standIn.options,
		productDefinitionDigest: `sha256:${"a".repeat(64)}`,
		unsupported: (detail) => new UnsupportedCheckError(detail),
	});
	const result = runLiveAnonymousConformance({
		...adapter,
		env: {
			[LIVE_ENV_KEYS.enable]: "1",
			[LIVE_ENV_KEYS.providers]: adapter.providerId,
			[LIVE_ENV_KEYS.credentialRef]: "hobo-secret://owner/netlify",
			[LIVE_ENV_KEYS.providerDocsCheckedAt]: NETLIFY_EVIDENCE_CHECKED_AT,
		},
		ports: {
			...adapter.ports,
			now: standIn.options.clock,
			newRunId: () => "stand-in",
			signer: { id: "stand-in/v1", sign: () => "stand-in-signature" },
		},
	});
	standIns.push(standIn);
	return { standIn, result };
}

const standIns: ReturnType<typeof netlifyStandIn>[] = [];
afterEach(() => {
	for (const finished of standIns.splice(0)) {
		expect(finished.unmatchedCalls()).toBe(0);
		expect(finished.contractViolations()).toEqual([]);
	}
});

async function failedChecks(behaviour: StandInBehaviour) {
	const { result } = await run(behaviour);
	const { checks } = (await result).artifact.evidence;
	return Object.keys(checks)
		.filter((check) => checks[check] !== "pass")
		.sort();
}

describe("a live run of the anonymous Netlify site, against a stand-in", () => {
	it("passes every check that applies and removes both sites", async () => {
		const { standIn, result } = await run();
		const { artifact, cleanup, reports } = await result;
		const failures = reports.flatMap(({ cases }) =>
			cases.filter(
				({ outcome, check }) =>
					outcome !== "pass" &&
					!Object.hasOwn(artifact.evidence.inapplicableChecks ?? {}, check),
			),
		);
		expect(failures).toEqual([]);
		expect(new Set(Object.values(artifact.evidence.checks))).toEqual(
			new Set(["pass"]),
		);
		expect(artifact.evidence.inapplicableChecks).toEqual(
			NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE.inapplicableChecks,
		);
		expect(cleanup.leaked).toEqual([]);
		expect(cleanup.destroyed).toEqual(["FAKE-site-1", "FAKE-site-2"]);
		expect(standIn.sites.map(({ deleted }) => deleted)).toEqual([true, false]);
	});

	it("passes the trust gate only with the registered definition", async () => {
		const { standIn, result } = await run();
		const { evidence } = (await result).artifact;
		const judge = (
			product: Parameters<typeof evaluateTrust>[4],
			trusted: typeof evidence = evidence,
		) =>
			evaluateTrust(
				trusted,
				DEFAULT_TRUST_REQUIREMENT,
				standIn.options.clock(),
				{ id: "stand-in/v1", verify: () => "valid" },
				product,
			);
		expect(judge(NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE)).toMatchObject({
			selectable: true,
			reasons: [],
		});
		expect(judge(undefined).selectable).toBe(false);
		const { result: broken } = await run({ passwordSurvivesClaim: true });
		expect(
			judge(
				NETLIFY_ANONYMOUS_STATIC_SITE_CANDIDATE,
				(await broken).artifact.evidence,
			).selectable,
		).toBe(false);
	});

	it("records the documented hour with what the run saw", async () => {
		const { result } = await run();
		const lifetime = (await result).artifact.evidence.documentedLifetime;
		expect(lifetime).toMatchObject({
			source: "provider-documentation",
			url: NETLIFY_ANONYMOUS_LIFETIME_SOURCE.url,
			checkedAt: NETLIFY_EVIDENCE_CHECKED_AT,
			windowMs: 3_600_000,
		});
		const waited = Number(lifetime?.goneAtMs) - Number(lifetime?.createdAtMs);
		expect(waited).toBeGreaterThanOrEqual(3_600_000);
		expect(waited).toBeLessThanOrEqual(3_600_000 + 10 * 60_000);
	});

	it("keeps every token, claim address and password out of the evidence", async () => {
		const { standIn, result } = await run();
		const written = JSON.stringify(await result);
		for (const secret of standIn.secretValues()) {
			expect(written).not.toContain(secret);
		}
	});

	it("creates nothing before the owner agrees", async () => {
		const { standIn, result } = await run({ consents: false });
		await expect(result).rejects.toThrow("the owner did not agree");
		expect(standIn.calls).toEqual(["consent"]);
	});

	it("does not take the owner's word for a claim Netlify did not show", async () => {
		expect(
			await failedChecks({ landing: () => "https://app.netlify.com/teams/x" }),
		).toContain("claim.callback-is-not-ownership");
	});

	it("fails ownership when another team holds the site", async () => {
		const failed = await failedChecks({ claimingTeam: "FAKE-team-other" });
		expect(failed).toContain("claim.independent-verification");
		expect(failed).toContain("lifecycle.cleanup");
	});

	it("fails when the deploy token still works after the claim", async () => {
		expect(await failedChecks({ tokenSurvivesClaim: true })).toContain(
			"claim.pre-claim-credential-revoked",
		);
	});

	it("proves nothing when the token was never told from a made-up one", async () => {
		const { result } = await run({ uploadsAreRefused: true });
		expect((await result).artifact.evidence.checks).toMatchObject({
			"claim.pre-claim-credential-revoked": "unknown",
		});
	});

	it("fails when the visitor password still opens the claimed site", async () => {
		const failed = await failedChecks({ passwordSurvivesClaim: true });
		expect(failed).toContain("claim.obligations-gate-completion");
		expect(failed).toContain("claim.pre-claim-credential-revoked");
	});

	it("fails when the site has no credential to reference", async () => {
		expect(await failedChecks({ omitsPassword: true })).toContain(
			"binding.credentials-are-refs",
		);
	});

	it.each([
		["outlives its documented hour", 3 * 3_600_000],
		["is removed before its documented hour", 30 * 60_000],
	])(
		"writes no evidence when the unclaimed site %s",
		async (_, removedAfterMs) => {
			const { result } = await run({ removedAfterMs });
			await expect(result).rejects.toThrow("documented hour");
		},
	);

	it("reports a claimed site it could not delete", async () => {
		const { result } = await run({ refusesDelete: true });
		const { artifact, cleanup } = await result;
		expect(cleanup.leaked).toEqual(["FAKE-site-1"]);
		expect(artifact.evidence.checks["lifecycle.cleanup"]).toBe("fail");
	});
});
