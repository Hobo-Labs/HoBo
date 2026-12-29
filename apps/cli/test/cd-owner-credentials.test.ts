import type { OwnerStore } from "@hobo/ci-cli";
import {
	createMemorySecretsPort,
	type SecretsAccessResult,
} from "@hobo/identity-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDefaultCdHost } from "../src/cd-delivery-command.js";
import { lazyOwnerCredentials } from "../src/cd-owner-credentials.js";
import { createCdOwnerSessions } from "../src/cd-release-session.js";
import {
	createOwnerStoreSessions,
	OwnerCredentialUnavailable,
	type OwnerRelayFolder,
} from "../src/owner-store-session.js";

const CWD = "/synthetic/project";
const ARGO = "owner://ARGO_CD_TOKEN";
const GIT = "github-app://acme/deploy";
const denied = (code: string): SecretsAccessResult => ({
	status: "denied",
	reason: "synthetic",
	code,
});

function holding(
	access: (name: string) => Promise<SecretsAccessResult>,
	signOut = vi.fn(async () => ({ signedOut: true }) as const),
) {
	return {
		id: "infisical",
		port: { ...createMemorySecretsPort({ id: "store:synthetic" }), access },
		reference: (name: string) => name,
		signOut,
	} as const;
}

function sessionsOver(
	opened: OwnerStore["opened"],
	relayFolder?: OwnerRelayFolder,
) {
	return createOwnerStoreSessions({
		signIn: async () => ({
			kind: "owner",
			owner: {
				id: "infisical",
				chosen: true,
				missing: [],
				handOffSignIn: undefined,
				opened,
				infisicalFolder: undefined,
				unopened: undefined,
				stage: async () => {
					throw new Error("the session never stages a page");
				},
			},
		}),
		...(relayFolder && { relayFolder }),
	});
}

const reasonOf = (promise: Promise<unknown>) =>
	promise.then(
		() => "resolved",
		(error) =>
			error instanceof OwnerCredentialUnavailable ? error.reason : error,
	);

describe("owner credentials of a CD host", () => {
	it.each([
		["an absent entry", async () => denied("secret-not-found"), "not-in-store"],
		[
			"a store that refuses the read",
			async () => denied("infisical-unavailable"),
			"store-unavailable",
		],
		[
			"a store that does not answer",
			async () => {
				throw new Error("ECONNRESET");
			},
			"store-unavailable",
		],
	] as const)("tells %s apart", async (_case, access, reason) => {
		const { credentials, close } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{ sessions: sessionsOver(holding(access)) },
		);
		expect(await reasonOf(credentials.resolve(ARGO, "test"))).toBe(reason);
		await close();
	});

	it("reports a relay folder that does not open as an outage, and signs an opened one out", async () => {
		const store = holding(async () => denied("secret-not-found"));
		const relay = holding(async () => denied("secret-not-found"));
		for (const [folder, reason] of [
			[
				async () => {
					throw new Error("ECONNRESET");
				},
				"store-unavailable",
			],
			[async () => relay, "github-app-missing"],
		] as const) {
			const { credentials, close } = lazyOwnerCredentials(
				{ cwd: CWD, env: {} },
				{ sessions: sessionsOver(store, folder) },
			);
			expect(await reasonOf(credentials.resolve(GIT, "test"))).toBe(reason);
			await close();
		}
		expect(relay.signOut).toHaveBeenCalledOnce();
	});

	it("reuses an installation token for one minute, and never a stored entry", async () => {
		let time = 0;
		const read: string[] = [];
		const { credentials } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{
				now: () => time,
				sessions: {
					establish: async () => ({
						status: "established",
						store: "Infisical",
					}),
					status: () => ({ established: true }),
					credentials: () => ({
						resolve: async (ref) => {
							read.push(ref);
							return { token: `${read.length}` };
						},
					}),
					close: async () => {},
				},
			},
		);
		for (const [at, ref, token] of [
			[0, GIT, "1"],
			[59_999, GIT, "1"],
			[60_000, GIT, "2"],
			[60_000, ARGO, "3"],
			[60_000, ARGO, "4"],
		] as const) {
			time = at;
			expect((await credentials.resolve(ref, "test")).token).toBe(token);
		}
	});

	it("refuses an unsupported locator without opening the store", async () => {
		const sessions = sessionsOver(holding(async () => denied("x")));
		const establish = vi.spyOn(sessions, "establish");
		const { credentials } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{ sessions },
		);
		expect(await reasonOf(credentials.resolve("vault://argo", "test"))).toBe(
			"unsupported-ref",
		);
		expect(establish).not.toHaveBeenCalled();
	});

	it("warns, and never throws, when the store does not confirm the sign-out", async () => {
		const { credentials, close } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{
				sessions: sessionsOver({
					...holding(async () => denied("secret-not-found")),
					signOut: async () => ({ signedOut: false, code: "unavailable" }),
				}),
			},
		);
		await reasonOf(credentials.resolve(ARGO, "test"));
		const lines: string[] = [];
		await close((line) => lines.push(line));
		expect(lines).toEqual([expect.stringContaining("was not revoked")]);
	});

	it("reads a relay folder that Infisical does not open as an outage", async () => {
		const store = holding(async () => denied("secret-not-found"));
		const sessions = createCdOwnerSessions(
			{ cwd: CWD, env: {} },
			async (family) => ({
				id: "infisical",
				chosen: true,
				missing: [],
				handOffSignIn: undefined,
				opened: family === "cd" ? store : undefined,
				infisicalFolder: undefined,
				unopened: { message: "synthetic outage", remediation: [] },
				stage: async () => {
					throw new Error("the session never stages a page");
				},
			}),
		);
		const { credentials, close } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{ sessions },
		);
		expect(await reasonOf(credentials.resolve(GIT, "test"))).toBe(
			"store-unavailable",
		);
		await close();
	});

	it.each([
		["refuses", async () => ({ ok: false, reasons: [] }) as const],
		[
			"throws",
			async () => {
				throw new Error("runtime failed");
			},
		],
	])(
		"closes the session of a CD command whose runtime %s",
		async (_case, openRuntime) => {
			const owners = await import("../src/cd-owner-credentials.js");
			const runtimes = await import("../src/cd-runtime.js");
			const close = vi.fn(async () => {});
			const opened = vi
				.spyOn(owners, "lazyOwnerCredentials")
				.mockReturnValue({ credentials: { resolve: async () => ({}) }, close });
			vi.spyOn(runtimes, "openCdRuntime").mockImplementation(openRuntime);
			onTestFinished(() => void vi.restoreAllMocks());
			const input = { env: {}, cwd: CWD, home: CWD, simulate: true };
			await openDefaultCdHost(input).catch(() => undefined);
			expect(close).toHaveBeenCalledOnce();
			await openDefaultCdHost({
				...input,
				credentials: { resolve: async () => ({}) },
			}).catch(() => undefined);
			expect(opened).toHaveBeenCalledOnce();
		},
	);

	it("waits ten seconds before it signs in again after a failed sign-in", async () => {
		let time = 0;
		const sessions = sessionsOver(undefined);
		const establish = vi.spyOn(sessions, "establish");
		const { credentials } = lazyOwnerCredentials(
			{ cwd: CWD, env: {} },
			{ now: () => time, sessions },
		);
		for (const [at, attempts] of [
			[0, 1],
			[9_999, 1],
			[10_000, 2],
		] as const) {
			time = at;
			expect(await reasonOf(credentials.resolve(ARGO, "test"))).toBe(
				"no-session",
			);
			expect(establish).toHaveBeenCalledTimes(attempts);
		}
	});
});
