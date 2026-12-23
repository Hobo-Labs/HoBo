import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { collectStream } from "@hobo/control-plane";
import { repoPath } from "@hobo/repo-root";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { describe, expect, it, vi } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import { isJsonObject } from "../src/json.js";
import {
	readLocalDeployment,
	recordLocalDeployment,
	startLocalDeployment,
} from "../src/local-deployment.js";
import { localUpDiagnostic } from "./support/local-up-diagnostic.js";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const bindles = repoPath(
	import.meta.url,
	"packages/internal/core/bindles/dist/index.js",
);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function assertLoopbackOrigin(origin: string): void {
	const host = new URL(origin).hostname.toLowerCase();
	expect(LOOPBACK_HOSTS.has(host)).toBe(true);
}

async function setup(
	run: (
		project: string,
		env: NodeJS.ProcessEnv,
		command: (args: string[]) => Promise<ReturnType<typeof JSON.parse>>,
	) => Promise<void>,
) {
	const project = await mkdtemp(join(tmpdir(), "hobo-real-local-"));
	const hoboHome = join(project, "home");
	await mkdir(join(project, "src"));
	await writeFile(
		join(project, "package.json"),
		JSON.stringify({ type: "module" }),
	);
	await writeFile(
		join(project, "src/bindle.mjs"),
		`import { bindle } from ${JSON.stringify(bindles)};
export default bindle("real-app", b => {
const handler = request => new Response(JSON.stringify({served: true, path: new URL(request.url).pathname}));
return {web: b.web(() => handler)};
});
`,
	);
	initBareMetalYard({ hoboHome, componentHost: "local" });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOBO_HOME: hoboHome,
		HOBO_PORTLESS: "0",
	};
	for (const key of [
		"HOBO_BROKER",
		"HOBO_BROKER_URI",
		"CLOUDFLARE_API_TOKEN",
		"CLOUDFLARE_ACCOUNT_ID",
		"VERCEL_TOKEN",
		"HOBO_PULUMI_LIVE",
	])
		delete env[key];
	const command = async (args: string[]) => {
		const result = await exec(
			process.execPath,
			[
				bin,
				...args,
				...(args[0] === "up" ? ["--home", hoboHome] : []),
				"--json",
			],
			{ cwd: project, env, timeout: 300_000, maxBuffer: 1024 * 1024 },
		);
		return JSON.parse(result.stdout);
	};
	try {
		await run(project, env, command);
	} finally {
		const live = await readLocalDeployment(project).catch(() => true);
		if (live) await command(["down"]).catch(() => undefined);
		await rm(project, { recursive: true, force: true });
	}
}

async function workerExited(pid: number): Promise<void> {
	await vi.waitFor(
		() => {
			const state = (() => {
				try {
					process.kill(pid, 0);
					return "running";
				} catch (error) {
					return error instanceof Error && "code" in error ? error.code : error;
				}
			})();
			if (state !== "ESRCH")
				throw new Error(`worker ${pid} is ${String(state)}`);
		},
		{ timeout: 10_000, interval: 50 },
	);
}

