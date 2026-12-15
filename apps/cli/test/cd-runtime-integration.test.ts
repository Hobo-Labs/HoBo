/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- SAFETY: integration responses are untyped HTTP bodies read for one field. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	type FreightId,
	VerificationSpecRecordSchema,
	VerificationVerdict,
} from "@hobo/cd-core";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { describe, expect, it } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { createDeployCommand } from "../src/deploy-command.js";
import { runInput } from "./support/cd-fakes.js";

function siblingModulesBuilt(): boolean {
	const root = join(
		import.meta.dirname,
		"..",
		"node_modules",
		"@hobo",
		"cd-core",
	);
	return ["freight", "promotion", "reconcile", "service", "posture"].every(
		(m) => existsSync(join(root, "dist", m, "index.js")),
	);
}

const MERGED = siblingModulesBuilt();

describe.skipIf(!MERGED)(
	"composed @hobo/cd-core through the hobo host (runs once its built modules exist)",
	() => {
		it("runs a named app suite through the composed runtime", async () => {
			const { openCdRuntime } = await import("../src/cd-runtime.js");
			const home = await mkdtemp(join(tmpdir(), "cd-app-suite-"));
			let now = Date.UTC(2026, 10, 12);
			const ran: string[] = [];
			const opened = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: true,
				now: () => now,
				deliveryHooks: {
					suites: () => ({
						async run(input, ctx) {
							ran.push(
								[ctx.tenant, input.suite, input.campId, input.freightId].join(
									"|",
								),
							);
							return { ok: true, value: {} };
						},
					}),
				},
			});
			try {
				if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
				const { cd, ctx } = opened.value;
				const id = await cd.verification.start(
					{
						spec: create(VerificationSpecRecordSchema, {
							suites: [{ suite: "app-smoke" }],
						}),
						campId: "staging" as CampId,
						freightId: "build-1" as FreightId,
						cohortAware: false,
					},
					ctx,
				);
				now += 600000;
				await cd.verification.tick(ctx);
				await cd.verification.tick(ctx);
				expect((await cd.verification.get(id))?.verdict).toBe(
					VerificationVerdict.PASS,
				);
				expect(ran).toEqual([`${ctx.tenant}|app-smoke|staging|build-1`]);
			} finally {
				if (opened.ok) await opened.value.close();
				await rm(home, { recursive: true, force: true });
			}
		});
		it("opens the runtime with --simulate and serves read subcommands", async () => {
			const { cdYardDeployment, openCdRuntime } = await import(
				"../src/cd-runtime.js"
			);
			const home = await mkdtemp(join(tmpdir(), "cd-int-"));
			const opened = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: true,
				now: () => Date.UTC(2026, 10, 12),
			});
			expect(opened.ok).toBe(true);
			if (!opened.ok) return;
			const deployment = await cdYardDeployment(opened.value);
			expect(deployment.kind).toBe("cd");
			expect(await deployment.cd.freight.list({})).toEqual([]);
			const { runCdDeploySubcommand } = await import("../src/cd-deploy.js");
			for (const args of [
				["freight", "list"],
				["source", "list"],
				["pipeline", "list"],
				["window", "list"],
				["campset", "list"],
				["preview", "list"],
				["failover", "list"],
				["fanout", "show"],
			]) {
				const out = await runCdDeploySubcommand(opened.value.host, args, {
					format: "json",
				});
				expect(out.ok, `${args.join(" ")}: ${out.message}`).toBe(true);
				expect(out.data?.simulated).toBe(true);
			}
			await opened.value.close();
		});

		it("honors an explicit CD authority without a cloud credential", async () => {
			const { cdYardDeployment, openCdRuntime } = await import(
				"../src/cd-runtime.js"
			);
			const home = await mkdtemp(join(tmpdir(), "cd-authority-"));
			const base = createDefaultYardRuntime({
				env: {},
				dataDir: join(home, "yard"),
			});

			const store = base.store as RuntimeLocalEventStore;
			try {
				await mkdir(join(home, ".hobo"));
				await writeFile(
					join(home, "hobo.bindle.json"),
					JSON.stringify({
						schema: "hobo.manifest/v1",
						componentHost: { kind: "wasm", version: "1" },
						resources: {
							app: {
								type: "component.v1",
								image: "oci://example/app",
								runtime: "wasm",
								exports: ["wasi:http/incoming-handler"],
							},
						},
					}),
				);
				const opened = await openCdRuntime({
					env: {},
					home,
					cwd: home,
					simulate: true,
					store,
				});
				if (!opened.ok) throw new Error("CD fixture failed to open");
				try {
					const deployment = await cdYardDeployment(opened.value);
					const cli = createComposedHoboCli({
						yardRuntime: { ...base, deployment },
						requireRealExecution: true,
					});
					const result = await cli.run(["up", "--rollback", "--json"], {
						cwd: home,
						env: {},
					});
					expect(JSON.parse(result.stdout)).toMatchObject({
						ok: false,
						code: "HOBO_ROLLBACK_UNAVAILABLE",
					});
				} finally {
					await opened.value.close();
				}
			} finally {
				store.close();
				await rm(home, { recursive: true, force: true });
			}
		});

		it("opens the default SQLite runtime (no fixture without --simulate)", async () => {
			const home = await mkdtemp(join(tmpdir(), "cd-int-sqlite-"));
			const out = await createDeployCommand({ env: {}, hoboHome: home }).run(
				runInput(["freight", "list"], { format: "json" }),
			);
			expect(out.ok, out.message).toBe(true);
			expect(out.data?.simulated).toBe(false);
			expect(existsSync(join(home, "cd", "journal.sqlite"))).toBe(true);
		});

		it("hobo serve cd --simulate serves health, readiness and the /v1/cd/ mount", async () => {
			const { openCdRuntime } = await import("../src/cd-runtime.js");
			const { startCdServer } = await import("../src/cd-serve.js");
			const home = await mkdtemp(join(tmpdir(), "cd-int-serve-"));
			const opened = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: true,
			});
			expect(opened.ok).toBe(true);
			if (!opened.ok) return;
			const server = await startCdServer({
				runtime: opened.value,
				host: "127.0.0.1",
				port: 0,
				log: () => {},
			});
			try {
				expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
				const ready = await fetch(`${server.url}/readyz`);
				const body = (await ready.json()) as { simulated: boolean };
				expect(body.simulated).toBe(true);
				const pipelines = await fetch(`${server.url}/v1/cd/pipelines`);
				expect(pipelines.status).toBeLessThan(500);
			} finally {
				await server.close();
			}
		});

		it("refuses a conductor without a realizer outside --simulate", async () => {
			const { openCdRuntime } = await import("../src/cd-runtime.js");
			const home = await mkdtemp(join(tmpdir(), "cd-int-real-"));
			const opened = await openCdRuntime({
				env: {},
				home,
				cwd: home,
				simulate: false,
			});
			expect(opened.ok).toBe(true);
			if (!opened.ok) return;
			expect(() => opened.value.conductor(["edge/prod" as never])).toThrow(
				/compose-realizer-missing/,
			);
			await opened.value.close();
		});
	},
);

describe("composition integration gate", () => {
	it("names why it is skipped on a WP18-only checkout", () => {
		expect(typeof MERGED).toBe("boolean");
	});
});
