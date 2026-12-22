import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

test("fast test script is root-only and full quiet unit lane remains explicit", () => {
	const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
		scripts: Record<string, string>;
	};

	assert.equal(
		packageJson.scripts["test:fast"],
		"sh scripts/dev/with-pinned-node.sh node scripts/dev/run-tests.ts --quiet --no-artifacts",
	);
	assert.equal(
		packageJson.scripts["test:unit:quiet"],
		"sh scripts/dev/with-pinned-node.sh node scripts/dev/run-unit-tests.ts --quiet",
	);
	assert.equal(
		packageJson.scripts["lint:slop"],
		"node --experimental-strip-types --no-warnings scripts/checks/lint.mts --engine=slop",
	);
	assert.equal(
		packageJson.scripts["lint:slop:changed"],
		"node --experimental-strip-types --no-warnings scripts/checks/lint-slop-changed.mts",
	);
	assert.equal(
		packageJson.scripts.typecheck,
		'turbo run typecheck --filter "./packages/**" --filter "./apps/*" --filter "./tools/*" --concurrency=100%',
	);
});

test("root tests build the CLI verbs imported by the docs suite", () => {
	const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
	assert.match(
		scripts["test:root"].split("&&")[0],
		/--filter=@hobo\/cli-shell(?:\s|$)/u,
	);
});
