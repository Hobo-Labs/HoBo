import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseSolutionRecipe } from "@hobo/manifest-recipes";
import { describe, expect, it } from "vitest";
import { serverRecipe } from "../src/recipes.ts";
import { publishedRevision, serverSetup } from "../src/server-setup.ts";

const REVISION = "a".repeat(40);
const USER_DATA_LIMIT_BYTES = 64 * 1024;
const PUBLIC_REMOTE = "https://github.com/Hobo-Labs/HoBo.git";

describe("first boot of a new Nod server", () => {
	const setup = serverSetup(REVISION);

	it("is a valid script that fits in provider user data", () => {
		execFileSync("bash", ["-n"], { input: setup });
		expect(Buffer.byteLength(setup)).toBeLessThan(USER_DATA_LIMIT_BYTES);
	});

	it("carries the reviewed host setup and one pinned revision", () => {
		const hostSetup = readFileSync(
			new URL("../host-setup.sh", import.meta.url),
			"utf8",
		);
		expect(setup).toContain(hostSetup.trimEnd());
		expect(setup).toContain(`git checkout -q --detach ${REVISION}`);
	});

	it.each(["main", "abc1234", `${REVISION}; reboot`])(
		"refuses %j as a revision",
		(revision) => {
			expect(() => serverSetup(revision)).toThrow(/full Git commit ID/u);
		},
	);
});

describe("the new server offer", () => {
	it("offers one server with a time and a spending limit", () => {
		const setup = serverSetup(REVISION);
		const { placements } = parseSolutionRecipe(serverRecipe(setup));
		expect(placements).toHaveLength(1);
		expect(placements[0]?.server).toMatchObject({
			region: "nyc3",
			hours: 24,
			maximumUsdMicros: 5_000_000,
			setupDigest: `sha256:${createHash("sha256").update(setup).digest("hex")}`,
		});
	});

	const checkout =
		(remote: string, containing: string) =>
		(...args: readonly string[]) => {
			if (args[0] === "rev-parse") return REVISION;
			if (args[0] === "for-each-ref") return containing;
			return args[1] === "get-url" ? remote : "origin";
		};

	it.each([
		["a pushed commit", PUBLIC_REMOTE, "refs/remotes/origin/main", REVISION],
		["a commit that was not pushed", PUBLIC_REMOTE, "", undefined],
		[
			"another repository",
			"https://example.com/hobo.git",
			"refs/remotes/origin/main",
			undefined,
		],
	])("finds the revision of %s", (_name, remote, containing, revision) => {
		expect(publishedRevision(checkout(remote, containing))).toBe(revision);
	});

	it("has no revision outside a Git checkout", () => {
		expect(
			publishedRevision(() => {
				throw new Error("not a git repository");
			}),
		).toBeUndefined();
	});
});
