import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FleetLog } from "@hobo/fleet-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inOwnDirectory } from "../../src/sandbox/agent-directory.js";
import { linuxDriversFor, probeLinuxHost } from "../../src/sandbox/index.js";

const scratch: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const dir of scratch.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function temporary(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-cw-"));
	scratch.push(dir);
	return dir;
}

function downloading(kind: string, cacheDir: string): ChildProcess {
	const child = spawn(
		process.execPath,
		[
			"--import",
			fileURLToPath(
				new URL("../../../../../../scripts/lib/ts-loader.mts", import.meta.url),
			),
			fileURLToPath(new URL("./download-child.mts", import.meta.url)),
			kind,
			cacheDir,
		],
		{ stdio: ["ignore", "ignore", "inherit"] },
	);
	children.push(child);
	return child;
}

describe("a download in the shared cache", () => {
	for (const depth of ["a short", "a long"])
		it(`is removed at the next start once its agent was killed, and not before, under ${depth} path`, async () => {
			const home = join(
				temporary(),
				depth === "a long" ? "deep".repeat(30) : "h",
			);
			const caches = {
				image: join(home, "hobo-fleet/images"),
				runtime: join(home, "hobo-fleet"),
			};
			const works = [
				join(caches.image, "work"),
				join(caches.runtime, "runsc/work"),
			];
			const finished = join(caches.image, "rootfs/finished");
			mkdirSync(finished, { recursive: true });
			vi.stubEnv("XDG_CACHE_HOME", home);
			vi.stubEnv("XDG_RUNTIME_DIR", temporary());
			const reports: Parameters<FleetLog>[1][] = [];
			const log: FleetLog = (_event, fields) => {
				if (fields.component === "recovery") reports.push(fields);
			};
			const start = async () => {
				const setup = await probeLinuxHost(
					{
						hostRuntime: join(home, "no-runtime/runsc"),
						cacheDir: caches.runtime,
						allowDownload: false,
					},
					log,
				);
				await linuxDriversFor(
					{ ...setup, privilege: { mode: "rootless", detail: "" } },
					log,
				);
			};
			const contents = () =>
				works.map((work) =>
					existsSync(work)
						? readdirSync(work, { recursive: true, encoding: "utf8" })
								.map((name) => name.replace(/^agent-[0-9a-f]{8}/u, "agent"))
								.sort()
						: [],
				);

			await start();
			expect(contents()).toEqual([[], []]);

			const agents = Object.entries(caches).map(([kind, cacheDir]) =>
				downloading(kind, cacheDir),
			);
			const underWay = [
				["agent", "agent/alive", "agent/rootfs"],
				["agent", "agent/alive", "agent/runtime.tar.bz2"],
			];
			await vi.waitFor(() => expect(contents()).toEqual(underWay), 20_000);
			await start();
			expect(contents()).toEqual(underWay);

			const died = agents.map((agent) => once(agent, "exit"));
			for (const agent of agents) agent.kill("SIGKILL");
			await Promise.all(died);
			expect(contents()).toEqual(underWay);
			await start();
			expect(contents()).toEqual([[], []]);
			expect(existsSync(finished)).toBe(true);
			expect(reports).toEqual([]);
		}, 60_000);

	it("leaves nothing when the work fails, and does not disturb another one", async () => {
		const parent = join(temporary(), "deep".repeat(30));
		await inOwnDirectory(parent, async (outer) => {
			expect(dirname(outer)).toBe(parent);
			await expect(
				inOwnDirectory(parent, async () => {
					throw new Error("the work failed");
				}),
			).rejects.toThrow("the work failed");
			expect(readdirSync(parent)).toHaveLength(1);
			expect(readdirSync(outer)).toEqual(["alive"]);
		});
		expect(readdirSync(parent)).toEqual([]);
	});
});
