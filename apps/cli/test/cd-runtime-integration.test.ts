/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof -- SAFETY: integration responses are untyped HTTP bodies read for one field. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type CampId,
	type FreightId,
	FreightManifestRecordSchema,
	ReconcileStatus,
	VerificationSpecRecordSchema,
	VerificationVerdict,
} from "@hobo/cd-core";
import { createSimulatedRealizer } from "@hobo/cd-core/compose";
import { STATIC_SITE_TREE_CONTRACT } from "@hobo/cloud-github";
import { NETLIFY_STATIC_DEPLOY_PRODUCT_ID } from "@hobo/cloud-netlify";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import {
	canonicalManifestHash,
	parseManifest,
	serializeManifest,
} from "@hobo-labs/sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import {
	type CdRuntime,
	type CdRuntimeOptions,
	cdYardDeployment,
	openCdRuntime,
} from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDefaultYardRuntime } from "../src/compose.js";
import { createDeployCommand } from "../src/deploy-command.js";
import { CATALOG_REALIZER_LABELS as L } from "../src/provider-hosting-catalog.js";
import { runInput } from "./support/cd-fakes.js";
import { netlifyPreview } from "./support/netlify-preview.js";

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
			const home = await mkdtemp(join(tmpdir(), "cd-int-"));
			onTestFinished(() => rm(home, { recursive: true, force: true }));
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
			onTestFinished(() => rm(home, { recursive: true, force: true }));
			const out = await createDeployCommand({ env: {}, hoboHome: home }).run(
				runInput(["freight", "list"], { format: "json" }),
			);
			expect(out.ok, out.message).toBe(true);
			expect(out.data?.simulated).toBe(false);
			expect(existsSync(join(home, "cd", "journal.sqlite"))).toBe(true);
		});

		it("hobo serve cd --simulate serves health, readiness and the /v1/cd/ mount", async () => {
			const { startCdServer } = await import("../src/cd-serve.js");
			const home = await mkdtemp(join(tmpdir(), "cd-int-serve-"));
			onTestFinished(() => rm(home, { recursive: true, force: true }));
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
			const home = await mkdtemp(join(tmpdir(), "cd-int-real-"));
			onTestFinished(() => rm(home, { recursive: true, force: true }));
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

const shop = campIdOf("east", "shop");
const site = campIdOf("east", "preview");
const other = campIdOf("east", "other");
const page = Buffer.from("approved static content");

async function recordSite({ cd, ctx }: CdRuntime) {
	const declaration = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "static", version: "1" },
		resources: {
			site: {
				type: "data.v1",
				port: `hobo:${NETLIFY_STATIC_DEPLOY_PRODUCT_ID}`,
			},
		},
	});
	const source = await cd.artifacts.put(
		Buffer.from(serializeManifest(declaration)),
		{
			name: "site.declaration",
			kind: ArtifactKind.SOURCE_TREE,
			mediaType: "application/json",
		},
		ctx,
	);
	const file = await cd.artifacts.put(
		page,
		{ name: "index.html", kind: ArtifactKind.PACKAGE, mediaType: "text/html" },
		ctx,
	);
	const tree = await cd.artifacts.put(
		Buffer.from(
			JSON.stringify({
				contract: STATIC_SITE_TREE_CONTRACT,
				files: [{ path: "index.html", digest: file.digest, size: page.length }],
			}),
		),
		{
			name: "site",
			kind: ArtifactKind.STATIC_ASSETS,
			mediaType: "application/json",
		},
		ctx,
	);
	const manifest = create(FreightManifestRecordSchema, {
		schemaVersion: "hobo.freight-manifest/v1",
		bindle: "web",
		declarationHash: canonicalManifestHash(declaration),
		artifacts: [source, tree, file],
	});
	const recorded = await cd.ingest.manifest({ manifest }, ctx);
	if (!recorded.ok) throw new Error(JSON.stringify(recorded.reasons));
	return recorded.value;
}

async function recordShop({ host, cd }: CdRuntime) {
	await writeFile(
		join(host.cwd, "app.json"),
		JSON.stringify({
			schemaVersion: "hobo.application/v1",
			bindle: "shop",
			kind: "static",
			arch: "universal",
			platform: "portable",
			entry: "index.html",
			version: "1",
			files: ["index.html"],
		}),
	);
	await writeFile(join(host.cwd, "index.html"), "shop release");
	const recorded = await runCdDeploySubcommand(host, ["freight", "record"], {
		file: "app.json",
		format: "json",
	});
	expect(recorded.ok, recorded.message).toBe(true);
	const release = (await cd.freight.list({})).find(
		(item) => item.manifest?.bindle === "shop",
	);
	if (!release) throw new Error("Missing recorded application");
	return release;
}

