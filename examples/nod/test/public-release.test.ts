import { readPublicRelease } from "@hobo/bindles";
import {
	parseDeploymentRelease,
	parseReleaseDeclaration,
} from "@hobo/policy/deployment-release";
import { expect, it } from "vitest";
import nod from "../src/bindle.js";
import { images } from "../src/images.js";
import { modelPaths } from "../src/model-paths.js";
import publication from "../src/public-release.json" with { type: "json" };

it("ships a release record that covers the Bindle and every image built for Nod", () => {
	const record = parseDeploymentRelease(publication.record);
	const declaration = parseReleaseDeclaration(
		readPublicRelease(nod.resources.server?.annotations ?? []),
	);
	expect(declaration.application).toBe(record.application);
	expect(modelPaths.map(({ id }) => id)).toContain(declaration.modelSignIn);
	expect([...record.images].sort()).toEqual(
		Object.values(images)
			.filter((image) => !image.includes("@sha256:"))
			.map((image) => image.replace(/:.*$/u, ""))
			.sort(),
	);
});
