import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { filesOverLimit } from "./publish-limit.js";

let dist = "";
beforeAll(() => {
	dist = mkdtempSync(join(tmpdir(), "hobo-publish-limit-"));
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));

it("names each built file over the publish limit and accepts one at it", () => {
	const limit = 1024;
	mkdirSync(join(dist, "examples/nod"), { recursive: true });
	for (const [name, size] of [
		["index.html", 10],
		["examples/at-limit.zip", limit],
		["examples/nod/debian.erofs", limit + 1],
	] as const) {
		writeFileSync(join(dist, name), "");
		truncateSync(join(dist, name), size);
	}
	expect(filesOverLimit(dist, limit)).toEqual([
		"examples/nod/debian.erofs (1025 bytes)",
	]);
});
