import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";

const workflow = readFileSync(
	join(import.meta.dirname, "../../.github/workflows/release-hobo.yml"),
	"utf8",
);

const guard =
	workflow
		.split("  release-npm-required:")[1]
		?.split("  release-pages-gate:")[0] ?? "";
const script = guard.split("        run: |\n")[1] ?? "";
const met = Array.from({ length: 8 }, () => "success").join(" ");

function runGuard(env: Record<string, string>) {
	return spawnSync("bash", ["-c", script], {
		env: { PATH: "/usr/bin:/bin", ...env },
		encoding: "utf8",
	});
}

test("the SDK publication gate runs for every train that would publish npm", () => {
	assert.match(guard, /needs\.release-main-train-gate\.outputs\.run == 'true'/);
	assert.match(guard, /startsWith\(github\.ref, 'refs\/tags\/sdk-v'\)/);
	assert.match(
		guard,
		/github\.event_name == 'workflow_dispatch' && inputs\.push_images/,
	);
	assert.doesNotMatch(guard, /vars\./);
	const npm =
		workflow.split("  release-npm:")[1]?.split("  release-npm-required:")[0] ??
		"";
	for (const need of [
		"route",
		"release-main-train-gate",
		"release-oci-build-tag",
		"release-oci-build-cli",
		"release-oci-build-mcp",
		"release-hobo-cli",
		"release-hobo-integration",
	]) {
		assert.match(npm, new RegExp(`needs\\.${need}\\.result == 'success'`));
		assert.match(
			guard,
			new RegExp(`\\$\\{\\{ needs\\.${need}\\.result \\}\\}`),
		);
	}
	assert.match(
		guard,
		/needs\.release-main-train-gate\.outputs\.run == 'true' && 'success' \|\| needs\.release-contract\.result/,
	);
	assert.ok(script);
});

test("the gate passes a published SDK and an owner switch-off, and fails anything else", () => {
	assert.equal(runGuard({ NPM_RESULT: "success" }).status, 0);
	const off = runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met });
	assert.equal(off.status, 0);
	assert.match(off.stdout, /::notice title=npm not published::/u);
	assert.equal(runGuard({}).status, 1);
	assert.equal(
		runGuard({ NPM_RESULT: "failure", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({ NPM_RESULT: "cancelled", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.replace(/success$/u, "failure"),
		}).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.split(" ").slice(1).join(" "),
		}).status,
		1,
	);
	assert.equal(runGuard({ NPM_RESULT: "skipped" }).status, 1);
});

test("release tags require the SDK publication gate except an independent CLI tag", () => {
	const main =
		workflow.split("  release-tag:")[1]?.split("  release-github:")[0] ?? "";
	const independent =
		workflow
			.split("  release-github:")[1]
			?.split("  release-integration-measure-gate:")[0] ?? "";
	assert.match(main, /needs\.release-npm-required\.result == 'success' &&/);
	assert.match(main, /needs: \[[^\]]*release-npm-required/);
	assert.match(
		independent,
		/\(startsWith\(github\.ref, 'refs\/tags\/cli-v'\) \|\| needs\.release-npm-required\.result == 'success'\) &&/,
	);
	assert.match(independent, /needs: \[[^\]]*release-npm-required/);
	assert.doesNotMatch(main, /vars\./);
	assert.doesNotMatch(independent, /vars\./);
});
