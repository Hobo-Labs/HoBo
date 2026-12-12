import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { first, must } from "@hobo/core/total-access";
import {
	ensureIsolatedWasmToolchain,
	PINNED_WASMTIME_VERSION,
	resolvePrivateWasmGuest,
} from "@hobo/runtime-wasm";
import { afterEach, describe, expect, it } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";
import {
	HOBO_ENV_HEADER_PREFIX,
	INTERNAL_ROUTER_HOST,
	initBareMetalYard,
	probeWasmHostInstall,
	serveBindleOnLocalYard,
	serveProjectOnHost,
} from "../src/index.js";

const helloBindleDir = fileURLToPath(
	new URL("../../../examples/hello-bindle", import.meta.url),
);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("Yard / Camp / component host + hobo-managed sandboxes", () => {
	it("probes the four component hosts on the local Yard", () => {
		const probe = probeWasmHostInstall();
		expect(probe.engineKind).toBe("wasmtime");
		expect(probe.componentHosts.local).toContain("Camp capability");
		expect(probe.componentHosts.wasm).toContain("wasmtime OS-process");
		expect(probe.componentHosts.oci).toContain("Kubernetes");
		expect(probe.componentHosts["cloud-native"]).toContain(
			"explicitly registered providers",
		);
	});

	it("hobo yard ensure installs host runtimes under HOBO_HOME", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-ensure-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const cli = createComposedHoboCli();
		const result = await cli.run(
			["yard", "ensure", "--home", hoboHome, "--json"],
			{ cwd: hoboHome },
		);
		expect(result.stdout.length).toBeGreaterThan(0);
		const envelope = JSON.parse(result.stdout) as {
			ok: boolean;
			code: string;
			message?: string;
			data: {
				hosts: Array<{
					kind: string;
					ready: boolean;
					notes: readonly string[];
					details?: { wasmtimeVersion?: string };
				}>;
			};
		};
		const unready = envelope.data.hosts.filter((host) => !host.ready);
		expect(unready.map((host) => host.kind)).toEqual(
			unready.length === 0 ? [] : ["oci"],
		);
		expect(envelope.ok, envelope.message ?? result.stdout).toBe(
			unready.length === 0,
		);
		expect(envelope.code).toBe(
			unready.length === 0 ? "HOBO_YARD_ENSURE" : "HOBO_YARD_ENSURE_PARTIAL",
		);
		for (const host of unready)
			expect(host.notes.join(" ")).toMatch(/kubectl|cluster|oci/i);
		const wasmHost = envelope.data.hosts.find((h) => h.kind === "wasm");
		expect(wasmHost?.details?.wasmtimeVersion).toMatch(/^\d+\.\d+\.\d+$/);
	}, 180_000);

	it("hobo yard init --host wasm records config", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-iso-home-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const cli = createComposedHoboCli();
		const init = await cli.run(
			["yard", "init", "--home", hoboHome, "--host", "wasm", "--json"],
			{ cwd: hoboHome },
		);
		const envelope = JSON.parse(init.stdout) as {
			ok: boolean;
			message: string;
			data: {
				config: { componentHost: string };
				hostEnsure?: { ready: boolean; details?: { wasmtimeVersion?: string } };
			};
		};
		expect(envelope.ok).toBe(true);
		expect(envelope.data.config.componentHost).toBe("wasm");
		expect(envelope.data.config).not.toHaveProperty("host");
		expect(envelope.message).toContain("componentHost=wasm");
		expect(envelope.data.hostEnsure?.ready).toBe(true);
		expect(envelope.data.hostEnsure?.details?.wasmtimeVersion).toMatch(
			/^\d+\.\d+\.\d+$/,
		);
	}, 120_000);

	it("local component host: Yard places Camp; only web is public", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-local-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "local" });
		const port = 23000 + Math.floor(Math.random() * 500);
		const serve = await serveBindleOnLocalYard({
			projectDir: helloBindleDir,
			hoboHome,
			port,
		});
		cleanups.push(() => serve.close());

		expect(serve.componentHost).toBe("local");
		expect(serve.yard.kind).toBe("yard");
		expect(serve.campId).toContain("dev");
		expect(serve.exposedEndpoints).toHaveLength(1);
		expect(serve.exposedEndpoints[0]?.resourceName).toBe("web");
		const api = serve.endpoints.find((e) => e.resourceName === "api");
		expect(api?.port).toBeNull();
		expect(api?.url).toBe(`http://hello-bindle.${INTERNAL_ROUTER_HOST}/api`);

		const html = await (await fetch(`${serve.primaryUrl}/?name=Local`)).text();
		expect(html).toContain("howdy, Local");
		expect(html).toContain("howdy");
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
	});

	it("wasm host via hobo path: private api in wasmtime sandbox (defaults)", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-iso-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));

		await ensureIsolatedWasmToolchain({ hoboHome });
		initBareMetalYard({ hoboHome, componentHost: "wasm" });

		const port = 24000 + Math.floor(Math.random() * 500);
		const serve = await serveProjectOnHost({
			componentHost: "wasm",
			projectDir: helloBindleDir,
			hoboHome,
			port,
		});
		cleanups.push(() => serve.close());

		expect(serve.componentHost).toBe("wasm");
		const isolation = must(serve.isolation, "wasm host isolation");
		expect(isolation.isolateBoundary).toBe("wasmtime_process");
		expect(isolation.privateSandboxes).toBe(1);
		expect(isolation.wasmtimeVersion).toMatch(/^\d+\.\d+\.\d+$/);
		expect(isolation.wasmPaths?.length).toBe(1);
		expect(
			existsSync(
				first(
					must(isolation.wasmPaths, "isolation.wasmPaths"),
					"isolation.wasmPaths",
				),
			),
		).toBe(true);
		expect(serve.exposedEndpoints).toHaveLength(1);
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
		expect(HOBO_ENV_HEADER_PREFIX).toBe("x-hobo-env-");

		const html = await (await fetch(`${serve.primaryUrl}/?name=Iso`)).text();
		expect(html).toContain("howdy, Iso");
	}, 180_000);

	it("refuses an unsupported --host without initializing a Yard", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-invalid-host-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const result = await createComposedHoboCli().run(
			["yard", "init", "--home", hoboHome, "--host", "isolated-wasm", "--json"],
			{ cwd: hoboHome },
		);
		expect(JSON.parse(result.stdout)).toMatchObject({
			ok: false,
			code: "HOBO_YARD_USAGE",
		});
	});

	it("pins wasmtime floor for sandboxes", () => {
		expect(PINNED_WASMTIME_VERSION).toBe("46.0.1");
	});

	it("resolves private wasm from src/<resourceName>.ts by resource name", () => {
		const resolved = resolvePrivateWasmGuest({
			projectDir: helloBindleDir,
			resourceName: "api",
		});
		expect(resolved.appModulePath).toMatch(/src[/\\]api\.ts$/);
		expect(resolved.guestSourcePath).toBeNull();
		expect(resolved.wasmPath).toBeNull();
	});
});
