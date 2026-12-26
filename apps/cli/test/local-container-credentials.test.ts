import { createHash } from "node:crypto";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { createFixtureSession, persistSession } from "@hobo/commands";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LocalDeploymentReceiptSchema } from "../src/_generated/composition_pb.js";
import * as containers from "../src/local-containers.js";
import type { startLocalDeployment } from "../src/local-deployment.js";
import { holdLocalDeployment } from "../src/project-ownership.js";
import { localContainerProject } from "./support/local-container-project.js";

const readyHost = {
	plan: { projectName: "hobo-sample", resources: [], blockers: [] },
	inventory: {
		platform: "linux/amd64",
		engineVersion: "29.0.0",
		freeDiskMib: 1,
		port: { number: 8080, available: true },
		firewall: { state: "enabled" as const, backend: "iptables" },
		outboundNetworks: [],
	},
};

const removals: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(removals.splice(0).map((remove) => remove()));
});

async function fixture(
	options: { accessSecret?: undefined; close?: () => Promise<void> } = {},
) {
	const installed = vi.fn(async () => false);
	const destination = vi
		.spyOn(containers, "inspectLocalDestination")
		.mockResolvedValue(readyHost);
	const start = vi.fn<typeof startLocalDeployment>(async (launch) => {
		await launch.rotateLocalContainerAccess?.();
		return {
			reused: false,
			receipt: create(LocalDeploymentReceiptSchema, {
				leaseId: "lease",
				bindleName: launch.bindleName,
				primaryUrl: `http://127.0.0.1:${launch.port}`,
			}),
		};
	});
	const app = await localContainerProject({
		image: `sha256:${"a".repeat(64)}`,
		port: 8080,
		start,
		...options,
		host: { installed, verifyImages: async () => undefined },
	});
	removals.push(app.remove);
	return { ...app, start, installed, destination };
}

