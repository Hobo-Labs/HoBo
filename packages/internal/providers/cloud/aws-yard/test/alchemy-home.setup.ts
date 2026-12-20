import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentOverlay } from "@hobo/core/scoped-overlay";
import { afterAll } from "vitest";

const profile = mkdtempSync(join(tmpdir(), "hobo-alchemy-test-profile-"));
const environment = environmentOverlay().open({ ALCHEMY_HOME: profile });

afterAll(async () => {
	environment.close();
	await rm(profile, { recursive: true, force: true });
});
