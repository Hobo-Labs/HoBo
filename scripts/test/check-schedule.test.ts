import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { mayBuildWorkspace, runScheduled } from "../dev/check-schedule.mts";

const read = (path: string) =>
	readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const scripts: Record<string, string> = JSON.parse(
	read("package.json"),
).scripts;

function expanded(name: string, seen = new Set<string>()): string {
	const text = scripts[name];
	if (!text || seen.has(name)) return "";
	seen.add(name);
	const called = [
		...text.matchAll(/(?:pnpm (?:run )?|node --run )([\w:-]+)/gu),
	].map((match) => expanded(match[1] ?? "", seen));
	const files = [...text.matchAll(/scripts\/[\w/.-]+\.m?ts/gu)]
		.filter(([file]) => !file.includes("with-pinned-node"))
		.map(([file]) => read(file));
	return [text, ...called, ...files].join("\n");
}

const run = (name: string) => ({ command: "pnpm", args: ["run", name] });

describe("agent:check scheduling", () => {
	it("knows every selected script that can build workspace packages", () => {
		const selected = new Set(
			[
				...read("scripts/dev/relevant-check-policy.ts").matchAll(
					/"run",\s*"([\w:-]+)"/gu,
				),
			].map((match) => match[1] ?? ""),
		);
		const building = [...selected].filter((name) =>
			/\bturbo run|"turbo",\s*"run"|root-build|pnpm --filter|\bvitest run/u.test(
				expanded(name),
			),
		);
		assert.ok(building.includes("test:root"));
		assert.deepEqual(
			building.filter((name) => !mayBuildWorkspace(run(name))),
			[],
		);
	});

	it("runs checks that build one at a time and the others beside them", async () => {
		const checks = [
			run("lint:all"),
			run("test:root"),
			run("test:changed"),
			{ command: "pnpm", args: ["exec", "turbo", "run", "typecheck:root"] },
			run("docs:coverage"),
		];
		const active = new Set<(typeof checks)[number]>();
		let most = 0;
		const statuses = await runScheduled(checks, 4, async (check) => {
			active.add(check);
			most = Math.max(most, active.size);
			assert.ok([...active].filter(mayBuildWorkspace).length <= 1);
			await new Promise((resolve) => setImmediate(resolve));
			active.delete(check);
			return checks.indexOf(check);
		});
		assert.deepEqual(statuses, [0, 1, 2, 3, 4]);
		assert.equal(most, 3);
	});
});
