import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OpenedSecretStore, VERCEL_DEPLOY_ENTRIES } from "@hobo/ci-cli";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { InfisicalError } from "@hobo/secrets-infisical";
import { expect, it, onTestFinished, vi } from "vitest";
import { readOwnerSession } from "../src/owner-device-failure.js";
import { runOwnerDevice } from "../src/owner-device-operations.js";
import {
	createVercelSetupStore,
	RelayWriteRefused,
} from "../src/owner-relay-store.js";
import { ownerWriteGuard } from "../src/owner-write-guard.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

const key = VERCEL_DEPLOY_ENTRIES.token;
const current = "fixture-current";
const stale = "fixture-stale";

it
	.runIf(supportsOwnerGuard())
	.each([
		"ownership",
		"conflict",
		"read",
		"cancel",
		"refuse-create",
		"refuse-update",
		"refuse-readback",
		"cancel-dispatch",
		"unknown-refusal",
		"other-provider",
		"stale-then-current",
		"stale-unconfirmed",
		"different-value",
		"different-revision",
		"dispatched",
		"readback",
		"unchanged",
		"lost-race",
		"post-verify",
		"delayed",
		"create-version",
	] as const)(
	"distinguishes a refused save from an uncertain write with the durable guard: %s",
	async (mode) => {
		const home = await realpath(
			await mkdtemp(join(tmpdir(), "hobo-relay-guard-")),
		);
		const cwd = join(home, "project");
		await mkdir(cwd);
		vi.stubEnv("XDG_STATE_HOME", join(home, "state"));
		onTestFinished(async () => {
			vi.unstubAllEnvs();
			await rm(home, { recursive: true, force: true });
		});
		const guard = () => ownerWriteGuard(`ci\u0000${cwd}`, cwd);
		const port = createMemorySecretsPort();
		const creating =
			mode === "lost-race" ||
			mode === "create-version" ||
			mode === "refuse-create";
		if (!creating) await port.put(key, mode === "unchanged" ? current : stale);
		const load = port.access.bind(port);
		const save = port.put.bind(port);
		const put = vi.spyOn(port, "put");
		const controller = new AbortController();
		const opened: OpenedSecretStore = {
			id: "bitwarden",
			port,
			reference: (name) => `owner://${name}`,
			withWriteLock: (action) => guard().run(action, () => false),
			async withPreparedWriteLock(prepare, write) {
				const prepared = await prepare();
				if (prepared.kind === "completed") return prepared.result;
				return guard().run(
					() => write(prepared.value),
					() => false,
				);
			},
		};
		const store = createVercelSetupStore(opened, () => {});
		const before = guard().currentPreparationSnapshot(
			guard().currentSelection().generation,
		);
		if (mode === "ownership")
			port.proveWritable = async () => {
				throw new BitwardenError("check", "ownership-unproven", "private");
			};
		if (mode === "read")
			vi.spyOn(port, "access").mockRejectedValueOnce(Error("private"));
		if (mode === "conflict" || mode === "cancel")
			vi.spyOn(port, "access")
				.mockImplementationOnce(load)
				.mockImplementationOnce(async (name) => {
					if (mode === "conflict") await save(key, "changed");
					else controller.abort();
					return load(name);
				});
		if (mode === "dispatched") put.mockRejectedValueOnce(Error("unconfirmed"));
		const refusal = new BitwardenError(
			"update",
			"ownership-unproven",
			"private",
		);
		const invalid = new BitwardenError("create", "invalid-input", "private");
		if (mode === "refuse-create")
			vi.spyOn(port, "createOnly").mockRejectedValueOnce(invalid);
		if (mode === "refuse-update") put.mockRejectedValueOnce(refusal);
		if (mode === "refuse-readback")
			vi.spyOn(port, "access")
				.mockImplementationOnce(load)
				.mockImplementationOnce(load)
				.mockRejectedValueOnce(refusal);
		if (mode === "cancel-dispatch")
			put.mockImplementationOnce(async () => {
				controller.abort();
				throw refusal;
			});
		if (mode === "unknown-refusal")
			put.mockRejectedValueOnce(
				Object.assign(Error("private"), { code: refusal.code }),
			);
		if (mode === "other-provider")
			put.mockRejectedValueOnce(
				new InfisicalError("update", "ownership-unproven", {
					detail: "private",
				}),
			);
		if (
			mode === "stale-then-current" ||
			mode === "stale-unconfirmed" ||
			mode === "different-value" ||
			mode === "different-revision"
		) {
			const prior = await load(key);
			if (prior.status !== "ok") throw Error("Missing prior revision");
			const reads = vi
				.spyOn(port, "access")
				.mockImplementationOnce(load)
				.mockImplementationOnce(load);
			if (mode === "different-value")
				reads.mockResolvedValueOnce({ ...prior, material: "changed" });
			else if (mode === "different-revision")
				reads.mockResolvedValueOnce({ ...prior, versionId: "changed" });
			else {
				reads
					.mockImplementationOnce(() => load("not-visible-yet"))
					.mockResolvedValueOnce(prior);
				if (mode === "stale-unconfirmed") reads.mockResolvedValueOnce(prior);
			}
		}
		if (mode === "readback")
			put.mockImplementationOnce(async (name, value) => {
				const saved = await save(name, value);
				await save(name, "changed");
				return saved;
			});
		if (mode === "lost-race" || mode === "create-version")
			vi.spyOn(port, "createOnly").mockImplementationOnce(
				async (name, value) => {
					if (mode === "lost-race") {
						await save(name, "other");
						return { created: false };
					}
					await save(name, value);
					return { created: true, versionId: "unexpected-revision" };
				},
			);
		if (mode === "post-verify" || mode === "delayed") {
			const access = vi
				.spyOn(port, "access")
				.mockImplementationOnce(load)
				.mockImplementationOnce(load);
			if (mode === "post-verify")
				access
					.mockImplementationOnce(load)
					.mockRejectedValueOnce(Error("private"));
			else access.mockImplementationOnce(() => load("not-visible-yet"));
		}
		const outcome = store.deposit(
			new Map([[key, current]]),
			controller.signal,
			creating ? undefined : new Map([[key, stale]]),
		);
		if (mode === "refuse-create" || mode === "refuse-update") {
			if (creating) {
				await expect(outcome).rejects.toBeInstanceOf(RelayWriteRefused);
				await expect(outcome).rejects.toThrow(
					/^The relay store could not be verified\.$/,
				);
				expect(port.createOnly).toHaveBeenCalledOnce();
				expect(put).not.toHaveBeenCalled();
			} else {
				await expect(outcome).rejects.toBe(refusal);
				expect(put).toHaveBeenCalledOnce();
			}
			guard().assertClear();
			expect(await store.read(key)).toBe(creating ? undefined : stale);
			return;
		}
		if (
			mode === "post-verify" ||
			mode === "delayed" ||
			mode === "lost-race" ||
			mode === "stale-then-current"
		) {
			if (mode === "delayed" || mode === "stale-then-current") await outcome;
			else
				await expect(outcome).rejects.toThrow(
					"The relay store could not be verified.",
				);
			guard().assertClear();
			if (mode === "stale-then-current")
				expect(port.access).toHaveBeenCalledTimes(6);
			expect(await store.read(key)).toBe(
				mode === "lost-race" ? "other" : current,
			);
			if (mode === "lost-race") {
				expect(port.createOnly).toHaveBeenCalledOnce();
				expect(put).not.toHaveBeenCalled();
			} else {
				await store.deposit(new Map([[key, current]]), controller.signal);
				expect(put).toHaveBeenCalledOnce();
			}
			return;
		}
		const unconfirmed =
			mode === "dispatched" ||
			mode === "readback" ||
			mode === "refuse-readback" ||
			mode === "cancel-dispatch" ||
			mode === "other-provider" ||
			mode === "stale-unconfirmed" ||
			mode === "different-value" ||
			mode === "different-revision" ||
			mode === "unknown-refusal";
		if (mode === "unchanged") await outcome;
		else if (unconfirmed || mode === "create-version")
			await expect(outcome).rejects.toMatchObject({
				code: "HOBO_OWNER_STORE_RECEIPT_MISSING",
			});
		else await expect(outcome).rejects.toThrow();
		if (mode === "create-version") {
			expect(port.createOnly).toHaveBeenCalledOnce();
			expect(() => guard().assertClear()).toThrow(/uncertain outcome/u);
		} else if (unconfirmed) {
			expect(put).toHaveBeenCalledOnce();
			if (mode === "stale-unconfirmed")
				expect(port.access).toHaveBeenCalledTimes(5);
			if (mode === "different-value" || mode === "different-revision")
				expect(port.access).toHaveBeenCalledTimes(3);
			expect(() => guard().assertClear()).toThrow(/uncertain outcome/u);
			const announce = vi.fn(),
				report = vi.fn();
			await expect(
				runOwnerDevice({
					cwd,
					origin: "https://owner.example.test",
					revision: "a".repeat(40),
					port: 0,
					announce,
					report,
					storePolicy: "reuse-only",
				}),
			).rejects.toMatchObject({ code: "HOBO_OWNER_STORE_RECEIPT_MISSING" });
			expect(report).toHaveBeenCalledWith(
				"refused",
				"HOBO_OWNER_STORE_RECEIPT_MISSING",
			);
			if (mode === "dispatched") {
				const discover = vi.fn(async () => []);
				await expect(
					runOwnerDevice({
						cwd,
						origin: "https://owner.example.test",
						revision: "a".repeat(40),
						port: 0,
						announce,
						storePolicy: "reuse-only",
						recoveryReader: {
							providers: {
								isIsolated: async () => true,
								projectDir: join(cwd, "other"),
								discover,
							},
							binding: {
								kind: "bitwarden-oidc",
								environment: "production",
								endpoint: "https://example.test",
								vercelTeamSlug: "example",
								vercelTeamId: "team_example",
								vercelProjectId: "prj_example",
								vercelProjectName: "hobo-ci",
							},
						},
					}),
				).rejects.toMatchObject({ code: "HOBO_OWNER_SCOPE_REFUSED" });
				expect(discover).not.toHaveBeenCalled();
			}
			expect(announce).not.toHaveBeenCalled();
			expect(put).toHaveBeenCalledOnce();
			expect(() => guard().assertClear()).toThrow(/uncertain outcome/u);
		} else {
			expect(put).not.toHaveBeenCalled();
			guard().assertClear();
			if (mode !== "conflict" && mode !== "cancel")
				expect(
					guard().currentPreparationSnapshot(
						guard().currentSelection().generation,
					),
				).toEqual(before);
		}
	},
);

it.runIf(supportsOwnerGuard())(
	"resumes a read once the original writer completes without reissuing the write",
	async () => {
		const home = await realpath(
			await mkdtemp(join(tmpdir(), "hobo-writer-finishes-")),
		);
		const cwd = join(home, "project");
		await mkdir(cwd);
		vi.stubEnv("XDG_STATE_HOME", join(home, "state"));
		onTestFinished(async () => {
			vi.unstubAllEnvs();
			await rm(home, { recursive: true, force: true });
		});
		const guard = () => ownerWriteGuard(`ci\u0000${cwd}`, cwd);
		const read = vi.fn(() => {
			guard().assertClear();
			return "verified";
		});
		let result: Promise<string> | undefined;
		const write = vi.fn(async () => {
			result = readOwnerSession(read, new AbortController().signal);
		});
		await guard().run(write, () => false);
		expect(await result).toBe("verified");
		expect(write).toHaveBeenCalledOnce();
		expect(read).toHaveBeenCalledTimes(2);
	},
);
