import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	duplicateJsonKeys,
	trackedManifestDuplicateKeys,
} from "../checks/duplicate-json-keys.mts";

describe("duplicate JSON keys", () => {
	it("reports a key repeated in one object with its line", () => {
		assert.deepEqual(
			duplicateJsonKeys(
				'{\n\t"devDependencies": {\n\t\t"a": "1",\n\t\t"b": "1",\n\t\t"a": "2"\n\t}\n}\n',
			),
			[{ line: 5, key: "a" }],
		);
	});

	it("compares decoded keys", () => {
		assert.deepEqual(duplicateJsonKeys('{"a": 1, "\\u0061": 2}'), [
			{ line: 1, key: "a" },
		]);
	});

	it("accepts one key in sibling, nested and array objects", () => {
		assert.deepEqual(
			duplicateJsonKeys(
				'{"a": {"x": 1}, "b": {"x": "a:"}, "c": [{"x": 1}, {"x": 2}], "d": ["x", "x"]}',
			),
			[],
		);
	});

	it("finds no repeated key in a tracked workspace manifest", () => {
		assert.deepEqual(trackedManifestDuplicateKeys(), []);
	});
});
