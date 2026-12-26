import { describe, expect, it } from "vitest";
import { STANDARD_RECIPE_TERMS } from "../src/deployment-recipes.js";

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
});
