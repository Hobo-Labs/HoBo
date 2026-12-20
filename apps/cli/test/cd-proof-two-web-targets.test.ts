import { createHash } from "node:crypto";

import {
	chmod,
	link,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { createArtifactStore, sha256Digest } from "@hobo/cd-core/artifacts";
import { parseRelease } from "@hobo/cd-core/freight";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { describe, expect, it } from "vitest";
import {
	APPLICATION_PORT,
	readApplication,
	validateApplication,
} from "../src/cd-application.js";
import { installMachine } from "../src/cd-machine.js";
import { readState } from "../src/cd-machine-files.js";
import {
	machineOriginPort,
	startMachineOrigin,
} from "../src/cd-machine-origin.js";
import {
	dispatchHostedCommand,
	type HostedBinding,
	type HostedStep,
} from "../src/cd-release-host-adapters.js";
import { hostedConfigurationDigest } from "../src/cd-release-hosts.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { createDurableHostingMutationScope } from "../src/hosting-mutation-scope.js";
import { previewFixture } from "./support/preview-release-fixture.js";
import { registeredMachine } from "./support/registered-machine.js";
import { cases, routes, selection } from "./support/release-host-fixtures.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const now = () => Date.parse("2026-11-12T00:00:00Z");
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "release-controller" },
	now,
};
const alias = "https://checkout.netlify.app";
function loopback(origin: string, path: string, init: RequestInit) {
	const { port } = new URL(origin);
	if (!port || origin !== `http://127.0.0.1:${port}` || !path.startsWith("/"))
		throw new Error("Expected a loopback machine origin.");
	const options = { ...init, redirect: "manual" as const };
	return fetch(`http://127.0.0.1:${port}${path}`, options);
}
function webStep(
	binding: HostedBinding,
	operation: HostedStep["operation"],
	before: string,
): HostedStep {
	return {
		target: binding.target,
		targetId: hash(binding.target.resourceId),
		stepId: "website",
		operation,
		memberKey: binding.memberKey,
		exposure: { unit: "requests", percent: 100 },
		assurance:
			binding.provider === "vercel" ? "provider-revision" : "identical-bytes",
		approvalScope: "release.production",
		recovery: "restore",
		mediaType: "application/json",
		runtime: "portable",
		predecessorId: before,
		stateVersion: before,
		dependencyIds: [],
		costMinor: 20,
		configDigest: hostedConfigurationDigest(binding),
		secretVersionDigests: [hash("owner")],
		evidenceDigests: [hash("proof")],
		policyVersion: hash("policy"),
		compatibilityDigest: hash("compatibility"),
		capabilityRevision: "1",
	};
}
function netlify() {
	const inventory = new Map<string, ReadonlyMap<string, Uint8Array>>();
	const published = new Set(["stable"]);
	const writes: string[] = [];
	const state = {
		active: "stable",
		lost: false,
		offline: false,
		foreign: false,
		failed: false,
	};
	const describe = (id: string) => ({
		id,
		site_id: "store",
		state: "ready",
		locked: false,
		draft: !published.has(id),
		deploy_ssl_url: `https://${id}--checkout.netlify.app`,
		required: [],
	});
	const fetchImpl: typeof fetch = async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		if (state.offline) throw new Error("transport lost");
		const path = url.pathname;
		if (url.hostname !== "api.netlify.com") {
			if (req.headers.has("authorization") || req.method !== "GET")
				throw new Error("forbidden request");
			if (path === "/healthz")
				return new Response(null, { status: state.failed ? 503 : 200 });
			const id =
				url.origin === alias ? state.active : url.hostname.split("--")[0];
			const file = id && inventory.get(id)?.get(path.slice(1));
			return file
				? new Response(Uint8Array.from(file))
				: new Response(null, { status: 404 });
		}
		if (req.headers.get("authorization") !== "Bearer scoped-token")
			throw new Error("scope");
		if (path.endsWith("/sites/store"))
			return Response.json({
				id: "store",
				account_id: state.foreign ? "foreign" : "north",
				name: "checkout",
				ssl_url: alias,
				published_deploy: describe(state.active),
				build_settings: {},
			});
		const id = path.split("/deploys/")[1]?.split("/")[0];
		const files = id && inventory.get(id);
		if (!id || !files) throw new Error("unapproved deployment");
		if (req.method === "POST" && path.endsWith("/restore")) {
			writes.push(id);
			state.active = id;
			published.add(id);
			if (state.lost) {
				state.lost = false;
				state.offline = true;
				throw new Error("lost acceptance");
			}
			return Response.json(describe(id));
		}
		if (req.method !== "GET") throw new Error("unexpected mutation");
		if (path.endsWith("/files"))
			return Response.json(
				[...files].map(([name, bytes]) => ({
					path: `/${name}`,
					size: bytes.byteLength,
					sha: createHash("sha1").update(bytes).digest("hex"),
					deploy_id: id,
				})),
			);
		return Response.json(describe(id));
	};
	return { fetchImpl, state, writes, inventory };
}

