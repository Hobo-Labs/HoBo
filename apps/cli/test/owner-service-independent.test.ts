import "../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import {
	chmod,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "@hobo/repo-root";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as deploy from "../src/ci-relay-deploy.js";
import type {
	ProviderBinding,
	ProviderOffer,
} from "../src/mcp-provider-host.js";
import { relayProviders } from "../src/mcp-relay-providers.js";
import * as dialog from "../src/owner-device-host.js";
import * as deviceStore from "../src/owner-device-store.js";
import { startOwnerService } from "../src/owner-host.js";
import { ownerWriteGuard } from "../src/owner-write-guard.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";
import { createRelayProject } from "./support/relay-project.js";

const binding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.test",
	vercelTeamId: "team_example",
	vercelTeamSlug: "example",
	vercelProjectId: "prj_example",
	vercelProjectName: "hobo-ci",
	environment: "production",
} as const;

describe.skipIf(process.platform !== "linux" || !supportsOwnerGuard())(
	"independent delivery on a fresh owner host",
	() => {
		let root: string,
			cwd: string,
			runtime: string,
			state: string,
			config: string,
			revision: string;
		let stop: Awaited<ReturnType<typeof startOwnerService>> | undefined;
		const options = () => ({
			origin: "https://private.example.test",
			port: 0,
			revision,
			announce: vi.fn(),
		});
		beforeEach(async () => {
			root = await realpath(
				await mkdtemp(join(tmpdir(), "owner-independent-")),
			);
			for (const name of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "HOBO_HOME"])
				vi.stubEnv(name, root);
			const repo = join(root, "repo");
			cwd = join(repo, "apps", "relay");
			runtime = join(root, "run");
			state = join(root, "state");
			config = join(root, "binding.json");
			await mkdir(runtime);
			await chmod(runtime, 0o710);
			await mkdir(state, { mode: 0o700 });
			await writeFile(config, JSON.stringify(binding));
			const relay = repoPath(import.meta.url, "apps/relay/");
			const fixture = createRelayProject(relay, (target) =>
				symlinkSync(join(relay, "node_modules"), target, "dir"),
			);
			try {
				await cp(fixture, cwd, { recursive: true, verbatimSymlinks: true });
			} finally {
				await rm(fixture, { recursive: true, force: true });
			}
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
			git("init", "-q");
			git("add", "apps");
			git(
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.test",
				"commit",
				"-qm",
				"fixture",
			);
			revision = git("rev-parse", "HEAD");
		});
		afterEach(async () => {
			await stop?.();
			stop = undefined;
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		});
		const open = async (offers: ProviderOffer[] = []) => {
			const discover = vi.fn(async () => offers);
			const isIsolated = vi.fn(async () => true);
			stop = await startOwnerService(cwd, config, runtime, state, undefined, {
				projectDir: cwd,
				discover,
				isIsolated,
			});
			return { service: stop, discover, isIsolated };
		};
		it("requires a dedicated host registration and leaves ordinary pairing unchanged", async () => {
			const discover = vi.fn(async () => []);
			stop = await startOwnerService(cwd, config, runtime, state, {
				projectDir: cwd,
				discover,
			});
			await expect(stop.pairIndependent(options())).rejects.toMatchObject({
				code: "HOBO_OWNER_SCOPE_REFUSED",
			});
			await expect(stop.pair(options())).rejects.toMatchObject({
				code: "HOBO_OWNER_REUSE_UNAVAILABLE",
			});
			expect(discover).not.toHaveBeenCalled();
		});
		it("refuses an enrollment key before opening an independent dialog", async () => {
			const { service, discover } = await open();
			const invite = { ...options(), bitwardenKey: {} };
			await expect(service.pairIndependent(invite)).rejects.toMatchObject({
				code: "HOBO_OWNER_SCOPE_REFUSED",
			});
			expect(invite.announce).not.toHaveBeenCalled();
			expect(discover).not.toHaveBeenCalled();
		});
		it.each([
			"locator",
			"selection",
			"grant",
			"write",
			"hold",
			"refusal",
			"generation",
		] as const)(
			"refuses a host with %s before opening a dialog",
			async (mode) => {
				const { service, discover } = await open();
				const guard = ownerWriteGuard(`ci\u0000${cwd}`, cwd);
				if (mode === "locator")
					vi.spyOn(deviceStore, "readOwnerLocator").mockResolvedValue({
						HOBO_SECRET_STORE: "bitwarden",
					});
				if (mode === "selection")
					vi.spyOn(deviceStore, "hasDeviceStore").mockReturnValue(true);
				if (mode === "grant")
					await writeFile(join(state, "production.json"), "invalid");
				if (mode === "write")
					await guard.run(
						async () => {},
						() => false,
					);
				if (mode === "hold") guard.markUncertain();
				if (mode === "refusal")
					vi.spyOn(deviceStore, "readOwnerLocator").mockRejectedValue(
						Error("refused"),
					);
				if (mode === "generation")
					guard.changeGeneration(guard.currentSelection().generation);
				const invite = options();
				await expect(service.pairIndependent(invite)).rejects.toMatchObject({
					code:
						mode === "hold"
							? "HOBO_OWNER_STORE_RECEIPT_MISSING"
							: mode === "refusal"
								? "HOBO_OWNER_PERSISTENCE_UNAVAILABLE"
								: "HOBO_OWNER_SESSION_CHANGED",
				});
				expect(invite.announce).not.toHaveBeenCalled();
				expect(discover).not.toHaveBeenCalled();
				if (mode === "hold")
					expect(() => guard.assertClear()).toThrow(/uncertain outcome/u);
			},
		);
		it.each(["decline", "changed", "after-preview", "approved"] as const)(
			"checks consent and both targets through the service on %s",
			async (mode) => {
				const session = Symbol();
				const write = vi.fn(async () => {
					throw Error("unexpected write");
				});
				const pin = vi.fn(async () => {});
				const ports: ProviderBinding[] = [
					{
						kind: "store",
						store: {
							sessionId: () => session,
							read: async () => JSON.stringify(binding),
							readBitwardenRelay: async () => ({}),
							pinBitwardenDeployment: pin,
							write,
						},
					},
					{ kind: "github", check: async () => true },
					{
						kind: "credential",
						credentials: {
							resolve: async () => {
								throw Error("no live credentials");
							},
						},
					},
				];
				const { service, discover, isIsolated } = await open(
					ports.map((port) => ({
						kind: port.kind,
						name: port.kind,
						source: "session",
						probe: async (target) => ({
							...target,
							team: binding.vercelTeamId,
							projectId: binding.vercelProjectId,
							account: "sample",
							revision: "1",
						}),
						bind: async () => port,
					})),
				);
				const draft = options();
				const guard = ownerWriteGuard(`ci\u0000${cwd}`, cwd);
				const generation = guard.currentSelection().generation;
				const send = vi.fn();
				const steps = [
					"store",
					"allow",
					"github",
					"allow",
					"credential",
					"allow",
				];
				const answers = [...steps, ...steps];
				const show = vi
					.spyOn(dialog, "withOwnerDevice")
					.mockImplementation(async (input, run) => {
						expect(input.scope).toContain("no local enrollment");
						await expect(service.pair(draft)).rejects.toMatchObject({
							code: "HOBO_OWNER_HOST_UNAVAILABLE",
						});
						return run(
							async (_, params) => {
								expect(params.message).not.toMatch(
									/previous save|original store change/u,
								);
								if (params.ownerFallback) {
									expect(params.message).toContain("no enrolled store");
									if (mode === "changed")
										guard.advanceSettingsRevision(generation);
									return {
										action: "accept",
										content: { approved: mode !== "decline" },
									};
								}
								if (params.finished) {
									expect(params.message).toContain("remains unenrolled");
									return { action: "accept", content: {} };
								}
								if (params.paused) return { action: "cancel" };
								return {
									action: "accept",
									content: { choice: answers.shift() ?? "" },
								};
							},
							new AbortController().signal,
							vi.fn(),
						);
					});
				const dryRun = deploy.runCiRelayDeploy;
				vi.spyOn(deploy, "runCiRelayDeploy").mockImplementation(
					async (input) => {
						if (input.values["dry-run"] === true) return dryRun(input);
						expect(input.owner).toBeUndefined();
						const target = String(input.values.target);
						const access = await relayProviders(cwd, target, {
							revisionId: String(input.values.sha),
						});
						if (
							"code" in access ||
							!access.store?.pinBitwardenDeployment ||
							!(await access.recheck?.())
						)
							throw Error("approval missing");
						await access.store.pinBitwardenDeployment(
							binding,
							"dpl_example",
							"stage",
						);
						send(target);
						if (mode === "after-preview")
							guard.advanceSettingsRevision(generation);
						return {
							code: "HOBO_CI_DEPLOYED",
							message: "fixture",
							data: {
								delivery: { node: target, state: "PROMOTED", buildId: "same" },
							},
						};
					},
				);
				const result = service.pairIndependent(draft);
				if (mode === "approved") {
					await expect(result).resolves.toHaveLength(2);
					expect(send.mock.calls).toEqual([["preview"], ["production"]]);
					expect(pin).toHaveBeenCalledTimes(2);
					expect(isIsolated).toHaveBeenCalledWith(
						expect.objectContaining({ revisionId: revision }),
						session,
						expect.any(AbortSignal),
					);
					expect(answers).toEqual([]);
					expect(guard.currentPreparationSnapshot(generation)).toEqual({
						settingsRevision: 0,
						operationRevision: 0,
					});
				} else if (mode === "after-preview") {
					await expect(result).rejects.toMatchObject({
						code: "HOBO_OWNER_DELIVERY_UNCERTAIN",
					});
					expect(send.mock.calls).toEqual([["preview"]]);
					expect(pin).toHaveBeenCalledOnce();
				} else {
					await expect(result).rejects.toMatchObject({
						code:
							mode === "decline"
								? "HOBO_OWNER_CONSENT_DECLINED"
								: "HOBO_OWNER_SESSION_CHANGED",
					});
					expect(discover).not.toHaveBeenCalled();
					expect(send).not.toHaveBeenCalled();
				}
				expect(show).toHaveBeenCalledOnce();
				expect(write).not.toHaveBeenCalled();
				expect(await readdir(state)).toEqual([]);
				expect(deviceStore.hasDeviceStore(cwd)).toBe(false);
				guard.assertClear();
			},
		);
	},
);
