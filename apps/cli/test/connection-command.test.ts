import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "@hobo/commands";
import { afterEach, describe, expect, it } from "vitest";

import { createConnectionCommand } from "../src/connection-command.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

describe("hobo connection command", () => {
	it("create → authorize → list → get → revoke", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-conn-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const cmd = createConnectionCommand({ hoboHome });

		const created = await cmd.run({
			context: { cwd: hoboHome },
			flags: {
				home: hoboHome,
				subcommandOptions: {
					alias: "work",
					scopes: "tasks:read,tasks:write",
					station: "test-station",
				},
			},
			args: ["create", "asana"],
			emitProgress: () => {},
		});
		expect(created.ok).toBe(true);
		const id = (created.data as { connection: { id: string } }).connection.id;

		const authorize = parseArgv([
			"connection",
			"authorize",
			"work",
			"--installation-id",
			"inst-1",
			"--home",
			hoboHome,
		]);
		const authorized = await cmd.run({
			context: { cwd: hoboHome },
			flags: authorize.flags,
			args: authorize.args,
			emitProgress: () => {},
		} as never);
		expect(authorized.ok).toBe(true);
		expect(
			(authorized.data as { connection: { status: string } }).connection,
		).toMatchObject({ status: "active", installationId: "inst-1" });

		const listed = await cmd.run({
			context: { cwd: hoboHome },
			flags: { home: hoboHome, subcommandOptions: { provider: "asana" } },
			args: ["list"],
			emitProgress: () => {},
		});
		expect(listed.ok).toBe(true);
		expect((listed.data as { count: number }).count).toBe(1);

		const got = await cmd.run({
			context: { cwd: hoboHome },
			flags: { home: hoboHome },
			args: ["get", id],
			emitProgress: () => {},
		});
		expect(got.ok).toBe(true);

		const revoked = await cmd.run({
			context: { cwd: hoboHome },
			flags: { home: hoboHome },
			args: ["revoke", "work"],
			emitProgress: () => {},
		});
		expect(revoked.ok).toBe(true);
		expect(
			(revoked.data as { connection: { status: string } }).connection.status,
		).toBe("revoked");
	});
});
