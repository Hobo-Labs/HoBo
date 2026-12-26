import { CLOUDFLARE_DOCUMENTED_CLAIM_WINDOW_MINUTES } from "@hobo/cloud-cloudflare";
import { NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS } from "@hobo/cloud-netlify";
import { PROJECT_TRANSFER_CODE_TTL_MS } from "@hobo/cloud-vercel";
import { PRISMA_DOCUMENTED_TTL_HOURS } from "@hobo/data-prisma-postgres";
import { UPSTASH_UNCLAIMED_LIMITS } from "@hobo/data-upstash";
import { describe, expect, it } from "vitest";
import { STANDARD_RECIPE_TERMS } from "../src/deployment-recipes.js";

const HOUR = 60 * 60 * 1000;
const NEON_DOCUMENTED_EXPIRY_HOURS = 72;
const PROVIDER_CLAIM_TERMS = new Map<string, number>([
	["cloudflare", CLOUDFLARE_DOCUMENTED_CLAIM_WINDOW_MINUTES * 60 * 1000],
	["netlify", NETLIFY_ANONYMOUS_CLAIM_WINDOW_MS],
	["neon", NEON_DOCUMENTED_EXPIRY_HOURS * HOUR],
	["prisma", PRISMA_DOCUMENTED_TTL_HOURS * HOUR],
	["upstash", UPSTASH_UNCLAIMED_LIMITS.documentedExpiryHours * HOUR],
	["vercel", PROJECT_TRANSFER_CODE_TTL_MS],
]);
const NO_PROVIDER_TERM = ["convex"];

describe("deployment recipes", () => {
	it("leaves HoBo no access to a Neon database after its owner claims it", () => {
		const authorities = STANDARD_RECIPE_TERMS.flatMap(({ placements }) =>
			placements
				.filter(
					({ productDefinitionId }) =>
						productDefinitionId === "neon.claimable-postgres/v1",
				)
				.map(({ claim }) => claim.creatorAuthorityAfterClaim),
		);
		expect(authorities).toEqual(["absent", "absent", "absent"]);
	});

	for (const { id, yards, placements } of STANDARD_RECIPE_TERMS) {
		it(`${id} promises no longer to claim than each provider allows`, () => {
			for (const { yardId, providerId, lease } of yards) {
				const term = PROVIDER_CLAIM_TERMS.get(providerId);
				if (term === undefined) {
					expect(NO_PROVIDER_TERM).toContain(providerId);
					continue;
				}
				expect(lease.claimByMsFromStart).toBeLessThanOrEqual(term);
				for (const { yardId: placedIn, claim } of placements) {
					if (placedIn !== yardId || !("deadlineMsFromStart" in claim))
						continue;
					expect(claim.deadlineMsFromStart).toBeLessThanOrEqual(term);
				}
			}
		});
	}
});
