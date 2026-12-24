import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitEnvironment } from "../../../scripts/lib/pins-git-core.ts";
import { restoreProcessState } from "./support/restore-process-state.js";

const MODULE_MOCK =
	/\bvi\.(?:mock|doMock|unmock|doUnmock|hoisted|resetModules)\(/u;
const LEFTOVER = "HOBO_TEST_LEFTOVER";
const nativeFetch = globalThis.fetch;
const nativeNow = Date.now;
const { HOBO_HOME, PATH } = process.env;

afterEach(restoreProcessState);

describe("process state between test files", () => {
	it("puts back assigned, added and deleted environment variables", () => {
		process.env.PATH = "/changed";
		process.env[LEFTOVER] = "1";
		restoreProcessState();
		expect(process.env.PATH).toBe(PATH);
		expect(process.env[LEFTOVER]).toBeUndefined();

		delete process.env.PATH;
		vi.stubEnv(LEFTOVER, "1");
		restoreProcessState();
		expect(process.env.PATH).toBe(PATH);
		expect(process.env[LEFTOVER]).toBeUndefined();
	});

	it("keeps the HoBo home the current file was given", () => {
		restoreProcessState();
		expect(process.env.HOBO_HOME).toBe(HOBO_HOME);
	});

	it("never restores a variable that names the caller's git repository", () => {
		process.env.GIT_DIR = "/changed";
		restoreProcessState();
		expect(process.env).toEqual(gitEnvironment());
	});

	it("puts back assigned, stubbed, spied and faked globals", () => {
		globalThis.fetch = async () => new Response();
		restoreProcessState();
		expect(globalThis.fetch).toBe(nativeFetch);

		vi.stubGlobal("fetch", async () => new Response());
		vi.spyOn(Date, "now").mockReturnValue(0);
		restoreProcessState();
		expect(globalThis.fetch).toBe(nativeFetch);
		expect(Date.now).toBe(nativeNow);

		vi.useFakeTimers();
		restoreProcessState();
		expect(vi.isFakeTimers()).toBe(false);
	});

	it("removes signal listeners a file left behind and keeps the earlier ones", () => {
		const earlier = process.rawListeners("SIGTERM");
		process.once("SIGTERM", () => {});
		process.on("SIGTERM", () => {});
		restoreProcessState();
		expect(process.rawListeners("SIGTERM")).toEqual(earlier);
	});

	it("has no test file that replaces modules in the shared graph", () => {
		const root = import.meta.dirname;
		const replacing = readdirSync(root, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".ts"))
			.filter((file) =>
				MODULE_MOCK.test(readFileSync(join(root, file), "utf8")),
			);
		expect(replacing).toEqual([]);
	});
});
