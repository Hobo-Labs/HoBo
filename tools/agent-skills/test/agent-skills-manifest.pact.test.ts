import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/agent-skills-manifest.pact.json" with {
	type: "json",
};
import { loadSkillsManifest, SkillParseError } from "../src/index.js";

async function serveManifest(root: string) {
	try {
		return { status: 200, body: await loadSkillsManifest(root) };
	} catch (cause) {
		if (!(cause instanceof SkillParseError)) throw cause;
		return { status: 422, body: { name: cause.name, message: cause.message } };
	}
}

it.each(pact.interactions)("$description", async (interaction) => {
	const root = await mkdtemp(path.join(tmpdir(), "hobo-skills-pact-"));
	try {
		for (const { params } of interaction.providerStates) {
			for (const [file, text] of Object.entries(params.files)) {
				await mkdir(path.join(root, path.dirname(file)), { recursive: true });
				await writeFile(path.join(root, file), text);
			}
		}
		expect(interaction.request).toEqual({
			method: "GET",
			path: "/manifest.json",
		});
		expect(await serveManifest(root)).toEqual(interaction.response);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
