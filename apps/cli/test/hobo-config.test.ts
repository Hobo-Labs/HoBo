import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import {
	HoboConfigError,
	loadHoboRelays,
	loadOptionalHoboRelays,
	parseHoboConfig,
	relayMcpEndpoint,
} from "../src/config/hobo-config.js";

const root = repoRoot(import.meta.url);
const fixtures = fileURLToPath(
	new URL("../data-models/fixtures/hobo_config", import.meta.url),
);
const fixture = (kind: "valid" | "invalid", name: string) =>
	readFileSync(path.join(fixtures, kind, name), "utf8");

describe("HoBo's relay config", () => {
	it("gives HoBo CI and HoBo CD the general relay when they name none of their own", async () => {
		const relays = await loadHoboRelays(root);
		expect(relays).toEqual({
			hobo: "https://hobo-ci.vercel.app",
			ci: "https://hobo-ci.vercel.app",
			cd: "https://hobo-ci.vercel.app",
		});
		expect(relayMcpEndpoint(relays)).toBe("https://hobo-ci.vercel.app/mcp");
	});

	it("lets HoBo CI and HoBo CD each use a relay of their own", () => {
		expect(
			parseHoboConfig(fixture("valid", "separate-ci-cd-relays.json")),
		).toEqual({
			hobo: "https://hobo.example.com",
			ci: "https://ci.example.com",
			cd: "https://cd.example.com",
		});
	});

	it("accepts every valid fixture and refuses every invalid one, as the CUE schema does", () => {
		for (const name of readdirSync(path.join(fixtures, "valid")))
			expect(() => parseHoboConfig(fixture("valid", name))).not.toThrow();
		for (const name of readdirSync(path.join(fixtures, "invalid")))
			expect(() => parseHoboConfig(fixture("invalid", name)), name).toThrow(
				HoboConfigError,
			);
	});

	it("reads no relays from a checkout without .hobo/hobo.json", async () => {
		expect(await loadOptionalHoboRelays(fixtures)).toBeUndefined();
		expect((await loadOptionalHoboRelays(root))?.ci).toBe(
			"https://hobo-ci.vercel.app",
		);
	});

	it("refuses unknown fields and text that is not JSON", () => {
		expect(() =>
			parseHoboConfig('{"relay":{"origin":"https://a.example"},"extra":1}'),
		).toThrow(HoboConfigError);
		expect(() => parseHoboConfig("not json")).toThrow(HoboConfigError);
	});
});
