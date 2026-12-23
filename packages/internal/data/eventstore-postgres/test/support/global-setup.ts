import { environmentOverlay } from "@hobo/core/scoped-overlay";
import type { TestProject } from "vitest/node";
import {
	createOwnDatabase,
	planLane,
	serverRequired,
	startLane,
	systemProbe,
} from "./postgres-lane.js";

declare module "vitest" {
	export interface ProvidedContext {
		postgresUrl: string;
		postgresLane: string;
	}
}

export default async function setup(project: Pick<TestProject, "provide">) {
	const lane = await startLane(planLane(systemProbe()));
	if (lane.url === undefined) {
		if (serverRequired(process.env.CI))
			throw new Error(
				`[@hobo/data-eventstore-postgres] CI must run the live PostgreSQL suites, and no server is available: ${lane.reason}`,
			);
		project.provide("postgresUrl", "");
		project.provide("postgresLane", lane.reason);
		process.stderr.write(
			`[@hobo/data-eventstore-postgres] live PostgreSQL lane SKIPPED: ${lane.reason}\n`,
		);
		return async () => {};
	}
	const database = await createOwnDatabase(lane.url).catch(async (error) => {
		await lane.stop();
		throw error;
	});
	project.provide("postgresUrl", database.url);
	project.provide("postgresLane", lane.description);
	process.stderr.write(
		`[@hobo/data-eventstore-postgres] live PostgreSQL lane: ${lane.description}\n`,
	);
	const shared = environmentOverlay().open({
		HOBO_TEST_POSTGRES_URL: lane.url,
	});
	return async () => {
		shared.close();
		await database.drop();
		await lane.stop();
	};
}
