import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	createFixtureSession,
	loadSession,
	persistSession,
	SESSION_FILE,
} from "../src/session.js";

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "hobo-session-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it("keeps the issuer of a hosted session and gives a fixture session none", async () => {
	const fixture = createFixtureSession();
	await persistSession(dir, fixture);
	expect(await loadSession(dir)).toEqual(fixture);
	expect(fixture).not.toHaveProperty("issuer");
	const hosted = { ...fixture, issuer: "https://issuer.example" };
	await persistSession(dir, hosted);
	expect(await loadSession(dir)).toEqual(hosted);
});

it.each([null, "", 7, {}])(
	"refuses a session file whose issuer is %j",
	async (issuer) => {
		const session = createFixtureSession();
		const file = await persistSession(dir, session);
		expect(file).toBe(join(dir, SESSION_FILE));
		await writeFile(file, JSON.stringify({ ...session, issuer }));
		expect(await loadSession(dir)).toBeNull();
	},
);
