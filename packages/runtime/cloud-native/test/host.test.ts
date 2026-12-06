import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mustGet } from "@hobo/core/total-access";
import { afterEach, describe, expect, it } from "vitest";
import {
	createCloudNativeRuntimeHost,
	createMockCloudNativeProvider,
	defaultCloudNativeProviders,
} from "../src/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

describe("@hobo/runtime-cloud-native", () => {
	it("only registers the local provider by default", () => {
		expect(defaultCloudNativeProviders().map((p) => p.id)).toEqual(["mock"]);
	});

	it("ensure is ready for the full registry", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-cn-ensure-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const host = createCloudNativeRuntimeHost();
		const result = await host.ensure({ hoboHome });
		expect(result.kind).toBe("cloud-native");
		expect(result.ready).toBe(true);
		expect(result.details?.defaultProvider).toBe("mock");
	});

	it("mock provider serves private handlers (parity path)", async () => {
		const hoboHome = await mkdtemp(join(tmpdir(), "hobo-cn-serve-"));
		cleanups.push(() => rm(hoboHome, { recursive: true, force: true }));
		const host = createCloudNativeRuntimeHost({
			providers: [createMockCloudNativeProvider()],
			defaultProvider: "mock",
		});
		const serve = await host.servePrivate({
			hoboHome,
			projectDir: hoboHome,
			bindleEnv: { GREETING_PREFIX: "howdy" },
			privateComponents: [
				{
					resourceName: "api",
					projectDir: hoboHome,
					handler: async () => {
						const prefix = process.env.GREETING_PREFIX ?? "hello";
						return Response.json({
							message: `${prefix}, world`,
							greetingPrefix: prefix,
						});
					},
				},
			],
		});
		cleanups.push(() => serve.close());
		expect(serve.isolation.isolateBoundary).toBe("cloud_native");
		const body = await (
			await mustGet(
				serve.handlers,
				"api",
				"serve.handlers",
			)(new Request("http://x/hello"))
		).json();
		expect(body).toEqual({ message: "howdy, world", greetingPrefix: "howdy" });
	});

	it("selects a registered user provider and refuses an unregistered ID", async () => {
		const custom = { ...createMockCloudNativeProvider(), id: "workshop" };
		const host = createCloudNativeRuntimeHost({
			providers: [custom],
			defaultProvider: custom.id,
		});
		expect(
			(await host.ensure({ hoboHome: "/tmp" })).details?.providers,
		).toEqual([custom.id]);
		const unavailable = createCloudNativeRuntimeHost({
			defaultProvider: custom.id,
		});
		expect((await unavailable.ensure({ hoboHome: "/tmp" })).ready).toBe(false);
		await expect(
			unavailable.servePrivate({
				hoboHome: "/tmp",
				projectDir: "/tmp",
				privateComponents: [],
			}),
		).rejects.toThrow(/unknown default provider/);
	});

	it("rejects duplicate provider registration", () => {
		const mock = createMockCloudNativeProvider();
		expect(() =>
			createCloudNativeRuntimeHost({ providers: [mock, mock] }),
		).toThrow(/duplicate/);
	});
});
