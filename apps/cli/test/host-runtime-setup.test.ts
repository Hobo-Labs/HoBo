import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must, mustGet } from "@hobo/core/total-access";
import { repoPath } from "@hobo/repo-root";
import {
	createMockProviderFromPact,
	loadPactDirectory,
} from "@hobo/testing-contract-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	COMPONENT_HOST_KINDS,
	ensureAllRuntimeHosts,
	getRuntimeHost,
	initBareMetalYard,
	normalizeComponentHostKind,
	serveProjectOnHost,
} from "../src/index.js";
import { rawRequest } from "./support/raw-http.js";

const helloBindleDir = repoPath(import.meta.url, "examples/hello-bindle");

const ociContractsDir = repoPath(
	import.meta.url,
	"packages/internal/runtime/oci/contracts",
);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("host runtime packages setup", () => {
	it("refuses retired host spellings", () => {
		expect(() => normalizeComponentHostKind("isolated-wasm")).toThrow();
		expect(() => normalizeComponentHostKind("bare-metal")).toThrow();
		expect(() => normalizeComponentHostKind("runtime-local")).toThrow();
		expect(COMPONENT_HOST_KINDS).toEqual([
			"local",
			"wasm",
			"oci",
			"cloud-native",
		]);
		for (const host of COMPONENT_HOST_KINDS)
			expect(normalizeComponentHostKind(host)).toBe(host);
	});

	it("ensureAllRuntimeHosts marks each kind ready", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-hosts-ensure-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const results = await ensureAllRuntimeHosts({
			hoboHome,
			env: { ...process.env, HOBO_HOME: hoboHome },
		});
		expect(results.map((r) => r.kind).sort()).toEqual(
			["cloud-native", "local", "oci", "wasm"].sort(),
		);
		for (const result of results) {
			if (result.kind === "oci" && !result.ready) {
				expect(result.notes.join(" ")).toMatch(/kubectl|cluster|oci/i);
				continue;
			}
			expect(result.ready, result.kind).toBe(true);
		}
	}, 180_000);

	it.each([...COMPONENT_HOST_KINDS])(
		"persists the %s component host and checks runtime readiness",
		async (kind) => {
			const hoboHome = await mkdtemp(join(tmpdir(), `hobo-init-${kind}-`));
			cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
			const { config } = initBareMetalYard({
				hoboHome,
				componentHost: kind,
			});
			expect(config.componentHost).toBe(kind);
			const host = getRuntimeHost(kind);
			expect(host.kind).toBe(kind);
			const ensure = await host.ensure({
				hoboHome,
				env: { ...process.env, HOBO_HOME: hoboHome },
			});
			if (kind === "oci" && !ensure.ready) {
				expect(ensure.notes.join(" ")).toMatch(/kubectl|cluster|oci/i);
			} else {
				expect(ensure.ready).toBe(true);
			}
		},
		180_000,
	);

	it("cloud-native host serves hello-bindle with howdy env", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-parity-cn-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "cloud-native" });
		const serve = await serveProjectOnHost({
			projectDir: helloBindleDir,
			hoboHome,
			port: 0,
			componentHost: "cloud-native",
		});
		cleanups.push(() => serve.close());
		expect(serve.componentHost).toBe("cloud-native");
		expect(serve.exposedEndpoints.map(({ port }) => port)).toEqual([
			Number(new URL(serve.primaryUrl).port),
		]);
		expect(serve.bindleEnv).toEqual({
			GREETING_PREFIX: "howdy",
			APP_TITLE: "howdy",
		});
		expect(
			await rawRequest(`${serve.primaryUrl}/`, { host: "evil.example" }),
		).toBe(421);
		expect(
			await rawRequest(`${serve.primaryUrl}/`, {
				host: new URL(serve.primaryUrl).host,
				method: "POST",
				body: Buffer.alloc(17 * 1024 * 1024),
			}),
		).toBe(413);
		const html = await (await fetch(`${serve.primaryUrl}/?name=Host`)).text();
		expect(html).toContain("howdy, Host");
		expect(serve.isolation?.isolateBoundary).toMatch(/cloud_native/);
	}, 180_000);

	it("explains an oci host refusal without building the component", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-oci-refusal-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		initBareMetalYard({ hoboHome, componentHost: "oci" });
		vi.stubEnv("HOBO_KUBECTL_BIN", join(hoboHome, "missing-kubectl"));
		cleanups.push(async () => void vi.unstubAllEnvs());
		const progress: string[] = [];
		await expect(
			serveProjectOnHost({
				projectDir: helloBindleDir,
				hoboHome,
				port: 0,
				componentHost: "oci",
				emitProgress: (message) => progress.push(message),
			}),
		).rejects.toMatchObject({
			name: "CliError",
			code: expect.stringMatching(/^HOBO_(KUBECTL|OCI)_/),
			remediation: ["Run again with HOBO_YARD_HOST=local."],
		});
		expect(progress.join("\n")).not.toMatch(/wasmtime|jco|\.wasm/i);
	}, 60_000);

	it("oci host mesh hop uses kubectl PACT mock (no shell shim)", async () => {
		const { createKubectlKubernetesClient, createOciRuntimeHost } =
			await import("@hobo/runtime-oci");
		const pacts = await loadPactDirectory(join(ociContractsDir, "pacts"));
		const pact = pacts.find((p) => p.provider.name === "KubernetesClusterApi");
		expect(pact).toBeDefined();
		const mock = createMockProviderFromPact(must(pact, "pact"));
		const k8s = createKubectlKubernetesClient({
			namespace: "hobo-dev",
			transport: mock,
		});
		const host = createOciRuntimeHost({
			kubernetes: k8s,
			namespace: "hobo-dev",
			containerDependencies: [{ resourceName: "api", image: "api:1" }],
		});
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-oci-pact-parity-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));

		const ensure = await host.ensure({ hoboHome });
		expect(ensure.ready).toBe(true);
		expect(ensure.details?.transport).toBe("KubernetesClusterApi");

		const serve = await host.servePrivate({
			hoboHome,
			projectDir: hoboHome,
			bindleEnv: { GREETING_PREFIX: "howdy" },
			privateComponents: [],
		});
		cleanups.push(() => serve.close());
		const body = await (
			await mustGet(
				serve.handlers,
				"api",
				"serve.handlers",
			)(new Request("http://mesh/hello?name=Oci"))
		).json();
		expect(body).toEqual({
			message: "howdy, Oci",
			greetingPrefix: "howdy",
		});
	}, 60_000);
});
