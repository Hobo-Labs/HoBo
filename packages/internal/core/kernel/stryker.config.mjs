import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const unmutated = mkdtempSync(join(tmpdir(), "hobo-core-mutation-"));
process.once("exit", () => rmSync(unmutated, { recursive: true, force: true }));
const resolverSource = join(unmutated, "resource-resolver.ts");
copyFileSync(
	new URL("./src/ports/resource-resolver.ts", import.meta.url),
	resolverSource,
);
process.env.HOBO_MUTATION_RESOLVER_SOURCE = resolverSource;

export default {
	_comment:
		"Mutation testing scoped to the parse boundaries that guard credentials, transport reach, and canonical ordering. Line coverage proves a test executed a line; mutation score proves a test would NOTICE if that line changed. These three modules are where a silently-passing test is most dangerous, so they are the ones held to a mutation threshold. Scoped deliberately: mutating all 1670 statements of @hobo/core would take far longer than a developer will wait, and a gate nobody runs is not a gate.",
	packageManager: "pnpm",
	testRunner: "vitest",
	vitest: {
		configFile: fileURLToPath(
			new URL("./vitest.mutation.config.ts", import.meta.url),
		),
	},
	coverageAnalysis: "perTest",
	inPlace: true,
	disableTypeChecks: false,
	mutate: [
		"src/ports/capability-slot.ts",
		"src/ports/resource-resolver.ts",
		"src/ports/http-transport.ts",
	],
	reporters: ["clear-text", "progress"],
	clearTextReporter: {
		maxTestsToLog: 0,
	},
	thresholds: {
		high: 90,
		low: 80,
		break: 70,
	},
	timeoutMS: 20000,
	concurrency: 4,
	plugins: ["@stryker-mutator/vitest-runner"],
	baseline_comment:
		"Measured 2026-12-23: overall 76.37% (capability-slot 75.65, resource-resolver 72.89, http-transport 81.11), 4 minutes 39 seconds on a busy 4-CPU container. break is set at 70, below what the tests already achieve; raise it as the score improves.",
};
