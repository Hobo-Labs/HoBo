import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	parsePinnedImage,
	pinnedContainerImages,
} from "../contracts/pinned-container-images.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

it("compose.pact.yml uses the pinned-container-images catalog", async () => {
	const composePath = fileURLToPath(
		new URL("../contracts/compose.pact.yml", import.meta.url),
	);
	const text = await readFile(composePath, "utf8");
	for (const ref of Object.values(pinnedContainerImages)) {
		expect(text).toContain(ref);
	}
});

describe("parsePinnedImage", () => {
	it("pins every catalog image by digest alone", () => {
		for (const ref of Object.values(pinnedContainerImages)) {
			const image = parsePinnedImage(ref);
			expect(image.reference).toBe(`${image.repository}@${image.digest}`);
			expect(image.reference).not.toMatch(/:[^/@]+@/u);
		}
	});

	it("drops the tag from a tagged reference", () => {
		expect(parsePinnedImage(`postgres:17-alpine@${DIGEST}`)).toEqual({
			repository: "postgres",
			tag: "17-alpine",
			digest: DIGEST,
			reference: `postgres@${DIGEST}`,
		});
	});

	it("keeps a registry port in the repository", () => {
		expect(
			parsePinnedImage(`localhost:5000/team/app:1.2@${DIGEST}`),
		).toMatchObject({
			repository: "localhost:5000/team/app",
			tag: "1.2",
			reference: `localhost:5000/team/app@${DIGEST}`,
		});
		expect(parsePinnedImage(`localhost:5000/team/app@${DIGEST}`)).toMatchObject(
			{ repository: "localhost:5000/team/app", tag: undefined },
		);
	});

	it("refuses a reference without a full sha256 digest", () => {
		for (const ref of [
			"postgres:17-alpine",
			"postgres@sha256:abc",
			`@${DIGEST}`,
		])
			expect(() => parsePinnedImage(ref)).toThrow();
	});
});
