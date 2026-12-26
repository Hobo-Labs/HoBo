import { describe, expect, it } from "vitest";

import { GET } from "../../pages/examples/index.json.js";

describe("Examples catalog endpoint", () => {
	it("prerenders the repository catalog as JSON", async () => {
		const response = await GET({} as never);
		type CatalogRow = { id: string; sourcePath: string };
		const catalog = (await response.json()) as CatalogRow[];

		expect(response.headers.get("content-type")).toContain("application/json");
		expect(catalog.length).toBeGreaterThanOrEqual(1);
		expect(catalog.length).toBeLessThanOrEqual(2);
		const hello = catalog.find((row) => row.id === "hello-world");
		expect(hello?.sourcePath).toBe("examples/try-site/apps/hello-world/app.ts");
	}, 60_000);
});
