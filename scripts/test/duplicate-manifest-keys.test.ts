import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { duplicateManifestKeys } from "../checks/duplicate-manifest-keys.mts";

describe("duplicate manifest keys", () => {
	it("reports a dependency listed twice in one section", () => {
		const text = `{
	"devDependencies": {
		"@hobo/repo-root": "workspace:*",
		"@hobo/bindles": "workspace:*",
		"@hobo/repo-root": "workspace:*"
	}
}`;
		assert.deepEqual(duplicateManifestKeys(text), [
			{ field: "devDependencies", name: "@hobo/repo-root" },
		]);
	});

	it("accepts one name in different sections and outside them", () => {
		const text = `{
	"name": "a",
	"dependencies": { "zod": "^4.0.0" },
	"devDependencies": { "zod": "^4.0.0", "vitest": "^5.1.2" },
	"scripts": { "test": "vitest", "build": "tsrs" }
}`;
		assert.deepEqual(duplicateManifestKeys(text), []);
	});
});
