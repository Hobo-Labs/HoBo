import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RegistrableProvider } from "@hobo/control-plane";
import { PluginManifestParseError, parsePluginPackageJson } from "@hobo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	loadHoboPlugin,
	PluginLoadError,
	registerPluginExtensions,
} from "../src/plugin-loader.js";

function fakeProvider(id: string): RegistrableProvider {
	return {
		id,
		regions: ["earth"],
		capabilities: [
			{
				port: "kv",
				satisfies: () => ({ kind: "full" }),
				estimateCost: () => ({ marginalPrice: "0", sku: "kv", unit: "op" }),
			},
		],
		capabilityManifest: () => ({
			providerId: id,
			published: {},
			capabilities: {},
			cost: {},
		}),
	};
}

const MANIFEST = {
	name: "@acme/hobo-provider-acme",
	hobo: {
		schema: "hobo.plugin/v1",
		entry: "./plugin.js",
		extensions: [
			{ point: "hobo.cloud-provider/v1", export: "createAcmeProvider" },
			{ point: "hobo.future-widget/v1", export: "createWidget" },
		],
	},
};

describe("registerPluginExtensions", () => {
	it("registers cloud providers through the installable seam and skips unknown points", () => {
		const registered = new Map<string, () => RegistrableProvider>();
		const report = registerPluginExtensions(
			parsePluginPackageJson(MANIFEST),
			{
				createAcmeProvider: () => fakeProvider("@acme/acme"),
				createWidget: () => ({}),
			},
			{ registerInstallable: (id, factory) => registered.set(id, factory) },
		);

		expect(report.packageName).toBe("@acme/hobo-provider-acme");
		expect(report.extensions).toEqual([
			{
				point: "hobo.cloud-provider/v1",
				export: "createAcmeProvider",
				id: "@acme/acme",
				status: "registered",
			},
			expect.objectContaining({
				point: "hobo.future-widget/v1",
				status: "skipped",
			}),
		]);
		expect(registered.has("@acme/acme")).toBe(true);
		expect(registered.get("@acme/acme")?.().id).toBe("@acme/acme");
	});

	it("prefers a manifest-declared registration id", () => {
		const registered = new Map<string, unknown>();
		const manifest = parsePluginPackageJson({
			...MANIFEST,
			hobo: {
				...MANIFEST.hobo,
				extensions: [
					{
						point: "hobo.cloud-provider/v1",
						export: "createAcmeProvider",
						id: "acme",
					},
				],
			},
		});
		registerPluginExtensions(
			manifest,
			{ createAcmeProvider: () => fakeProvider("@acme/acme") },
			{ registerInstallable: (id, factory) => registered.set(id, factory) },
		);
		expect([...registered.keys()]).toEqual(["acme"]);
	});

	it("fails closed on a missing export or a non-provider shape", () => {
		const manifest = parsePluginPackageJson({
			...MANIFEST,
			hobo: {
				...MANIFEST.hobo,
				extensions: [
					{ point: "hobo.cloud-provider/v1", export: "createAcmeProvider" },
				],
			},
		});
		expect(() =>
			registerPluginExtensions(manifest, {}, { registerInstallable: () => {} }),
		).toThrow(PluginLoadError);
		expect(() =>
			registerPluginExtensions(
				manifest,
				{ createAcmeProvider: () => ({ id: "" }) },
				{ registerInstallable: () => {} },
			),
		).toThrow(/did not produce a CloudProvider/);
	});

	const single = () =>
		parsePluginPackageJson({
			...MANIFEST,
			hobo: { ...MANIFEST.hobo, extensions: [MANIFEST.hobo.extensions[0]] },
		});
	const register = <Provider>(provider: Provider) => {
		const registered = new Map<string, () => RegistrableProvider>();
		registerPluginExtensions(
			single(),
			{ createAcmeProvider: () => provider },
			{ registerInstallable: (id, factory) => registered.set(id, factory) },
		);
		return registered.get("@acme/acme")?.();
	};

	it.each([
		["no regions", { regions: undefined }],
		["a region that is not text", { regions: [1] }],
		["no capabilities", { capabilities: undefined }],
		["a capability without a port", { capabilities: [{}] }],
		["a capability that cannot be matched", { capabilities: [{ port: "kv" }] }],
		["no manifest", { capabilityManifest: undefined }],
	])("refuses a provider with %s", (_case, fields) => {
		expect(() =>
			register({ ...fakeProvider("@acme/acme"), ...fields }),
		).toThrow(expect.objectContaining({ code: "HOBO_PLUGIN_PROVIDER_SHAPE" }));
	});

	it("passes matching and pricing through to the plugin with its own receiver", () => {
		const capability = {
			port: "kv",
			sku: "acme-kv",
			satisfies() {
				return { kind: this.port === "kv" ? "full" : "none" };
			},
			estimateCost() {
				return { marginalPrice: "2", sku: this.sku, unit: "op" };
			},
		};
		const provider = register({
			...fakeProvider("@acme/acme"),
			capabilities: [capability],
			capabilityManifest: () => ({
				providerId: "@acme/acme",
				published: { "kv.json": "{}" },
				capabilities: { kv: true },
				cost: { kv: "2" },
			}),
		});
		const request = { port: "kv" } as never;
		expect(provider?.capabilities[0]?.satisfies(request)).toEqual({
			kind: "full",
		});
		expect(provider?.capabilities[0]?.estimateCost(request)).toMatchObject({
			sku: "acme-kv",
		});
		expect(provider?.capabilityManifest()).toEqual({
			providerId: "@acme/acme",
			published: { "kv.json": "{}" },
			capabilities: { kv: true },
			cost: { kv: "2" },
		});
	});

	it.each([
		["not an object", null],
		["missing its provider", { published: {}, capabilities: {}, cost: {} }],
		[
			"publishing a document that is not text",
			{
				providerId: "@acme/acme",
				published: { "kv.json": 1 },
				capabilities: {},
				cost: {},
			},
		],
	])("refuses a capability manifest %s when it is read", (_case, manifest) => {
		const provider = register({
			...fakeProvider("@acme/acme"),
			capabilityManifest: () => manifest,
		});
		expect(() => provider?.capabilityManifest()).toThrow(
			expect.objectContaining({ code: "HOBO_PLUGIN_PROVIDER_SHAPE" }),
		);
	});

	it("refuses an export named after an inherited member", () => {
		const manifest = parsePluginPackageJson({
			...MANIFEST,
			hobo: {
				...MANIFEST.hobo,
				extensions: [
					{ point: "hobo.cloud-provider/v1", export: "constructor" },
				],
			},
		});
		expect(() =>
			registerPluginExtensions(manifest, {}, { registerInstallable: () => {} }),
		).toThrow(expect.objectContaining({ code: "HOBO_PLUGIN_EXPORT_MISSING" }));
	});
});

