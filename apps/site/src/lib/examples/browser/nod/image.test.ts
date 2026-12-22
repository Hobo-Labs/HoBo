import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Pinned } from "./guest.js";
import { imageDisk, imagePartBytes, splitImage } from "./image.js";

const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
const bytes = new Uint8Array(imagePartBytes * 2 + 1536).map(
	(_, index) => (index * 31 + (index >> 12)) & 255,
);
const { image, files } = splitImage(
	bytes,
	{ url: "https://example.org/debian.erofs", sha256: sha256(bytes) },
	sha256,
);

async function stored(part: Pinned) {
	const found = files.get(part.url);
	if (!found) throw new Error(`missing ${part.url}`);
	return found;
}

describe("Nod's Linux image in parts", () => {
	it("reads the same bytes as the whole image, across part boundaries and to its end", async () => {
		const disk = imageDisk(image, stored);
		expect(disk.size).toBe(bytes.length);
		for (const [offset, lengths] of [
			[0, [512]],
			[imagePartBytes - 512, [256, 1024]],
			[512, [imagePartBytes * 2]],
			[bytes.length - 512, [512]],
		] as const) {
			const views = lengths.map((length) => new Uint8Array(length));
			await disk.read(offset, views);
			let position = offset;
			for (const view of views) {
				const expected = bytes.subarray(position, position + view.length);
				expect(Buffer.compare(view, expected)).toBe(0);
				position += view.length;
			}
		}
	});

	it("rejects a read past the end", async () => {
		const disk = imageDisk(image, stored);
		await expect(
			disk.read(bytes.length - 256, [new Uint8Array(512)]),
		).rejects.toThrow(RangeError);
	});

	it("tries a part again after a failed load and reports one that keeps failing", async () => {
		let failures = 2;
		const flaky = imageDisk(image, async (part) => {
			if (failures-- > 0) throw new Error("offline");
			return stored(part);
		});
		const view = new Uint8Array(512);
		await flaky.read(0, [view]);
		expect(Buffer.compare(view, bytes.subarray(0, 512))).toBe(0);
		const down = imageDisk(image, async () => {
			throw new Error("offline");
		});
		await expect(down.read(0, [view])).rejects.toThrow("offline");
	});
});
