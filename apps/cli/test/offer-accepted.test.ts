import { generateKeyPairSync } from "node:crypto";
import { NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID } from "@hobo/cloud-netlify";
import { parseArgv } from "@hobo/commands";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_DEFINITIONS } from "../src/first-party-catalog.js";
import type { JsonObject } from "../src/json.js";
import { createOfferCommand } from "../src/offer-command.js";
import {
	DAY,
	NOW,
	projectWithStaticSite,
	publishNetlifyEvidence,
	publishTrustRoot,
	RECIPE_ID,
	tempHome,
} from "./support/offer-fixture.js";

// The pre-provision path, whole: the products the binary ships with, evidence
// signed by a key the Station was told to trust, and an offer a human could
//
// The negative cases matter as much as the positive one. An offer that
// compiles without a trust root, or with a signature from a key nobody
// registered, would mean the trust plumbing is decorative.

function context(cwd: string) {
	// SAFETY: assertion required at this I/O or test boundary.
	return { cwd, projectDir: cwd, identity: null, clients: {} } as never;
}

function runOffer(projectDir: string, home: string) {
	// SAFETY: assertion required at this I/O or test boundary.
	return createOfferCommand({ runtime: emptyRuntime, now: () => NOW }).run({
		args: [RECIPE_ID],
		// SAFETY: assertion required at this I/O or test boundary.
		flags: {
			home,
			cwd: projectDir,
			subcommandOptions: { at: String(NOW) },
		} as never,
		context: context(projectDir),
	} as never);
}

// SAFETY: assertion required at this I/O or test boundary.
const emptyRuntime = {
	registry: {
		definitions: () => [],
		providers: () => [],
		catalogHash: "sha256:0",
	},
} as never;

describe("the shipped catalog", () => {
	it("contains the Netlify product the recipe names", () => {
		expect(
			FIRST_PARTY_DEFINITIONS.map((definition) => definition.id),
		).toContain(NETLIFY_ANONYMOUS_STATIC_SITE_DEFINITION_ID);
	});

	it("promotes only products that declared semantics", () => {
		for (const definition of FIRST_PARTY_DEFINITIONS) {
			expect(definition.semantics).toBeDefined();
			expect(definition.semantics?.trustEvidenceRef.length).toBeGreaterThan(0);
		}
	});
});

describe("hobo offer against the shipped catalog", () => {
	it("compiles a signed, secret-free offer from real evidence", async () => {
		const projectDir = await projectWithStaticSite();
		const home = await tempHome("hobo-home-accept-");
		await publishTrustRoot(home);
		await publishNetlifyEvidence(home);

		const result = await runOffer(projectDir, home);

		// Report the rejections when there are any: "expected true to be false"
		// tells whoever broke this nothing at all.
		expect(result.remediation ?? []).toEqual([]);
		expect(result.code).toBe("HOBO_OFFER_COMPILED");
		// SAFETY: assertion required at this I/O or test boundary.
		const offer = (result.data as { offer: JsonObject }).offer;
		expect(offer.signature).toBeDefined();
		expect(
			// SAFETY: assertion required at this I/O or test boundary.
			(offer.providers as readonly { providerId: string }[]).map(
				(provider) => provider.providerId,
			),
		).toEqual(["netlify"]);
		// SAFETY: assertion required at this I/O or test boundary.
		const claimSummary = offer.claimSummary as { actionCount: number };
		expect(claimSummary.actionCount).toBe(1);
		// An offer reaches a browser and a terminal. No bearer material, ever.
		expect(JSON.stringify(offer)).not.toMatch(/nfp_|Bearer\s+\S+/u);
	});

	it("requires an imported Yard even when the product has trusted evidence", async () => {
		const projectDir = await projectWithStaticSite(false);
		const home = await tempHome("hobo-home-no-yard-");
		await publishTrustRoot(home);
		await publishNetlifyEvidence(home);
		const result = await runOffer(projectDir, home);
		expect(result.code).toBe("HOBO_OFFER_YARDS_REQUIRED");
	});

	it("refuses when the Station trusts nobody", async () => {
		const projectDir = await projectWithStaticSite();
		const home = await tempHome("hobo-home-norm-");
		await publishNetlifyEvidence(home);

		const result = await runOffer(projectDir, home);

		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OFFER_REJECTED");
		expect(result.remediation).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/signature verification .* returned unknown/u),
			]),
		);
	});

	it("refuses evidence signed by a key nobody registered", async () => {
		const projectDir = await projectWithStaticSite();
		const home = await tempHome("hobo-home-wrongkey-");
		await publishTrustRoot(home);
		await publishNetlifyEvidence(home, {
			signWith: generateKeyPairSync("ed25519"),
		});

		const result = await runOffer(projectDir, home);

		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OFFER_REJECTED");
		expect(result.remediation).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/signature verification .* returned invalid/u),
			]),
		);
	});

	it("refuses once the evidence has expired", async () => {
		const projectDir = await projectWithStaticSite();
		const home = await tempHome("hobo-home-stale-");
		await publishTrustRoot(home);
		await publishNetlifyEvidence(home);

		const command = createOfferCommand({
			runtime: emptyRuntime,
			now: () => NOW,
		});
		const parsed = parseArgv([
			"offer",
			RECIPE_ID,
			"--at",
			String(NOW + 60 * DAY),
			"--home",
			home,
			"--cwd",
			projectDir,
		]);
		const input = {
			args: parsed.args,
			flags: parsed.flags,
			context: context(projectDir),
		};
		// SAFETY: test fixture matches the CLI command runner contract.
		const result = await command.run(input as never);

		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OFFER_REJECTED");
		expect(result.remediation).toEqual(
			expect.arrayContaining([expect.stringMatching(/evidence expired at/u)]),
		);
	});

	it("refuses an --at that is not epoch milliseconds", async () => {
		const parsed = parseArgv(["offer", RECIPE_ID, "--at", "tomorrow"]);
		const result = await createOfferCommand({ runtime: emptyRuntime }).run({
			args: parsed.args,
			flags: parsed.flags,
			context: context(await projectWithStaticSite()),
		} as never);
		expect(result).toMatchObject({ ok: false, code: "HOBO_OFFER_USAGE" });
	});
});
