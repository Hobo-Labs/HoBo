import { describe, expect, it } from "vitest";
import {
	assertExitCode,
	assertJsonFieldEquals,
	runHoboCli,
} from "../steps/implementations.ts";
import { createWorld } from "../steps/world.ts";

describe("product CLI", () => {
	it("lists canonical commands in help", () => {
		const world = createWorld("cli-product");
		runHoboCli(world, "--help");
		assertExitCode(world, 0);
		expect(world.lastStdout).toContain("Canonical verbs:");
		expect(world.lastStdout).toContain("doctor");
	});

	it("names the replacement when a removed command is run", () => {
		const world = createWorld("cli-product");
		runHoboCli(world, "deploy --json");
		assertExitCode(world, 2);
		assertJsonFieldEquals(world, "status", "error");
		assertJsonFieldEquals(world, "code", "HOBO_CLI_USAGE");
		expect(world.lastStdout).toContain("Use `hobo up`");
	});
});
