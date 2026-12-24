import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);
const SETUP = fileURLToPath(
	new URL("./auth-setup-process.ts", import.meta.url),
);

describe("overlapping hobo login --setup processes", () => {
	let home: string;
	const running: ChildProcess[] = [];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "hobo-setup-overlap-"));
	});

	afterEach(() => {
		for (const child of running.splice(0)) child.kill();
		rmSync(home, { recursive: true, force: true });
	});

	const prepare = async (boxId: string, authDb: string) => {
		const child = spawn(
			process.execPath,
			["--experimental-transform-types", "--import", SOURCE_LOADER, SETUP],
			{ stdio: ["pipe", "pipe", "inherit"] },
		);
		running.push(child);
		const lines = createInterface({ input: child.stdout })[
			Symbol.asyncIterator
		]();
		child.stdin.write(
			`${JSON.stringify({
				secret: "overlapping-setup-signing-secret-at-least-32",
				hoboHome: home,
				workspaceId: "ws-overlap",
				sessionId: `sess-${boxId}`,
				ownerEmail: "overlap@hobo.localhost",
				boxId,
				authDbPath: join(home, authDb),
				domainDbPath: join(home, "domain.sqlite"),
			})}\n`,
		);
		expect((await lines.next()).value).toBe("ready");
		return async () => {
			child.stdin.write("go\n");
			return JSON.parse((await lines.next()).value);
		};
	};

	const setUp = async (boxes: readonly string[], authDb: string) => {
		const starts = await Promise.all(boxes.map((box) => prepare(box, authDb)));
		return Promise.all(starts.map((start) => start()));
	};

	const expectOneAtATime = (results: readonly { code?: string }[]) => {
		expect(results.some(({ code }) => code === undefined)).toBe(true);
		for (const { code } of results)
			expect([undefined, "HOBO_AUTH_STORE_NOT_READY"]).toContain(code);
	};

	it.each([
		"a new workspace",
		"a healthy workspace whose auth store was replaced",
	])(
		"leaves %s usable",
		async (workspace) => {
			const healthy = workspace !== "a new workspace";
			if (healthy)
				expect(await setUp(["first"], "auth.sqlite")).toEqual([
					{ box: "first" },
				]);
			const authDb = healthy ? "replaced.sqlite" : "auth.sqlite";
			const overlapping = await setUp(["second", "third"], authDb);
			expectOneAtATime(overlapping);
			expect(await setUp(["fourth"], authDb)).toEqual([{ box: "fourth" }]);
		},
		120_000,
	);
});
