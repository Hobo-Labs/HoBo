import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	applicationGrants,
	applicationRecovery,
} from "../src/cd-application-target.js";

const build = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;
const grant = (allowed: string[], camp = "east/shop", tenant = "local") => ({
	tenant,
	camp,
	bindle: "shop",
	allowed,
	delivery: { type: "machine", root: "/srv/shop" },
});
let directory = "";
let file = "";

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-recovery-"));
	file = join(directory, "grants.json");
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const decide = () => applicationRecovery(file, "local", "east/shop", build);

it.each([
	["approves the build", [grant([other, build])], "approved"],
	["approves another build", [grant([other])], "revoked"],
	["approves no build", [grant([])], "revoked"],
	["has no grants", [], "revoked"],
	["covers another Camp", [grant([build], "east/docs")], "revoked"],
	["covers another tenant", [grant([build], "east/shop", "acme")], "revoked"],
	["repeats a Camp", [grant([build]), grant([build])], "pending"],
	["repeats a Camp without approval", [grant([]), grant([])], "pending"],
	["breaks its schema", [{ tenant: "local" }], "pending"],
	["breaks another row", [grant([other]), { tenant: "acme" }], "pending"],
	["holds an invalid digest", [grant(["latest"])], "pending"],
	["holds an object", grant([other]), "pending"],
])(
	"decides a recovery when the grants file %s",
	async (_, content, expected) => {
		await writeFile(file, JSON.stringify(content));
		expect(await decide()).toBe(expected);
	},
);

it("waits when the grants file is missing, unreadable or cut short", async () => {
	expect(await decide()).toBe("pending");
	await writeFile(file, JSON.stringify([grant([other])]).slice(0, -2));
	expect(await decide()).toBe("pending");
	expect(
		await applicationRecovery(directory, "local", "east/shop", build),
	).toBe("pending");
});

it("reads other grants when one approves no build", () => {
	const rows = [grant([]), grant([build], "east/docs")];
	expect(
		applicationGrants(JSON.stringify(rows), "local").map(({ camp }) => camp),
	).toEqual(["east/shop", "east/docs"]);
	expect(() => applicationGrants("[]", "local")).toThrow();
});
