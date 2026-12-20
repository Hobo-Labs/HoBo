import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	loadOwnerSignInCache,
	scopeForOwnerProject,
	secretStoreLocatorPath,
} from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { fileSettingsStore } from "@hobo/ui-connect";
import { createTrustedVault } from "@hobo-labs/core";
import { expect, it, vi } from "vitest";
import { runHostedOwnerDevice } from "../src/owner-device-operations.js";
import * as deviceStore from "../src/owner-device-store.js";
import { saveDeviceStore } from "../src/owner-device-store.js";
import { composeHoboMcp } from "../src/owner-host.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

it.skipIf(!supportsOwnerGuard())(
	"resumes only matching paired Bitwarden access without changing the regular sign-in cache",
	async () => {
		const cwd = await realpath(
			await mkdtemp(join(tmpdir(), "relay-owner-resume-")),
		);
		vi.stubEnv("XDG_STATE_HOME", cwd);
		vi.stubEnv("XDG_CONFIG_HOME", cwd);
		const vault = createTrustedVault();
		const port = createMemorySecretsPort({ id: "fixture" });
		const settings = { HOBO_SECRET_STORE: "bitwarden", BWS_SERVER: "us" };
		let opens = 0;
		const create = (remote = true) =>
			composeHoboMcp({
				projectDir: cwd,
				output: new PassThrough(),
				remote,
				bitwardenRelay: {
					kind: "bitwarden-oidc",
					endpoint: "https://owner.example.com",
					vercelTeamId: "team_123",
					vercelTeamSlug: "acme",
					vercelProjectId: "prj_X",
					vercelProjectName: "my-app",
					environment: "production",
				},
				ownerSignIn: async ({ vault: scoped }) => {
					opens++;
					if (scoped.reveal("BWS_ACCESS_TOKEN") !== "synthetic-owner-access")
						throw Error("Missing paired access");
					return {
						kind: "owner",
						owner: {
							id: "bitwarden",
							chosen: true,
							missing: [],
							handOffSignIn: undefined,
							opened: {
								id: "bitwarden",
								port,
								reference: (name) => `owner://${name}`,
							},
							infisicalFolder: undefined,
							unopened: undefined,
							stage: async () => {
								throw Error();
							},
						},
					};
				},
			});
		const resume = async (remote = true, signal?: AbortSignal) => {
			const host = create(remote);
			try {
				const active = await host.resumePairedStore(signal);
				if (active) {
					const options = {
						origin: "https://private.example.com",
						announce: vi.fn(),
						port: 0,
						revision: "invalid",
					};
					await expect(
						runHostedOwnerDevice(host, join(cwd, "other"), options),
					).rejects.toMatchObject({ code: "HOBO_OWNER_REUSE_UNAVAILABLE" });
					await expect(
						runHostedOwnerDevice(host, cwd, options),
					).rejects.toMatchObject({ code: "HOBO_OWNER_REVISION_INVALID" });
					expect(options.announce).not.toHaveBeenCalled();
					expect(await host.resumePairedStore()).toBe(true);
				}
				expect(host.sessions.status(cwd, "cd").established).toBe(false);
				return active;
			} finally {
				await host.close();
			}
		};
		try {
			expect(await resume()).toBe(false);
			vault.put("OP_SERVICE_ACCOUNT_TOKEN", "synthetic-other-store");
			saveDeviceStore(
				cwd,
				{
					HOBO_SECRET_STORE: "1password",
					OP_VAULT_ID: "fixture",
					OP_SERVICE_ACCOUNT_EXPIRES_AT: new Date(
						Date.now() + 60000,
					).toISOString(),
				},
				vault,
			);
			expect(await resume()).toBe(false);
			vault.drop("OP_SERVICE_ACCOUNT_TOKEN");
			vault.put("BWS_ACCESS_TOKEN", "synthetic-owner-access");
			saveDeviceStore(cwd, settings, vault);
			await expect(resume(false)).rejects.toMatchObject({
				code: "HOBO_OWNER_SCOPE_REFUSED",
			});
			const locator = fileSettingsStore(secretStoreLocatorPath(cwd));
			await locator.write({ ...settings, BWS_SERVER: "eu" });
			expect(await resume()).toBe(false);
			expect(opens).toBe(0);
			await locator.write(settings);
			const restore = vi.spyOn(deviceStore, "restoreDeviceStore");
			const partial: ReturnType<typeof createTrustedVault>[] = [];
			const busy: typeof deviceStore.restoreDeviceStore = (_, attempt) => {
				attempt.put("BWS_ACCESS_TOKEN", "incomplete");
				partial.push(attempt);
				throw Object.assign(Error("temporary"), { code: "EBUSY" });
			};
			restore.mockImplementationOnce(busy).mockImplementationOnce(busy);
			expect(await resume()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(3);
			expect(opens).toBe(1);
			restore.mockClear().mockImplementation(busy);
			await expect(resume()).rejects.toMatchObject({
				code: "HOBO_OWNER_STORAGE_BUSY",
			});
			expect(restore).toHaveBeenCalledTimes(3);
			expect(opens).toBe(1);
			expect(partial).toHaveLength(5);
			for (const attempt of partial) expect(attempt.names()).toEqual([]);
			const controller = new AbortController();
			restore.mockClear().mockImplementationOnce((cwd, attempt) => {
				controller.abort();
				return busy(cwd, attempt);
			});
			await expect(resume(true, controller.signal)).rejects.toMatchObject({
				code: "HOBO_OWNER_CANCELLED",
			});
			expect(restore).toHaveBeenCalledTimes(1);
			expect(partial.at(-1)?.names()).toEqual([]);
			expect(opens).toBe(1);
			restore.mockRestore();
			expect(await resume()).toBe(true);
			expect(opens).toBe(2);
			expect(
				loadOwnerSignInCache(scopeForOwnerProject("ci", cwd)),
			).toBeUndefined();
		} finally {
			vi.restoreAllMocks();
			vault.clear();
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