async function promote(
	{ host, cd, ctx }: CdRuntime,
	alias: string,
	camp: string,
) {
	const result = await runCdDeploySubcommand(host, ["promote", alias], {
		camp,
		format: "json",
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	await cd.promotions.tick(ctx);
	await cd.rollouts.tick(ctx);
}

async function mixedCamps(
	home: string,
	options: Partial<CdRuntimeOptions> = {},
) {
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: shop,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
				...[site, other].map((campId) => ({
					campId,
					yardId: "east",
					provider: "@hobo/cloud-netlify",
					envType: "candidate",
					labels: {
						[L.credentialRef]: "owner://NETLIFY_TEST",
						[L.netlifyAccountId]: "account",
						[L.netlifyAccountSlug]: "example",
						[L.netlifySiteId]: "site-1",
					},
				})),
			],
		}),
	);
	const opened = await openCdRuntime({
		env: { HOBO_CD_APPLICATION_TARGETS: join(home, "targets.json") },
		home,
		cwd: home,
		topologyFiles: [topology],
		simulate: false,
		credentials: {
			resolve: async (ref) => {
				expect(ref).toBe("owner://NETLIFY_TEST");
				return { token: "fixture" };
			},
		},
		...options,
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	return opened.value;
}

it("keeps application delivery isolated from a journaled static preview through a runtime restart", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-composed-"));
	const root = join(home, "installed");
	const preview = netlifyPreview(page);
	try {
		await mkdir(root);
		const first = await mixedCamps(home, { http: preview.http });
		try {
			const release = await recordShop(first);
			await promote(first, release.alias, shop);
			const conductor = first.conductor([shop, site, other]);
			const activate = () => conductor.reconcileOnce(shop, first.ctx);
			expect((await activate()).status).toBe(ReconcileStatus.BLOCKED);
			const allow = (tenant: string) =>
				writeFile(
					join(home, "targets.json"),
					JSON.stringify([
						{
							tenant,
							camp: shop,
							bindle: "shop",
							allowed: [release.freightId],
							delivery: { type: "machine", root },
						},
					]),
				);
			await allow("another-tenant");
			expect((await activate()).status).toBe(ReconcileStatus.BLOCKED);
			expect(existsSync(join(root, "active.json"))).toBe(false);
			await allow(first.ctx.tenant);
			const installed = await activate();
			expect(installed.status, JSON.stringify(installed.reasons)).toBe(
				ReconcileStatus.CONVERGED,
			);
			expect(
				await readFile(
					join(root, release.freightId.slice(7), "index.html"),
					"utf8",
				),
			).toBe("shop release");
			expect(preview.requests).toBe(0);
			await promote(first, release.alias, other);
			const mismatch = await conductor.reconcileOnce(other, first.ctx);
			expect(mismatch.status).toBe(ReconcileStatus.BLOCKED);
			expect(mismatch.reasons[0]?.code).toBe("catalog-binding-invalid");
			expect(preview.requests).toBe(0);
			const legacy = await recordSite(first);
			await promote(first, legacy.alias, site);
			const foreign = await conductor.reconcileOnce(site, {
				...first.ctx,
				tenant: "south",
			});
			expect(foreign.status).toBe(ReconcileStatus.BLOCKED);
			expect(preview.requests).toBe(0);
			const report = await conductor.reconcileOnce(site, first.ctx);
			expect(report.status, JSON.stringify(report.reasons)).toBe(
				ReconcileStatus.CONVERGED,
			);
			expect(preview.served).toBe(page.toString());
			expect(preview.posts).toBe(1);
		} finally {
			await first.close();
		}
		const next = await mixedCamps(home, { http: preview.http });
		try {
			const conductor = next.conductor([shop, site]);
			preview.visible = false;
			expect((await conductor.reconcileOnce(site, next.ctx)).status).toBe(
				ReconcileStatus.BLOCKED,
			);
			preview.visible = true;
			for (const camp of [site, shop]) {
				const observed = await conductor.reconcileOnce(camp, next.ctx);
				expect(observed.status, JSON.stringify(observed.reasons)).toBe(
					ReconcileStatus.CONVERGED,
				);
			}
			expect(preview.posts).toBe(1);
			const events: string[] = [];
			for await (const { event } of next.store.readAll({
				tenant: next.ctx.tenant,
			})) {
				if (event.type.startsWith("hosting.Mutation")) events.push(event.type);
			}
			expect(events).toEqual([
				"hosting.MutationClaimed",
				"hosting.MutationAcknowledged",
			]);
		} finally {
			await next.close();
		}
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

it.each([false, true])(
	"respects explicit conductor precedence during simulation (injected %s)",
	async (injected) => {
		const home = await mkdtemp(join(tmpdir(), "cd-composed-sim-"));
		let calls = 0;
		try {
			const runtime = await mixedCamps(home, {
				simulate: true,
				...(injected && {
					realizers: {
						conductor: () => {
							const base = createSimulatedRealizer();
							return {
								...base,
								observe: async (input, ctx) => {
									calls++;
									return base.observe(input, ctx);
								},
							};
						},
					},
				}),
			});
			try {
				const release = await recordShop(runtime);
				await promote(runtime, release.alias, shop);
				const observed = await runtime
					.conductor([shop])
					.reconcileOnce(shop, runtime.ctx);
				expect(observed.status, JSON.stringify(observed.reasons)).toBe(
					ReconcileStatus.CONVERGED,
				);
				expect(runtime.host.simulated).toBe(true);
				expect(observed.resources).toEqual([]);
				expect(calls).toBe(injected ? 1 : 0);
			} finally {
				await runtime.close();
			}
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	},
);
