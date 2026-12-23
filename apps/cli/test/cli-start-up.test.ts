import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CANONICAL_VERBS } from "@hobo/commands/argv";
import { createCommandShell } from "@hobo/commands/shell";
import { describe, expect, it } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";
import { lazyCommand } from "../src/lazy-command.js";
import { runTextRequest } from "../src/text-request.js";

const STATIC_IMPORT = /^import (?!type )[^;]*? from "([^"]+)";/gmu;
const USED_BY_EVERY_RUN = ["./add-command.js", "./cd-release-command.js"];

describe("what the hobo binary loads before a command runs", () => {
	it("answers help and unknown verbs as the composed CLI does", async () => {
		const composed = createComposedHoboCli();
		const verbs = CANONICAL_VERBS.map(({ name }) => name);
		for (const args of [
			...verbs
				.filter((verb) => verb !== "ci")
				.flatMap((verb) => [
					[verb, "--help"],
					[verb, "--help", "--json"],
				]),
			["bogus"],
			["bogus", "--json"],
			["bogus", "--help"],
		])
			expect(await runTextRequest(args), args.join(" ")).toEqual(
				await composed.run(args),
			);
	});

	it("imports a command only when it runs", () => {
		const source = readFileSync(
			join(import.meta.dirname, "../src/cli.ts"),
			"utf8",
		);
		const commands = [...source.matchAll(STATIC_IMPORT)]
			.map((match) => match[1])
			.filter((path) => path === "@hobo/cd" || path?.endsWith("-command.js"))
			.filter((path) => path !== "./lazy-command.js");
		expect(commands.sort()).toEqual(USED_BY_EVERY_RUN);
	});

	it("loads a lazy command once, on its first run", async () => {
		let loads = 0;
		const recipes = lazyCommand<"recipes">(async () => {
			loads += 1;
			return { run: async () => ({ message: "ran" }) };
		});
		const shell = createCommandShell({ commands: { recipes } });
		await shell.run(["recipes", "--help"]);
		expect(loads).toBe(0);
		for (let run = 0; run < 2; run += 1)
			expect((await shell.run(["recipes"])).stdout).toContain("ran");
		expect(loads).toBe(1);
	});
});
