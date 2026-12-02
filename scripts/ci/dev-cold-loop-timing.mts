#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveProjectDevRuntime } from "../../apps/hobo/src/compose.ts";
import { writeFixtureProject } from "../../packages/surfaces/cli/src/codegen/fixture.ts";
import { scaffoldHoboProject } from "../../packages/surfaces/cli/src/commands/new.ts";
import {
	bootLocalCamp,
	DEV_COLD_BUDGET_MS,
} from "../../packages/surfaces/cli/src/dev/local-camp.ts";
import {
	parseProjectName,
	parseTemplateId,
} from "../../packages/surfaces/cli/src/types/scaffold.ts";

const CREDENTIAL_ENV_VARS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AZURE_CLIENT_ID",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GITHUB_TOKEN",
	"OPENAI_API_KEY",
];

async function main(): Promise<void> {
	for (const key of CREDENTIAL_ENV_VARS) {
		if (process.env[key]) {
			console.error(
				`credential env var must not be set for offline cold boot: ${key}`,
			);
			process.exit(1);
		}
	}

	const root = await mkdtemp(path.join(tmpdir(), "hobo-cold-loop-"));
	const started = performance.now();
	try {
		const { projectDir } = await scaffoldHoboProject({
			cwd: root,
			name: parseProjectName("hello-bindle"),
			template: parseTemplateId("api"),
		});
		await writeFixtureProject(projectDir);

		const runtime = await resolveProjectDevRuntime(projectDir);
		const boot = await bootLocalCamp(runtime, {
			deploymentId: "dev-cold-loop",
			emitProgress: (message) => console.error(message),
		});
		const elapsed = Math.round(performance.now() - started);

		if (boot.served.status !== 200) {
			console.error(`expected HTTP 200, got ${boot.served.status}`);
			process.exit(1);
		}
		if (elapsed > DEV_COLD_BUDGET_MS) {
			console.error(
				`cold boot ${elapsed}ms exceeds budget ${DEV_COLD_BUDGET_MS}ms`,
			);
			process.exit(1);
		}

		console.log(
			JSON.stringify({
				ok: true,
				localUrl: boot.localUrl,
				runtime: boot.runtime,
				offline: boot.offline,
				elapsedMs: elapsed,
				budgetMs: DEV_COLD_BUDGET_MS,
			}),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