describe.runIf(process.platform === "linux")(
	"local container credentials through hobo up",
	() => {
		it("keeps every generated key out of previews, results, progress and files", async () => {
			const app = await fixture();
			await expect(app.up("--what-if")).resolves.toMatchObject({ ok: true });
			expect(app.issued.size).toBe(0);
			await expect(app.up()).resolves.toMatchObject({ ok: true });
			app.installed.mockResolvedValue(true);
			await expect(
				app.up("--rotate-access", "--what-if"),
			).resolves.toMatchObject({
				message: expect.stringContaining("replace its access credential"),
			});
			expect(app.issued.size).toBe(2);
			const saved = new Map(app.values);
			app.start.mockRejectedValueOnce(new Error("They were left running"));
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				ok: false,
			});
			expect(app.values).toEqual(saved);
			app.start.mockImplementationOnce(async (launch) => {
				await launch.rotateLocalContainerAccess?.();
				throw new Error("Service web did not start.");
			});
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				status: "access_unapplied",
				code: "HOBO_LOCAL_ACCESS_UNAPPLIED",
				message: expect.stringMatching(/Service web did not start\.$/u),
				data: { entries: [app.accessEntry] },
			});
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				data: { rotatedEntry: app.accessEntry },
			});
			expect(app.start.mock.lastCall?.[0]).toMatchObject({
				localContainerAccess: "ACCESS",
				localContainerSecrets: { VAULT: saved.get(app.vaultEntry) },
			});
			expect(app.values.get(app.vaultEntry)).toBe(saved.get(app.vaultEntry));
			expect(app.values.get(app.accessEntry)).not.toBe(
				saved.get(app.accessEntry),
			);
			expect(app.issued.size).toBe(4);
			await expect(app.exposures()).resolves.toEqual([]);
		});

		it("keeps another account from replacing the access credential", async () => {
			const app = await fixture();
			const signIn = (subject: string) =>
				persistSession(app.projectDir, createFixtureSession({ subject }));
			await signIn("alice");
			await holdLocalDeployment(app.projectDir);
			await expect(app.up()).resolves.toMatchObject({ ok: true });
			app.installed.mockResolvedValue(true);
			app.start.mockClear();
			const saved = new Map(app.values);

			await signIn("bob");
			for (const args of [
				["--rotate-access"],
				["--rotate-access", "--what-if"],
			])
				await expect(app.up(...args)).resolves.toMatchObject({
					code: "HOBO_UP_DENIED",
				});
			expect(app.start).not.toHaveBeenCalled();
			expect(app.values).toEqual(saved);

			await signIn("alice");
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				data: { rotatedEntry: app.accessEntry },
			});
		});

		it("separates an unfinished setup from an installation that needs a restore", async () => {
			const app = await fixture();
			app.start.mockRejectedValueOnce(new Error("Service web did not start"));
			await expect(app.up()).resolves.toMatchObject({
				code: "HOBO_UP_FAILED",
			});
			const saved = new Map(app.values);
			app.output.length = 0;
			await expect(app.up()).resolves.toMatchObject({ ok: true });
			expect(app.output.join("\n")).toContain("Continuing setup");
			expect(app.values).toEqual(saved);
			app.start.mockClear();
			app.installed.mockResolvedValue(true);
			app.values.delete(app.accessEntry);
			await expect(app.up()).resolves.toMatchObject({
				status: "access_missing",
				code: "HOBO_LOCAL_ACCESS_MISSING",
				data: { entries: [app.accessEntry] },
			});
			app.values.delete(app.vaultEntry);
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				status: "restore_required",
				code: "HOBO_LOCAL_RESTORE_REQUIRED",
				data: { entries: [app.vaultEntry] },
			});
			expect(app.values.size).toBe(0);
			expect(app.start).not.toHaveBeenCalled();
			await expect(app.exposures()).resolves.toEqual([]);
		});

		it("starts nothing after an unconfirmed sign-out and reports one that follows a rotation or refusal", async () => {
			const close = vi.fn(async () => undefined);
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			onTestFinished(() => stderr.mockRestore());
			const app = await fixture({ close });
			const warning = "access token was not revoked";
			close.mockRejectedValueOnce(new Error(warning));
			await expect(app.up()).resolves.toMatchObject({
				ok: false,
				message: expect.stringContaining(`nothing was started. ${warning}`),
				data: { warning },
			});
			expect(app.start).not.toHaveBeenCalled();
			await expect(app.up()).resolves.toMatchObject({
				ok: true,
				data: { continuingSetup: true },
			});
			app.installed.mockResolvedValue(true);
			close.mockRejectedValueOnce(new Error(warning));
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				ok: true,
				data: { warning, rotatedEntry: app.accessEntry },
			});
			app.start.mockRejectedValueOnce(new Error("quarantined"));
			close.mockRejectedValueOnce(new Error(warning));
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				message: "hobo up: quarantined",
				data: { warning },
			});
			app.values.delete(app.vaultEntry);
			close.mockRejectedValueOnce(new Error(warning));
			await expect(app.up()).resolves.toMatchObject({
				status: "restore_required",
				data: { warning },
			});
			expect(stderr).toHaveBeenCalledTimes(4);
		});

		it("replaces no credential on a host that is not ready", async () => {
			const app = await fixture();
			await app.up();
			const saved = new Map(app.values);
			app.start.mockClear();
			app.destination.mockResolvedValue({
				...readyHost,
				plan: {
					...readyHost.plan,
					blockers: [{ id: "port-in-use", instruction: "Free port 8080." }],
				},
			});
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				code: "HOBO_LOCAL_DESTINATION_BLOCKED",
				remediation: ["Free port 8080."],
			});
			const id = createHash("sha256").update(app.projectDir).digest("hex");
			for (const [suffix, status] of [
				["restoring", "restore_unfinished"],
				["removing", "removal_unfinished"],
			]) {
				const marker = join(
					app.hoboHome,
					"local-containers",
					`${id}.${suffix}`,
				);
				await writeFile(marker, "");
				await expect(app.up()).resolves.toMatchObject({ status });
				await rm(marker);
			}
			expect(app.values).toEqual(saved);
			expect(app.start).not.toHaveBeenCalled();
		});

		it("refuses to rotate for a remote target, an unnamed credential or a changed approval", async () => {
			const refused = { code: "HOBO_ACCESS_ROTATION_UNAVAILABLE" };
			const app = await fixture();
			await expect(
				app.up("--rotate-access", "--broker", "https://broker.example"),
			).resolves.toMatchObject(refused);
			const unnamed = await fixture({ accessSecret: undefined });
			await expect(unnamed.up("--rotate-access")).resolves.toMatchObject(
				refused,
			);
			await appendFile(join(app.projectDir, "local.compose.json"), "\n");
			await expect(
				app.up("--rotate-access", "--what-if"),
			).resolves.toMatchObject(refused);
			await expect(app.up("--rotate-access")).resolves.toMatchObject({
				code: "HOBO_LOCAL_DESTINATION_BLOCKED",
			});
			expect(app.issued.size + unnamed.issued.size).toBe(0);
			expect(app.start).not.toHaveBeenCalled();
		});
	},
);
