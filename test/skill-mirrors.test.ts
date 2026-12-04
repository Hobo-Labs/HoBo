import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, test } from "vitest";

import {
	compareSkill,
	discoverMirroredSkills,
} from "../scripts/agent/check-skill-mirrors.js";

test("skill-mirror gate: equal mirrors pass, drifted mirrors fail, absent-on-both passes", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "mirror-gate-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, ".claude/skills/repo"), { recursive: true });
	await mkdir(path.join(root, ".agents/skills/repo"), { recursive: true });
	await writeFile(path.join(root, ".claude/skills/repo/SKILL.md"), "same\n");
	await writeFile(path.join(root, ".agents/skills/repo/SKILL.md"), "same\n");

	assert.deepEqual(compareSkill("repo", root), []);
	assert.deepEqual(compareSkill("sdlc", root), []);

	await writeFile(path.join(root, ".agents/skills/repo/SKILL.md"), "drifted\n");
	assert.ok(compareSkill("repo", root).some((p) => p.includes("differs")));
});

test("skill-mirror gate: discovery covers every skill shared by both trees plus the required set", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "mirror-discover-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, ".claude/skills/shared-extra"), {
		recursive: true,
	});
	await mkdir(path.join(root, ".agents/skills/shared-extra"), {
		recursive: true,
	});
	await mkdir(path.join(root, ".claude/skills/claude-only"), {
		recursive: true,
	});

	const discovered = discoverMirroredSkills(root);
	assert.ok(discovered.includes("shared-extra"), "shared skill discovered");
	assert.ok(!discovered.includes("claude-only"), "one-sided skill excluded");
	for (const required of ["repo", "sdlc"]) {
		assert.ok(discovered.includes(required), `required skill ${required}`);
	}
});
