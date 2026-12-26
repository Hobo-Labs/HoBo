import { describe, expect, it } from "vitest";

import { GET } from "../../pages/examples/index.json.js";

describe("Examples catalog endpoint", () => {
	it("prerenders the repository catalog as JSON", async () => {
		const response = await GET({} as never);
		type CatalogRow = { id: string; sourcePath: string; execution: unknown };
		const catalog = (await response.json()) as CatalogRow[];

		expect(response.headers.get("content-type")).toContain("application/json");
		expect(catalog).toHaveLength(1);
		expect(catalog[0]?.sourcePath).toBe(
			"examples/try-site/apps/hello-world/app.ts",
		);
		expect(catalog[0]?.execution).toEqual({
			mode: "browser",
			availability: "available",
		});
	}, 60_000);
});
