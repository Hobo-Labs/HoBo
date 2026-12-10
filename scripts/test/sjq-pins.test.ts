import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");

function sjqPinLines(path: string): string {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().startsWith("sjq-"))
		.map((line) => line.trim())
		.join("\n");
}

describe("sjq release pins", () => {
	it("keeps install-sjq/pins.env aligned with .github/action-pins.env", () => {
		const actionPins = join(root, ".github/action-pins.env");
		const compositePins = join(root, ".github/actions/install-sjq/pins.env");
		assert.equal(sjqPinLines(compositePins), sjqPinLines(actionPins));
	});
});
