import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentOverlay } from "@hobo/core/scoped-overlay";

export async function isolateAlchemyHome() {
	const directory = await mkdtemp(join(tmpdir(), "hobo-alchemy-test-profile-"));
	const environment = environmentOverlay().open({ ALCHEMY_HOME: directory });
	return async () => {
		environment.close();
		await rm(directory, { recursive: true, force: true });
	};
}