describe.concurrent("product self-hosted deployment process lifecycle", () => {
	it("refuses an application returning 503 and tears down its worker", async () => {
		await setup(async (project, _env, command) => {
			const probedUrlFile = join(project, "probe-url.txt");
			await writeFile(
				join(project, "src/bindle.mjs"),
				`import { bindle } from ${JSON.stringify(bindles)};
import { writeFileSync } from "node:fs";
export default bindle("real-app", b => ({web: b.web(() => request => {
writeFileSync(${JSON.stringify(probedUrlFile)}, "http://127.0.0.1:" + new URL(request.url).port);
return new Response("application unavailable", {status: 503});
})}));`,
			);
			await expect(command(["up"])).rejects.toMatchObject({
				stdout: expect.stringContaining(
					"failed its readiness probe (HTTP 503)",
				),
			});
			const url = await readFile(probedUrlFile, "utf8");
			assertLoopbackOrigin(url.trim());
			await expect(
				fetch(url.trim(), { signal: AbortSignal.timeout(1000) }),
			).rejects.toThrow();
			expect(await readLocalDeployment(project)).toBeUndefined();
			await expect(
				readFile(join(project, ".hobo/local-deployment.token")),
			).rejects.toMatchObject({ code: "ENOENT" });
		});
	}, 300_000);

	it("serves after up exits, reuses an unchanged worker, rejects unauthenticated control, deploys edits in a new worker, and down stops it", async () => {
		await setup(async (project, _env, command) => {
			const first = await command(["up"]);
			expect(first).toMatchObject({
				ok: true,
				status: "deployed",
				data: { persistent: true, reused: false },
			});
			const url = first.data.primaryUrl;
			expect(await (await fetch(url)).json()).toMatchObject({ served: true });
			const again = await command(["up"]);
			expect(again.data).toMatchObject({
				primaryUrl: url,
				deploymentId: first.data.deploymentId,
				pid: first.data.pid,
				reused: true,
			});
			const privateToken = await readFile(
				join(project, ".hobo/local-deployment.token"),
				"utf8",
			);
			if (process.platform !== "win32")
				expect(
					(await stat(join(project, ".hobo/local-deployment.token"))).mode &
						0o777,
				).toBe(0o600);
			if (process.platform === "linux") {
				const workerEnvironment = await readFile(
					`/proc/${first.data.pid}/environ`,
					"utf8",
				);
				expect(privateToken.length).toBeGreaterThan(0);
				expect(workerEnvironment).not.toContain(privateToken);
				expect(workerEnvironment).not.toContain("HOBO_LOCAL_CONTROL_TOKEN");
			}
			const receipt = JSON.parse(
				await readFile(join(project, ".hobo/local-deployment.json"), "utf8"),
			);
			const active = await readLocalDeployment(project);
			if (!active) throw new Error("Expected the running deployment receipt");
			for (const binding of [
				"componentHost",
				"campId",
				"providerId",
				"brokerId",
				"bindleName",
			] as const) {
				await expect(
					startLocalDeployment({
						projectDir: project,
						hoboHome: active.hoboHome,
						componentHost: active.componentHost,
						campId: active.campId,
						providerId: active.providerId,
						brokerId: active.brokerId,
						bindleName: active.bindleName,
						port: active.port,
						ttlSeconds: 0,
						[binding]: `different-${active[binding]}`,
					}),
				).rejects.toThrow(`different placement bindings (${binding})`);
			}
			for (const [method, path] of [
				["GET", ""],
				["POST", "/shutdown"],
			] as const)
				for (const headers of [
					undefined,
					{ authorization: `Bearer ${"0".repeat(privateToken.length)}` },
				]) {
					const denied = await fetch(`${receipt.controlUrl}${path}`, {
						method,
						...(headers && { headers }),
					});
					expect(denied.status).toBe(401);
					expect(await denied.text()).toBe("");
				}
			expect((await fetch(url)).status).toBe(200);

			const source = join(project, "src/bindle.mjs");
			await writeFile(
				source,
				(await readFile(source, "utf8")).replace(
					"served: true",
					'served: "v2"',
				),
			);
			const updated = await command(["up"]);
			expect(updated.data.reused).toBe(false);
			expect(updated.data.deploymentId).not.toBe(first.data.deploymentId);
			expect(await (await fetch(updated.data.primaryUrl)).json()).toMatchObject(
				{
					served: "v2",
				},
			);
			await workerExited(first.data.pid);
			await writeFile(
				join(project, "editor.tmp"),
				"unrelated temporary output",
			);
			const unchanged = await command(["up"]);
			expect(unchanged.data).toMatchObject({
				deploymentId: updated.data.deploymentId,
				pid: updated.data.pid,
				reused: true,
			});
			const history = join(project, ".hobo/local-deployment-events");
			const running = JSON.parse(
				await readFile(join(project, ".hobo/local-deployment.json"), "utf8"),
			);
			const authorization = `Bearer ${await readFile(join(project, ".hobo/local-deployment.token"), "utf8")}`;
			await rename(history, `${history}.kept`);
			await writeFile(history, "");
			const interrupted = await fetch(`${running.controlUrl}/shutdown`, {
				method: "POST",
				headers: { authorization },
			});
			expect(interrupted.status).toBe(500);
			expect(
				(await fetch(running.controlUrl, { headers: { authorization } }))
					.status,
			).toBe(404);
			await rm(history);
			await rename(`${history}.kept`, history);
			const unfinished = await readLocalDeployment(project);
			if (!unfinished) throw new Error("Expected the unfinished stop receipt");
			await recordLocalDeployment(
				unfinished,
				"deployment.LocalStopped",
				"down",
			);
			expect(await command(["down"])).toMatchObject({
				ok: true,
				status: "destroyed",
			});
			await workerExited(updated.data.pid);
			const store = createRuntimeLocalEventStore({
				dataDir: join(project, ".hobo/local-deployment-events"),
			});
			try {
				const events = await collectStream(
					store,
					`local:${createHash("sha256").update(project).digest("hex")}`,
				);
				expect(
					events.map((event) => [
						event.type,
						isJsonObject(event.data) ? event.data.reason : undefined,
					]),
				).toEqual([
					["deployment.LocalStarted", "up"],
					["deployment.LocalStopped", "down"],
					["deployment.LocalStarted", "up"],
					["deployment.LocalStopped", "down"],
				]);
				expect(events[0]?.data).toMatchObject({
					receipt: { leaseId: first.data.deploymentId, primaryUrl: url },
				});
				expect(events[1]?.data).toMatchObject({
					receipt: { leaseId: first.data.deploymentId },
				});
				expect(events[2]?.data).toMatchObject({
					receipt: {
						leaseId: updated.data.deploymentId,
						primaryUrl: updated.data.primaryUrl,
					},
				});
				expect(events[3]?.data).toMatchObject({
					receipt: { leaseId: updated.data.deploymentId },
				});
				expect(JSON.stringify(events)).not.toContain(privateToken);
			} finally {
				store.close();
			}
		});
	}, 300_000);

	it("expires a real self-hosted --anonymous deployment without a hosted service", async () => {
		await setup(async (project, env, command) => {
			env.HOBO_LOCAL_DEPLOYMENT_TTL_SECONDS = "3";
			let up: Awaited<ReturnType<typeof command>>;
			try {
				up = await command(["up", "--anonymous"]);
			} catch (error) {
				throw new Error(
					localUpDiagnostic(
						error instanceof Error || isJsonObject(error) ? error : null,
					),
				);
			}
			expect(up).toMatchObject({
				ok: true,
				data: {
					persistent: true,
					expiresAt: expect.any(String),
					probe: { status: 200 },
				},
			});
			const deadline = Date.now() + 15_000;
			let running = true;
			while (running && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 200));
				try {
					await fetch(up.data.primaryUrl, {
						signal: AbortSignal.timeout(5_000),
					});
				} catch {
					running = false;
				}
			}
			expect(running).toBe(false);
			expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(up.data.expiresAt));
			while (Date.now() < deadline) {
				try {
					await readFile(join(project, ".hobo/local-deployment.json"));
				} catch {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			await expect(
				readFile(join(project, ".hobo/local-deployment.json")),
			).rejects.toMatchObject({ code: "ENOENT" });
		});
	}, 300_000);
});
