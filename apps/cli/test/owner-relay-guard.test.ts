import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OpenedSecretStore, VERCEL_DEPLOY_ENTRIES } from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { expect, it, onTestFinished, vi } from "vitest";
import { readOwnerSession } from "../src/owner-device-failure.js";
import { runOwnerDevice } from "../src/owner-device-operations.js";
import { createVercelSetupStore } from "../src/owner-relay-store.js";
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
		"dispatched",
		"readback",
		"unchanged",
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
		await port.put(key, mode === "unchanged" ? current : stale);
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
		if (mode === "readback")
			put.mockImplementationOnce(async (name, value) => {
				const saved = await save(name, value);
				await save(name, "changed");
				return saved;
			});
		const outcome = store.deposit(
			new Map([[key, current]]),
			controller.signal,
			new Map([[key, stale]]),
		);
		if (mode === "unchanged") await outcome;
		else if (mode === "dispatched" || mode === "readback")
			await expect(outcome).rejects.toMatchObject({
				code: "HOBO_OWNER_STORE_RECEIPT_MISSING",
			});
		else await expect(outcome).rejects.toThrow();
		if (mode === "dispatched" || mode === "readback") {
			expect(put).toHaveBeenCalledOnce();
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