describe("two web destinations on a loopback machine and fixture provider transports", () => {
	it("requires an explicit canonical nonzero origin port", () => {
		const port = (value?: string) =>
			machineOriginPort({ HOBO_CD_MACHINE_ORIGIN_PORT: value });
		expect(port()).toBeUndefined();
		expect(port("")).toBeUndefined();
		expect(port("8050")).toBe(8050);
		for (const invalid of [
			"-1",
			"0",
			"65536",
			" 123",
			"123.0",
			"01",
			"0.0.0.0:8080",
		])
			expect(() => port(invalid)).toThrow();
	});
	it("serves only the enrolled active static generation through interrupts, restart and withdrawal", async ({
		onTestFinished,
	}) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "cd-origin-")));
		onTestFinished(() => rm(root, { force: true, recursive: true }));
		const registry = registeredMachine(root, ctx.tenant, now);
		const owner = JSON.stringify([ctx.tenant, registry.campId, "shop"]);
		const make = async (version: string) => {
			const entry = Buffer.from(`web-${version}`);
			const files = new Map([
				["index.html", entry],
				["assets/a + b.png", Buffer.from([255, 28, 0])],
				["assets/data.bin", Buffer.from([1, 2, 3])],
				["assets/app.wasm", Buffer.from([0, 97, 115, 109])],
				["assets/list.json", Buffer.from("[]")],
			]);
			const spec = validateApplication({
				schemaVersion: APPLICATION_PORT,
				kind: "static",
				bindle: "shop",
				entry: "index.html",
				arch: "universal",
				platform: "portable",
				version,
				files: [...files.keys()],
			});
			const app = { entry, files, spec };
			const freight = hash(version);
			const grant = await registry.grant(
				app,
				freight,
				hash(`release${version}`),
				"web",
			);
			return { app, freight, grant };
		};
		const first = await make("1");
		const next = await make("2");
		const save = (...rows: (typeof first.grant)[]) =>
			writeFile(registry.file, JSON.stringify(rows), { mode: 0o600 });
		await save(first.grant, next.grant);
		const member = await registry.open();
		let stop = new AbortController();
		let server = await startMachineOrigin(member, 0, stop.signal, now);
		onTestFinished(() => server.close());
		const get = (url: string, method = "GET") =>
			loopback(server.origin, url, { method });
		const status = async (url: string) => (await get(url)).status;
		const active = async (
			version: typeof first,
			fence: bigint,
			interrupt?: string,
		) =>
			installMachine(
				{ type: "machine", root },
				{
					owner,
					fence,
					app: version.app,
					freight: version.freight,
					signal: stop.signal,
					write: true,
				},
				undefined,
				{
					async current() {
						return true;
					},
					async restore() {
						return true;
					},
					async checkpoint(phase) {
						if (phase === interrupt) throw new Error("interrupted");
					},
				},
			);
		expect(await status("/healthz")).toBe(503);
		expect(await active(first, 1n)).toBe(true);
		const head = await get("/", "HEAD");
		expect(head.headers.get("content-type")).toContain("text/html");
		expect(head.headers.get("content-length")).toBe("5");
		expect(await head.text()).toBe("");
		for (const [name, media] of [
			["data.bin", "application/octet-stream"],
			["app.wasm", "application/wasm"],
			["list.json", "application/json"],
		]) {
			const result = await get(`/assets/${name}`);
			expect(result.headers.get("content-type")).toBe(media);
			expect(result.headers.get("content-encoding")).toBeNull();
			expect(result.headers.get("x-content-type-options")).toBe("nosniff");
		}
		const asset = await get("/assets/a%20%2B%20b.png?v=1");
		expect(asset.headers.get("content-type")).toBe("image/png");
		expect(asset.headers.get("x-hobo-freight")).toBe(first.freight);
		expect(Buffer.from(await asset.arrayBuffer())).toEqual(
			Buffer.from([255, 28, 0]),
		);
		expect((await get("/", "POST")).status).toBe(405);
		expect(
			(
				await loopback(server.origin, "/", {
					headers: { origin: "https://other.example" },
				})
			).status,
		).toBe(403);
		for (const path of [
			"/active.json",
			"/grants.json",
			"/lease.sqlite",
			"/%",
			"/assets%2Fa%20+%20b.png",
			"//index.html",
			"/%2E%2E%2findex.html",
		])
			expect(await status(path)).toBe(404);
		await expect(active(next, 2n, "before-switch")).rejects.toThrow(
			"interrupted",
		);
		expect(await (await get("/")).text()).toBe("web-1");
		await expect(active(next, 3n, "after-switch")).rejects.toThrow(
			"interrupted",
		);
		expect(await (await get("/")).text()).toBe("web-2");
		expect(await status(`/${first.freight.slice(7)}/index.html`)).toBe(404);
		const original = server.origin;
		stop.abort();
		await expect(get("/")).rejects.toThrow();
		await server.close();
		stop = new AbortController();
		server = await startMachineOrigin(
			member,
			Number(new URL(original).port),
			stop.signal,
			now,
		);
		expect((await get("/healthz")).headers.get("x-hobo-freight")).toBe(
			next.freight,
		);
		await save(first.grant);
		expect(await status("/")).toBe(503);
		expect(await status("/healthz")).toBe(503);
		await save({
			...next.grant,
			enrollment: {
				...next.grant.enrollment,
				yardBinding: {
					...next.grant.enrollment.yardBinding,
					artifactDigest: hash("wrong"),
				},
			},
		});
		expect(await status("/")).toBe(503);
		await save(first.grant);
		expect(await active(first, 4n)).toBe(true);
		expect(await (await get("/")).text()).toBe("web-1");
		const path = join(root, "active.json");
		const saved = await readFile(path);
		const state = await readState(path, owner);
		const entry = state.active?.entry;
		if (!entry) throw new Error("expected static entry");
		for (const patch of [
			{ owner: "foreign" },
			{ recovery: null },
			{
				active: {
					...state.active,
					files: state.active?.files?.map((f) => ({ ...f, executable: true })),
				},
			},
			{ active: { ...state.active, entry: join(root, "active.json") } },
		]) {
			await writeFile(path, JSON.stringify({ ...state, ...patch }));
			expect(await status("/")).toBe(503);
		}
		await writeFile(path, saved);
		if (process.platform !== "win32") {
			await chmod(path, 0o666);
			expect(await status("/")).toBe(503);
			await chmod(path, 0o600);
		}
		expect(await status("/")).toBe(200);
		await chmod(entry, 0o600);
		await writeFile(entry, "bad-1");
		await chmod(entry, 0o400);
		expect(await status("/index.html")).toBe(503);
		expect(await status("/healthz")).toBe(503);
		await rm(entry);
		const other = join(root, "other.html");
		await writeFile(other, first.app.entry, { mode: 0o400 });
		await link(other, entry);
		expect(await status("/")).toBe(503);
		await rm(entry);
		await symlink(other, entry);
		expect(await status("/")).toBe(503);
	});
	it("rechecks retained binary content, reconciles lost acceptance, and restores only the affected target in three cycles", async ({
		onTestFinished,
	}) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "two-web-")));
		const open = () =>
			createRuntimeLocalEventStore({
				dataDir: root,
				clock: createManualClock(new Date(now()).toISOString()),
			});
		let store = open();
		const registry = registeredMachine(root, ctx.tenant, now);
		const owner = JSON.stringify([ctx.tenant, registry.campId, "shop"]);
		const machine = () => readState(join(root, "active.json"), owner);
		const stop = new AbortController();
		onTestFinished(async () => {
			stop.abort();
			await store.close();
			await rm(root, { recursive: true, force: true });
		});
		const remote = netlify();
		const prep = async (id: string, version: number) => {
			const files = new Map([
				["index.html", Buffer.from(`hello ${id}`)],
				["assets/p.png", Buffer.from([0, 255, version, 0, 120])],
			]);
			const parsed = parseRelease(
				JSON.stringify({
					v: 1,
					app: "shop",
					version: `2.${version}.0`,
					members: [
						{
							key: "frontend",
							type: "static",
							os: "portable",
							arch: "universal",
							entry: "index.html",
							content: fileIndexDigest(files),
						},
					],
				}),
			);
			if (!parsed.ok) throw new Error("invalid publish");
			const member = parsed.value.members[0];
			if (!member) throw new Error("missing application");
			const artifacts = createArtifactStore(
				{ backend: "memory" },
				{ store, tenant: ctx.tenant, now },
			);
			const result = await normalizeApplicationRelease(
				{
					release: parsed.value,
					memberKey: member.key,
					payload: { kind: "directory", files },
				},
				{ artifacts, tenant: ctx.tenant },
				ctx,
			);
			if (!result.ok) throw new Error("unverified output");
			const bundle = await readApplication(result.value.manifest, artifacts);
			remote.inventory.set(id, bundle.files);
			return {
				id,
				member,
				bundle,
				freight: result.value.freightId,
				releaseId: result.value.releaseId,
			};
		};
		type Web = Awaited<ReturnType<typeof prep>>;
		let fence = 0n;
		const activate = async (web: Web) =>
			installMachine(
				{ root, type: "machine" },
				{
					owner,
					app: web.bundle,
					freight: web.freight,
					fence: ++fence,
					write: true,
					signal: new AbortController().signal,
				},
			);
		const stable = await prep("stable", 3);
		const approve = async (web: Web) =>
			registry.grant(web.bundle, web.freight, web.releaseId, web.member.key);
		const initial = await approve(stable);
		const save = (...rows: (typeof initial)[]) =>
			writeFile(registry.file, JSON.stringify(rows), { mode: 0o600 });
		await save(initial);
		const server = await startMachineOrigin(
			await registry.open(),
			0,
			stop.signal,
			now,
		);
		onTestFinished(server.close);
		const { origin } = server;
		expect(await activate(stable)).toBe(true);
		const vercel = routes(cases[1]);
		function ports() {
			const scope = {
				store,
				tenantId: ctx.tenant,
				actor: ctx.principal,
				fenceToken: fence,
				nowMs: now,
			};
			return {
				http: vercel.http,
				fetchImpl: remote.fetchImpl,
				credentials: {
					async resolve(ref: string, scope: string) {
						if (ref !== "owner://RELEASE" || scope !== "cd-realize:west")
							throw new Error("foreign owner");
						return { token: "scoped-token" };
					},
				},
				mutationJournal: createDurableHostingMutationJournal(scope),
				mutationScope: createDurableHostingMutationScope(scope),
				authorized: async () => true,
			};
		}
		const publish = (web: Web, prior: string, observe = false) => {
			const config = selection("netlify");
			if (config.provider !== "netlify")
				throw new Error("missing test binding");
			const binding = { ...config, deployId: web.id };
			const step = webStep(
				binding,
				web === stable ? "restore" : "publish",
				prior,
			);
			return dispatchHostedCommand(
				{
					binding,
					step,
					member: web.member,
					application: web.bundle,
					operationId: hash(web.releaseId + prior),
					observe,
				},
				ports(),
				ctx,
			);
		};
		const get = async (path: string, hosted: boolean) => {
			const request = { headers: { "accept-encoding": "identity" } };
			return hosted
				? remote.fetchImpl(`${alias}/${path}`, request)
				: loopback(origin, `/${path}`, request);
		};
		for (const cycle of [1, 2, 3]) {
			const candidate = await prep(`next${cycle}`, cycle + 3);
			remote.state.foreign = true;
			await expect(publish(candidate, "stable")).rejects.toThrow();
			remote.state.foreign = false;
			await expect(publish(candidate, "moved")).rejects.toThrow();
			expect(remote.writes).toHaveLength((cycle - 1) * 2);
			await save(initial, await approve(candidate));
			expect(await activate(candidate)).toBe(true);
			if (cycle === 2) {
				remote.state.lost = true;
				await expect(publish(candidate, "stable")).rejects.toThrow();
				await store.close();
				store = open();
				remote.state.offline = false;
			}
			expect(
				(await publish(candidate, "stable", cycle === 2)).observedVersion,
			).toBe(candidate.id);
			expect(remote.state.active).toBe(candidate.id);
			for (const hosted of [false, true]) {
				for (const [path, bytes] of candidate.bundle.files) {
					const response = await get(path, hosted);
					expect(response.status).toBe(200);
					expect(
						sha256Digest(new Uint8Array(await response.arrayBuffer())),
					).toBe(sha256Digest(bytes));
				}
			}
			remote.state.failed = true;
			const local = await get("healthz", false);
			const hosted = await get("healthz", true);
			expect([local.status, hosted.status]).toEqual([200, 503]);
			expect(local.headers.get("x-hobo-freight")).toBe(candidate.freight);
			expect((await publish(stable, candidate.id)).observedVersion).toBe(
				"stable",
			);
			remote.state.failed = false;
			expect((await get("healthz", true)).status).toBe(200);
			expect((await machine()).active?.freight).toBe(candidate.freight);
			expect(await activate(stable)).toBe(true);
			expect((await get("healthz", false)).headers.get("x-hobo-freight")).toBe(
				stable.freight,
			);
			expect(remote.writes).toHaveLength(cycle * 2);
		}
		const binding = selection("vercel");
		const step = webStep(binding, "promote", "dpl_old");
		function revision(id: string) {
			const parsed = parseRelease(
				JSON.stringify({
					v: 1,
					app: "shop",
					version: "2.4.0",
					members: [
						{
							key: step.memberKey,
							type: "staged",
							os: "portable",
							arch: "universal",
							entry: "",
							revision: {
								provider: "vercel",
								account: step.target.account,
								project: step.target.project,
								id,
							},
						},
					],
				}),
			);
			const member = parsed.ok && parsed.value.members[0];
			if (!member) throw new Error("missing immutable revision");
			return member;
		}
		const promote = {
			step,
			binding,
			member: revision("dpl_next"),
			operationId: hash("assign"),
		};
		const rollback = {
			binding,
			step: webStep(binding, "restore", "dpl_next"),
			member: revision("dpl_old"),
			operationId: hash("restore"),
			observe: false,
		};
		const restore = () => dispatchHostedCommand(rollback, ports(), ctx);
		const observe = () =>
			dispatchHostedCommand({ ...promote, observe: true }, ports(), ctx);
		vercel.state.disconnect = true;
		await expect(
			dispatchHostedCommand({ ...promote, observe: false }, ports(), ctx),
		).rejects.toThrow();
		await store.close();
		store = open();
		await expect(observe()).rejects.toThrow();
		vercel.state.disconnect = false;
		vercel.state.offline = false;
		await expect(restore()).rejects.toThrow("in-flight or uncertain");
		await expect(observe()).resolves.toMatchObject({
			observedVersion: "dpl_next",
		});
		await store.close();
		store = open();
		await expect(observe()).resolves.toMatchObject({
			observedVersion: "dpl_next",
		});
		expect(vercel.writes).toEqual(["POST"]);
		await expect(restore()).resolves.toMatchObject({
			observedVersion: "dpl_old",
		});
		expect(vercel.writes).toEqual(["POST", "POST"]);
	}, 30000);
	it("expires isolated content in two passes despite a lost response", async ({
		onTestFinished,
	}) => {
		const preview = await previewFixture();
		onTestFinished(preview.close);
		const initial = await preview.event("opened")();
		expect(initial.data.health).toBe("healthy");
		preview.state.now += 60001;
		preview.state.lose = "hosting.PreviewRetired";
		await preview.sweep();
		await preview.sweep();
		expect(await preview.sweep()).toEqual([]);
		expect(await preview.count("hosting.PreviewRetired")).toBe(1);
		expect((await preview.asset(String(initial.data.url))).status).not.toBe(
			200,
		);
	});
});