describe("loadHoboPlugin", () => {
	function writePluginPackage(overrides?: {
		hobo?: unknown;
		omitHobo?: boolean;
		entrySource?: string;
	}): string {
		const dir = mkdtempSync(path.join(tmpdir(), "hobo-plugin-"));
		mkdirSync(dir, { recursive: true });
		const hobo = overrides?.omitHobo
			? {}
			: {
					hobo: overrides?.hobo ?? {
						schema: "hobo.plugin/v1",
						entry: "./plugin.js",
						extensions: [
							{
								point: "hobo.cloud-provider/v1",
								export: "createAcmeProvider",
								id: "acme",
							},
						],
					},
				};
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({
				name: "@acme/hobo-provider-acme",
				type: "module",
				...hobo,
			}),
		);
		writeFileSync(
			path.join(dir, "plugin.js"),
			overrides?.entrySource ??
				`export function createAcmeProvider() {
					return {
						id: "@acme/acme",
						regions: ["earth"],
						capabilities: [{
							port: "kv",
							satisfies: () => ({ kind: "full" }),
							estimateCost: () => ({ marginalPrice: "0", sku: "kv", unit: "op" }),
						}],
						capabilityManifest: () => ({ providerId: "@acme/acme", published: {}, capabilities: {}, cost: {} }),
					};
				}
				`,
		);
		return dir;
	}

	const projects: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of projects.splice(0))
			rmSync(dir, { recursive: true, force: true });
	});
	function installed<Manifest>(name: string, manifest: Manifest, entry = "") {
		const project = mkdtempSync(path.join(tmpdir(), "hobo-plugin-project-"));
		projects.push(project);
		const root = path.join(project, "node_modules", name);
		mkdirSync(path.join(root, "dist"), { recursive: true });
		writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
		writeFileSync(path.join(root, "dist", "plugin.js"), entry);
		vi.spyOn(process, "cwd").mockReturnValue(project);
	}

	it.each([
		["", {}],
		[" whose exports hide its package.json", { exports: "./dist/plugin.js" }],
	])("loads an installed package%s by name", async (_case, fields) => {
		const name = "@acme/hobo-provider-acme";
		installed(name, {
			...MANIFEST,
			...fields,
			type: "module",
			hobo: {
				...MANIFEST.hobo,
				entry: "./dist/plugin.js",
				extensions: [
					{ point: "hobo.future-widget/v1", export: "createWidget" },
				],
			},
		});
		expect(await loadHoboPlugin(name)).toMatchObject({
			packageName: name,
			extensions: [{ status: "skipped" }],
		});
	});

	it("refuses an installed package that names itself something else", async () => {
		installed("hobo-alias", {
			name: "another-package",
			exports: "./dist/plugin.js",
		});
		await expect(loadHoboPlugin("hobo-alias")).rejects.toMatchObject({
			code: "HOBO_PLUGIN_PACKAGE_JSON",
		});
	});

	it("refuses a directory without a package.json and an entry that yields nothing", async () => {
		const empty = mkdtempSync(path.join(tmpdir(), "hobo-plugin-empty-"));
		projects.push(empty);
		await expect(loadHoboPlugin(empty)).rejects.toMatchObject({
			code: "HOBO_PLUGIN_PACKAGE_JSON",
		});
		await expect(
			loadHoboPlugin(writePluginPackage(), {
				importModule: async () => undefined as never,
			}),
		).rejects.toMatchObject({ code: "HOBO_PLUGIN_ENTRY_SHAPE" });
	});

	it("loads a plugin package from an explicit path specifier", async () => {
		const dir = writePluginPackage();
		const registered = new Map<string, () => RegistrableProvider>();
		const report = await loadHoboPlugin(dir, {
			registerInstallable: (id, factory) => registered.set(id, factory),
		});
		expect(report.extensions[0]).toMatchObject({
			status: "registered",
			id: "acme",
		});
		expect(registered.get("acme")?.().id).toBe("@acme/acme");
	});

	it("rejects a package without a hobo key and a malformed manifest", async () => {
		const noKey = writePluginPackage({ omitHobo: true });
		await expect(loadHoboPlugin(noKey)).rejects.toThrow(
			PluginManifestParseError,
		);
		const badSchema = writePluginPackage({
			hobo: { schema: "hobo.plugin/v9", entry: "./plugin.js", extensions: [] },
		});
		await expect(loadHoboPlugin(badSchema)).rejects.toThrow(
			PluginManifestParseError,
		);
	});

	it("fails closed when the declared entry cannot be imported", async () => {
		const dir = writePluginPackage({
			entrySource: "export const nope = )broken(",
		});
		await expect(
			loadHoboPlugin(dir, { registerInstallable: () => {} }),
		).rejects.toThrow(PluginLoadError);
	});
});
