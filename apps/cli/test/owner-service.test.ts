import { once } from "node:events";
import { symlinkSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { repoPath } from "@hobo/repo-root";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import type { JsonObject } from "../src/json.js";
import { OwnerDeviceFailure } from "../src/owner-device-failure.js";
import * as deviceStore from "../src/owner-device-store.js";
import { ownerGrant } from "../src/owner-grant.js";
import { type ProviderHost, startOwnerService } from "../src/owner-host.js";
import { ownerTransport } from "../src/owner-transport.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";
import { createRelayProject } from "./support/relay-project.js";

const binding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.com",
	vercelTeamId: "team_T",
	vercelTeamSlug: "acme",
	vercelProjectId: "prj_P",
	vercelProjectName: "relay",
	environment: "production",
} as const;
describe.skipIf(process.platform !== "linux" || !supportsOwnerGuard())(
	"owner host",
	() => {
		let root: string, runtime: string, state: string, config: string;
		beforeEach(async () => {
			root = await realpath(await mkdtemp(join(tmpdir(), "owner-service-")));
			vi.stubEnv("XDG_STATE_HOME", root);
			vi.stubEnv("XDG_CONFIG_HOME", root);
			runtime = join(root, "run");
			state = join(root, "state");
			config = join(root, "binding.json");
			await mkdir(runtime);
			await chmod(runtime, 0o710);
			await mkdir(state, { mode: 0o700 });
			await writeFile(config, JSON.stringify(binding));
		});
		afterEach(async () => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		});
		const read = (
			auth = "",
			path = "/v1/hobo/relay-config",
			host = "owner.example.com",
		) =>
			new Promise<number | undefined>((resolve, reject) => {
				const req = request(
					{
						socketPath: join(runtime, "reader.sock"),
						path,
						headers: { Host: host, Authorization: auth },
						agent: false,
					},
					(res) => {
						res.resume();
						resolve(res.statusCode);
					},
				);
				req.on("error", reject);
				req.end();
			});
		const token = (iat: number) =>
			`Bearer test.${Buffer.from(JSON.stringify({ iat })).toString("base64url")}.fixture`;
		it("binds a completed receipt to the owner scope and target and rejects tampering", async () => {
			const grant = ownerGrant(state, root, binding);
			expect(grant.read("selected")).toBeUndefined();
			grant.save("dpl_abc", "selected");
			expect(() => grant.read("other")).toThrow();
			expect(ownerGrant(state, root, binding).read("selected")).toBe("dpl_abc");
			expect(() =>
				ownerGrant(state, root, {
					...binding,
					vercelProjectId: "prj_Z",
				}).read("selected"),
			).toThrow();
			const file = join(state, "production.json");
			expect((await stat(file)).mode & 0o777).toBe(0o600);
			await writeFile(
				file,
				(await readFile(file, "utf8")).replace("dpl_abc", "dpl_xyz"),
			);
			expect(() => grant.read("selected")).toThrow();
		});
		it("rejects old tokens and wrong routes before projection and requires private runtime ownership", async () => {
			const project = vi.fn(async () => Response.json({}));
			const options = {
				directory: runtime,
				origin: binding.endpoint,
				read: project,
				control: async () => {},
			};
			await chmod(runtime, 0o755);
			await expect(ownerTransport(options)).rejects.toThrow();
			await chmod(runtime, 0o710);
			const stop = await ownerTransport(options);
			try {
				expect(await read()).toBe(401);
				expect(await read(token(1))).toBe(403);
				expect(await read("", "/v1/hobo/relay-config?extra")).toBe(404);
				expect(await read("", undefined, "another.example.com")).toBe(404);
				expect(project).not.toHaveBeenCalled();
				expect(await read(token(Math.floor(Date.now() / 1000) + 1))).toBe(200);
				expect(project).toHaveBeenCalledTimes(1);
			} finally {
				await stop();
			}
		});
		it("only routes an unavailable receipt to an independently configured reader in reuse mode", async () => {
			const source = repoPath(import.meta.url, "apps/relay/");
			const project = createRelayProject(source, (target) =>
				symlinkSync(join(source, "node_modules"), target, "dir"),
			);
			vi.stubEnv("HOBO_HOME", root);
			try {
				const cwd = await realpath(project);
				await writeFile(
					config,
					JSON.stringify({ ...binding, vercelProjectName: "hobo-ci" }),
				);
				const missing = new OwnerDeviceFailure(
					"HOBO_OWNER_STORE_RECEIPT_MISSING",
				);
				vi.spyOn(deviceStore, "readOwnerLocator").mockRejectedValue(missing);
				const check = vi
					.spyOn(deviceStore, "hasDeviceStore")
					.mockImplementation(() => {
						throw missing;
					});
				const ordinary = { projectDir: cwd, discover: vi.fn(async () => []) };
				const options = {
					origin: "https://private.example.com",
					announce: vi.fn(),
					port: 0,
					revision: "invalid",
				};
				for (const isolated of [false, true]) {
					const stop = await startOwnerService(
						cwd,
						config,
						runtime,
						state,
						ordinary,
						isolated
							? { ...ordinary, isIsolated: async () => true }
							: undefined,
					);
					try {
						check.mockClear();
						await expect(stop.connectAndPair(options)).rejects.toMatchObject({
							code: missing.code,
						});
						expect(check).not.toHaveBeenCalled();
						await expect(stop.pair(options)).rejects.toMatchObject({
							code: isolated ? "HOBO_OWNER_REVISION_INVALID" : missing.code,
						});
						expect(check).toHaveBeenCalledTimes(isolated ? 1 : 0);
						expect(options.announce).not.toHaveBeenCalled();
						expect(ordinary.discover).not.toHaveBeenCalled();
						expect(await read()).toBe(401);
					} finally {
						await stop();
					}
				}
			} finally {
				await rm(project, { force: true, recursive: true });
			}
		});
		it("reaches independent discovery through the composed CI tool while a historical write remains on hold", async () => {
			const { PassThrough } = await import("node:stream");
			const { composeHoboMcp } = await import("../src/mcp-serve.js");
			const { localOperatorAuth } = await import("../src/mcp-stdio.js");
			const { receiptDelivery } = await import(
				"../src/owner-receipt-fallback.js"
			);
			const { ownerWriteGuard } = await import("../src/owner-write-guard.js");
			const relay = repoPath(import.meta.url, "apps/relay/");
			const cwd = await realpath(
				createRelayProject(relay, (target) =>
					symlinkSync(join(relay, "node_modules"), target, "dir"),
				),
			);
			vi.stubEnv("HOBO_HOME", root);
			onTestFinished(async () => {
				await rm(cwd, { recursive: true, force: true });
			});
			const guard = ownerWriteGuard(`ci\u0000${cwd}`, cwd);
			await expect(
				guard.run(
					async () => {
						throw Error("lost response");
					},
					() => false,
				),
			).rejects.toThrow("lost response");
			expect(() => guard.assertClear()).toThrow(/uncertain outcome/u);
			const mcp = composeHoboMcp({
				output: new PassThrough(),
				projectDir: cwd,
				remote: true,
				ephemeralOwner: true,
			});
			const revision = "a".repeat(40);
			const discover = vi.fn(async () => []);
			const reports = vi.fn();
			try {
				await expect(
					receiptDelivery(
						{
							providers: {
								projectDir: cwd,
								discover,
								isIsolated: async () => true,
							},
							binding: {
								kind: "bitwarden-oidc",
								environment: "production",
								endpoint: "https://reader.example.test",
								vercelTeamSlug: "example",
								vercelTeamId: "team_example",
								vercelProjectId: "prj_example",
								vercelProjectName: "hobo-ci",
							},
						},
						revision,
						async (_method, params) =>
							params.ownerFallback
								? { action: "accept", content: { approved: true } }
								: { action: "cancel" },
						new AbortController().signal,
						reports,
						async () => {},
						async (target) =>
							mcp.server.callTool(
								"ci",
								{
									cwd,
									args: [
										"deploy",
										"--ref",
										"main",
										"--sha",
										revision,
										"--target",
										target,
										"--provision",
										"--wait",
									],
								},
								localOperatorAuth({}),
							),
					),
				).rejects.toThrow();
				expect(
					discover,
					JSON.stringify(reports.mock.calls),
				).toHaveBeenCalledOnce();
				expect(reports).toHaveBeenCalledWith(
					"paused",
					"HOBO_OWNER_INDEPENDENT_UNAVAILABLE",
				);
				expect(() => guard.assertClear()).toThrow(/uncertain outcome/u);
			} finally {
				await mcp.close();
			}
		});
		it("reserves the bound service for a single pairing and never falls back to a fresh login", async () => {
			const source = repoPath(import.meta.url, "apps/relay/");
			const project = createRelayProject(source, (target) =>
				symlinkSync(join(source, "node_modules"), target, "dir"),
			);
			vi.stubEnv("HOBO_HOME", root);
			await writeFile(
				config,
				JSON.stringify({ ...binding, vercelProjectName: "hobo-ci" }),
			);
			const options = {
				origin: "https://private.example.com",
				announce: vi.fn(),
				port: 0,
				revision: "b".repeat(40),
			};
			try {
				const stop = await startOwnerService(
					await realpath(project),
					config,
					runtime,
					state,
				);
				try {
					const busy = { code: "HOBO_OWNER_HOST_UNAVAILABLE" };
					const missing = { code: "HOBO_OWNER_REUSE_UNAVAILABLE" };
					await Promise.all([
						expect(stop.pair(options)).rejects.toMatchObject(missing),
						expect(stop.pair(options)).rejects.toMatchObject(busy),
					]);
					await expect(stop.pair(options)).rejects.toMatchObject(missing);
					await expect(
						stop.connectAndPair({ ...options, revision: "invalid" }),
					).rejects.toMatchObject({ code: "HOBO_OWNER_REVISION_INVALID" });
					await expect(stop.pair(options)).rejects.toMatchObject(missing);
					const restore = vi
						.spyOn(deviceStore, "restoreDeviceStore")
						.mockImplementation(() => {
							throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_EXPIRED");
						});
					await expect(stop.pair(options)).rejects.toMatchObject({
						code: "HOBO_OWNER_SESSION_EXPIRED",
					});
					expect(restore).toHaveBeenCalledTimes(1);
					expect(await read()).toBe(401);
					const pending = expect(
						stop.connectAndPair(options),
					).rejects.toBeInstanceOf(OwnerDeviceFailure);
					const closing = stop();
					expect(stop()).toBe(closing);
					await expect(stop.pair(options)).rejects.toMatchObject(busy);
					await expect(stop.connectAndPair(options)).rejects.toMatchObject(
						busy,
					);
					await closing;
					await pending;
				} finally {
					await stop();
				}
				await expect(stop.pair(options)).rejects.toMatchObject({
					code: "HOBO_OWNER_HOST_UNAVAILABLE",
				});
				expect(options.announce).not.toHaveBeenCalled();
			} finally {
				await rm(project, { recursive: true, force: true });
			}
		});
		it.each([1, 2])(
			"recovers a busy locator on read %i before opening the saved selection once",
			async (attempt) => {
				const restore = vi.spyOn(deviceStore, "restoreDeviceStore");
				const readSettings = vi.fn(async () => ({}));
				if (attempt === 2) readSettings.mockResolvedValueOnce({});
				readSettings.mockRejectedValueOnce(
					Object.assign(Error(), { code: "EBUSY" }),
				);
				vi.spyOn(deviceStore, "readOwnerLocator").mockImplementation(
					readSettings,
				);
				const stop = await startOwnerService(root, config, runtime, state);
				try {
					expect(readSettings).toHaveBeenCalledTimes(3);
					expect(restore).toHaveBeenCalledOnce();
					expect(await read()).toBe(401);
				} finally {
					await stop();
				}
			},
		);
		it.each([
			["EACCES", 1],
			["EAGAIN", 3],
		] as const)(
			"limits %s locator reads without opening a vault",
			async (code, count) => {
				const restore = vi.spyOn(deviceStore, "restoreDeviceStore");
				const readSettings = vi.fn(async () => {
					throw Object.assign(Error(), { code });
				});
				vi.spyOn(deviceStore, "readOwnerLocator").mockImplementation(
					readSettings,
				);
				const stop = await startOwnerService(root, config, runtime, state);
				try {
					expect(readSettings).toHaveBeenCalledTimes(count);
					expect(restore).not.toHaveBeenCalled();
					expect(await read()).toBe(401);
				} finally {
					await stop();
				}
			},
		);
		it.each([1, 2])(
			"respects another provider after interrupted locator read %i",
			async (attempt) => {
				const restore = vi.spyOn(deviceStore, "restoreDeviceStore");
				const readSettings = vi.fn<typeof deviceStore.readOwnerLocator>(
					async () => ({ HOBO_SECRET_STORE: "other" }),
				);
				if (attempt === 2)
					readSettings.mockResolvedValueOnce({
						HOBO_SECRET_STORE: "bitwarden",
					});
				readSettings.mockRejectedValueOnce(
					Object.assign(Error(), { code: "EINTR" }),
				);
				vi.spyOn(deviceStore, "readOwnerLocator").mockImplementation(
					readSettings,
				);
				const stop = await startOwnerService(root, config, runtime, state);
				try {
					expect(readSettings).toHaveBeenCalledTimes(attempt + 1);
					expect(restore).not.toHaveBeenCalled();
					expect(await read()).toBe(401);
				} finally {
					await stop();
				}
			},
		);
		it("retries a busy saved selection on startup without a control connection", async () => {
			const restore = vi
				.spyOn(deviceStore, "restoreDeviceStore")
				.mockImplementationOnce(() => {
					throw Object.assign(Error("transient"), { code: "EAGAIN" });
				});
			const stop = await startOwnerService(root, config, runtime, state);
			try {
				expect(restore).toHaveBeenCalledTimes(2);
				expect(await read()).toBe(401);
			} finally {
				await stop();
			}
		});
		it("limits registered providers to the private form-capable connection across reconnects", async () => {
			const source = repoPath(import.meta.url, "apps/relay/");
			const project = createRelayProject(source, (target) =>
				symlinkSync(join(source, "node_modules"), target, "dir"),
			);
			vi.stubEnv("HOBO_HOME", root);
			const discover = vi.fn(async () => []);
			try {
				const cwd = await realpath(project);
				await writeFile(
					config,
					JSON.stringify({ ...binding, vercelProjectName: "hobo-ci" }),
				);
				await expect(
					startOwnerService(cwd, config, runtime, state, {
						projectDir: root,
						discover,
					}),
				).rejects.toThrow("Invalid host configuration");
				const stop = await startOwnerService(cwd, config, runtime, state, {
					projectDir: cwd,
					discover,
				});
				try {
					expect(await read()).toBe(401);
					expect(discover).not.toHaveBeenCalled();
					for (const capabilities of [
						{ elicitation: { form: {} } },
						{},
					] as const) {
						const sock = connect(join(runtime, "control.sock"));
						try {
							await once(sock, "connect");
							const replies = createInterface({ input: sock });
							const call = async (
								id: number,
								method: string,
								params: JsonObject,
							) => {
								sock.write(
									`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
								);
								const [data] = await once(replies, "line");
								expect(JSON.parse(data.toString())).toMatchObject({
									id,
									result: {},
								});
							};
							await call(1, "initialize", {
								protocolVersion: "2025-11-25",
								capabilities,
								clientInfo: { name: "test", version: "1" },
							});
							await call(2, "tools/call", {
								name: "can-deploy",
								arguments: { cwd },
							});
							expect(discover).toHaveBeenCalledTimes(1);
							expect(discover).toHaveBeenCalledWith(
								expect.objectContaining({
									project: "hobo-ci",
									operation: "check",
									environment: "production",
								}),
								expect.any(AbortSignal),
							);
						} finally {
							sock.end();
							await once(sock, "close");
						}
					}
				} finally {
					await stop();
				}
			} finally {
				await rm(project, { recursive: true, force: true });
			}
		});
		it("cancels pending provider discovery when a private client disconnects", async () => {
			const source = repoPath(import.meta.url, "apps/relay/");
			const project = createRelayProject(source, (target) =>
				symlinkSync(join(source, "node_modules"), target, "dir"),
			);
			vi.stubEnv("HOBO_HOME", root);
			const started = Promise.withResolvers<AbortSignal>();
			const release = Promise.withResolvers<void>();
			const discover: ProviderHost["discover"] = async (_, signal) => {
				started.resolve(signal);
				if (!signal.aborted)
					signal.addEventListener("abort", () => release.resolve(), {
						once: true,
					});
				else release.resolve();
				await release.promise;
				return [];
			};
			try {
				const cwd = await realpath(project);
				await writeFile(
					config,
					JSON.stringify({ ...binding, vercelProjectName: "hobo-ci" }),
				);
				const stop = await startOwnerService(cwd, config, runtime, state, {
					projectDir: cwd,
					discover,
				});
				const path = join(runtime, "control.sock");
				const sock = connect(path);
				try {
					await once(sock, "connect");
					const replies = createInterface({ input: sock });
					const initialize = JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-11-25",
							capabilities: { elicitation: { form: {} } },
							clientInfo: { name: "test", version: "1" },
						},
					});
					sock.write(`${initialize}\n`);
					await once(replies, "line");
					sock.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "can-deploy", arguments: { cwd } } })}\n`,
					);
					const signal = await started.promise;
					expect(signal.aborted).toBe(false);
					sock.end();
					await once(sock, "close");
					await vi.waitFor(() => expect(signal.aborted).toBe(true));
					const next = connect(path);
					try {
						await once(next, "connect");
						next.write(`${initialize}\n`);
						const [data] = await once(next, "data");
						expect(JSON.parse(data.toString())).toMatchObject({
							id: 1,
							result: { serverInfo: {} },
						});
					} finally {
						next.destroy();
					}
				} finally {
					release.resolve();
					sock.destroy();
					await stop();
				}
			} finally {
				await rm(project, { recursive: true, force: true });
			}
		});
		it("keeps MCP private and reconnectable with an unconfigured reader across restarts", async () => {
			const restore = vi.spyOn(deviceStore, "restoreDeviceStore");
			for (let i = 0; i < 2; i++) {
				restore.mockClear();
				const stop = await startOwnerService(root, config, runtime, state);
				try {
					const path = join(runtime, "control.sock");
					expect((await stat(path)).mode & 0o777).toBe(0o600);
					expect((await stat(join(runtime, "reader.sock"))).mode & 0o777).toBe(
						0o660,
					);
					for (let j = 0; j < 2; j++) {
						const sock = connect(path);
						try {
							await once(sock, "connect");
							sock.write(
								`${JSON.stringify({ jsonrpc: "2.0", id: j + 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } })}\n`,
							);
							const [data] = await once(sock, "data");
							expect(restore).toHaveBeenCalledTimes(j + 2);
							expect(JSON.parse(data.toString())).toMatchObject({
								id: j + 1,
								result: { serverInfo: {} },
							});
							await expect(
								stop.pair({
									origin: "https://private.example.com",
									announce: vi.fn(),
									port: 0,
									revision: "b".repeat(40),
								}),
							).rejects.toMatchObject({ code: "HOBO_OWNER_HOST_UNAVAILABLE" });
						} finally {
							sock.end();
							await once(sock, "close");
						}
						expect(await read(token(Math.floor(Date.now() / 1000) + 1))).toBe(
							503,
						);
					}
				} finally {
					await stop();
				}
			}
		});
	},
);
