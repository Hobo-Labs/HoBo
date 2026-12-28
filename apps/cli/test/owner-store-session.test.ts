import {
	type OwnerStore,
	OwnerStoreOperationUncertainError,
	type StoreSignOut,
} from "@hobo/ci-cli";
import {
	HOSTINGER_WEB_HOSTING_PRODUCT_ID,
	hostingerResolverRegistry,
} from "@hobo/cloud-hostinger";
import {
	createTrustedVault,
	parseResolveOutcome,
	parseResolveRequest,
	type TransportRequest,
	type TransportResponse,
} from "@hobo/core";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import { SECRET_STORE_BINDING_ENTRY } from "@hobo/secrets-claim-adapters";
import { describe, expect, it, vi } from "vitest";

import { createCdDeliveryCommand } from "../src/cd-delivery-command.js";
import { createDoctorCommand } from "../src/doctor-command.js";
import {
	createOwnerStoreSessions,
	OwnerCredentialUnavailable,
	type OwnerSignIn,
	OwnerStoreSignOutUnconfirmed,
	ownerChannelSignIn,
	withRelaySession,
} from "../src/owner-store-session.js";

const PRIVATE_PROJECT = "synthetic-private-project-id";
const HOSTINGER_TOKEN = "synthetic-hostinger-owner-token-0123456789";
const STORE_SIGN_IN = "synthetic-store-sign-in-token";
const CWD = "/synthetic/project";

function ownerStoreFor(input: {
	readonly chosen: boolean;
	readonly id?: OwnerStore["id"];
	readonly port?: SecretsPort;
	readonly signOut?: () => Promise<StoreSignOut>;
}): OwnerStore {
	const id = input.id ?? "infisical";
	return {
		id,
		chosen: input.chosen,
		missing: [],
		handOffSignIn: undefined,
		opened:
			input.port === undefined
				? undefined
				: {
						id,
						port: input.port,
						reference: (name) =>
							`infisical://${PRIVATE_PROJECT}/prod/hobo-cd/${name}`,
						...(input.signOut === undefined
							? undefined
							: { signOut: input.signOut }),
					},
		infisicalFolder: undefined,
		unopened: undefined,
		stage: async () => {
			throw new Error("the session never stages a page");
		},
	};
}

async function storeHolding(entries: Readonly<Record<string, string>>) {
	const port = createMemorySecretsPort({ id: `store:${PRIVATE_PROJECT}` });
	for (const [name, value] of Object.entries(entries))
		await port.put(name, value);
	return port;
}

function signedIn(owner: OwnerStore): OwnerSignIn {
	return async ({ vault }) => {
		vault.put("INFISICAL_TOKEN", STORE_SIGN_IN);
		return { kind: "owner", owner };
	};
}

describe("owner store session", () => {
	it("withholds access while another save is unconfirmed and reuses the original session when clear", async () => {
		const port = await storeHolding({});
		const signIn = vi.fn(
			signedIn(ownerStoreFor({ chosen: true, id: "bitwarden", port })),
		);
		let pending = false;
		const sessions = createOwnerStoreSessions({
			signIn,
			assertCurrent: () => {
				if (pending) throw new OwnerStoreOperationUncertainError();
			},
		});
		try {
			await sessions.establish(CWD, "ci");
			const original = sessions.relaySetup?.(CWD);
			expect(original).toBeDefined();
			pending = true;
			expect(sessions.status(CWD, "ci").established).toBe(false);
			expect(() => sessions.relaySetup?.(CWD)).toThrow(
				OwnerStoreOperationUncertainError,
			);
			await expect(
				original?.read("HOBO_CI_GITHUB_APP_ID"),
			).rejects.toMatchObject({ code: "HOBO_OWNER_STORE_RECEIPT_MISSING" });
			pending = false;
			expect(sessions.status(CWD, "ci")).toMatchObject({
				established: true,
				store: "Bitwarden",
			});
			expect(signIn).toHaveBeenCalledOnce();
		} finally {
			await sessions.close();
		}
	});

	it("restricts projection reads to the original CI session, binding and runtime keys", async () => {
		const bitwarden = {
			kind: "bitwarden-oidc",
			endpoint: "https://projection.example.test",
			vercelTeamId: "team_hobo",
			vercelTeamSlug: "hobo-labs",
			vercelProjectId: "prj_relay",
			vercelProjectName: "hobo-ci",
			environment: "production",
		} as const;

		const config = { HOBO_CI_PUBLIC_URL: "https://hobo-ci.vercel.app" };
		const text = JSON.stringify(bitwarden);
		const port = await storeHolding({
			VERCEL_TOKEN: STORE_SIGN_IN,
		});
		let getConfig: () => Promise<Readonly<Record<string, string>>> =
			async () => ({});
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: true, id: "bitwarden", port })),
			bitwardenBinding: {
				cwd: CWD,
				binding: bitwarden,
				productionOrigin: config.HOBO_CI_PUBLIC_URL,
			},
			async pinBitwardenDeployment(_binding, _id, _phase, read) {
				getConfig = read;
			},
		});
		await sessions.establish(CWD, "ci");
		const entries = sessions.entries(CWD, "ci");
		expect(sessions.entries(CWD, "cd").pinBitwardenDeployment).toBeUndefined();
		expect(
			sessions.entries("/other", "ci").pinBitwardenDeployment,
		).toBeUndefined();
		expect(await entries.read(SECRET_STORE_BINDING_ENTRY)).toBe(text);
		expect((await port.access(SECRET_STORE_BINDING_ENTRY)).status).toBe(
			"denied",
		);
		vi.spyOn(port, "access").mockRejectedValueOnce(
			Object.assign(new Error("connection dropped"), { code: "ECONNRESET" }),
		);
		expect(await entries.readBitwardenRelay?.()).toEqual(config);
		expect((await port.access("HOBO_CI_PUBLIC_URL")).status).toBe("denied");
		await entries.pinBitwardenDeployment?.(bitwarden, "dpl_staged", "stage");
		expect(await getConfig()).toEqual(config);
		await port.put("HOBO_CI_PUBLIC_URL", "https://other.example.test");
		expect(await entries.readBitwardenRelay?.()).toEqual({
			HOBO_CI_PUBLIC_URL: "https://other.example.test",
		});
		await expect(getConfig()).rejects.toThrow(OwnerCredentialUnavailable);
		await port.put("HOBO_CI_PUBLIC_URL", config.HOBO_CI_PUBLIC_URL);
		expect(await getConfig()).toEqual(config);
		await port.put(
			SECRET_STORE_BINDING_ENTRY,
			JSON.stringify({ ...bitwarden, vercelProjectId: "prj_other" }),
		);
		await expect(getConfig()).rejects.toThrow(OwnerCredentialUnavailable);
		await port.put(SECRET_STORE_BINDING_ENTRY, text);
		sessions.invalidate?.(CWD, "ci");
		await sessions.establish(CWD, "ci");
		await expect(getConfig()).rejects.toThrow(OwnerCredentialUnavailable);
		await sessions.close();
	});

	it("returns nothing from a session that was replaced during any step of an operation", async () => {
		const binding = {
			kind: "bitwarden-oidc",
			endpoint: "https://projection.example.test",
			vercelTeamId: "team_hobo",
			vercelTeamSlug: "hobo-labs",
			vercelProjectId: "prj_relay",
			vercelProjectName: "hobo-ci",
			environment: "production",
		} as const;
		type Entries = ReturnType<
			ReturnType<typeof createOwnerStoreSessions>["entries"]
		>;
		type Sessions = ReturnType<typeof createOwnerStoreSessions>;
		const operations = {
			read: (entries: Entries) => entries.read("HOSTINGER_API_TOKEN"),
			"read binding": (entries: Entries) =>
				entries.read(SECRET_STORE_BINDING_ENTRY),
			write: (entries: Entries) =>
				entries.write("HOSTINGER_API_TOKEN", HOSTINGER_TOKEN),
			relay: async (entries: Entries) => entries.readBitwardenRelay?.(),
			pin: async (entries: Entries) =>
				entries.pinBitwardenDeployment?.(binding, "dpl_staged", "stage"),
			resolve: (_entries: Entries, sessions: Sessions) =>
				sessions
					.credentials(CWD, "ci")
					.resolve("owner://HOSTINGER_API_TOKEN", { tenant: "t" } as never),
		};
		for (const [name, operate] of Object.entries(operations)) {
			let steps = 0;
			let replaceAt = 0;
			const pins: string[] = [];
			const stored = await storeHolding({
				HOSTINGER_API_TOKEN: HOSTINGER_TOKEN,
			});
			const step = () => {
				steps += 1;
				if (steps === replaceAt) sessions.invalidate?.(CWD, "ci");
			};
			const port: SecretsPort = {
				...stored,
				async access(entry) {
					step();
					return stored.access(entry);
				},
				async put(entry, value) {
					step();
					return stored.put(entry, value);
				},
			};
			const sessions = createOwnerStoreSessions({
				signIn: signedIn(
					ownerStoreFor({ chosen: true, id: "bitwarden", port }),
				),
				bitwardenBinding: { cwd: CWD, binding },
				async pinBitwardenDeployment(_binding, _id, phase, read) {
					pins.push(phase);
					step();
					if (phase !== "revoke") await read();
				},
			});
			await sessions.establish(CWD, "ci");
			await operate(sessions.entries(CWD, "ci"), sessions);
			const total = steps;
			expect(total, name).toBeGreaterThan(0);
			for (replaceAt = 1; replaceAt <= total; replaceAt += 1) {
				await sessions.establish(CWD, "ci");
				const entries = sessions.entries(CWD, "ci");
				steps = 0;
				pins.length = 0;
				await expect(
					operate(entries, sessions),
					`${name} at step ${replaceAt} of ${total}`,
				).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
			}
			if (name === "pin") expect(pins).toEqual(["stage", "revoke"]);
			await sessions.close();
		}
	});

	it("opens the requested CI or CD family folder during owner sign-in", async () => {
		const folders: string[] = [];
		const port = await storeHolding({});
		const signIn = ownerChannelSignIn({
			env: {},
			owner: {
				openUrl: async () => undefined,
				captureSecret: async () => undefined,
				holds: () => false,
				storeSettings: {
					read: async () => ({
						HOBO_SECRET_STORE: "infisical",
						INFISICAL_PROJECT_ID: PRIVATE_PROJECT,
					}),
					write: async () => undefined,
				},
			},
			deps: {
				openStore: async (_id, coordinates) => {
					folders.push(coordinates.INFISICAL_SECRET_PATH ?? "");
					return {
						ok: true,
						store: { id: "infisical", port, reference: (name) => name },
					};
				},
			},
		});
		for (const family of ["ci", "cd"] as const) {
			const vault = createTrustedVault();
			vault.put("INFISICAL_TOKEN", STORE_SIGN_IN);
			const result = await signIn({ cwd: CWD, vault, family });
			expect(result.kind).toBe("owner");
		}
		expect(folders).toEqual(["/hobo-ci-relay", "/hobo-cd"]);
	});

	it("keeps CI and CD sessions separate for the same project", async () => {
		const ci = await storeHolding({ HOSTINGER_API_TOKEN: "ci-token" });
		const cd = await storeHolding({ HOSTINGER_API_TOKEN: "cd-token" });
		const sessions = createOwnerStoreSessions({
			signIn: async ({ family }) => ({
				kind: "owner",
				owner: ownerStoreFor({ chosen: true, port: family === "ci" ? ci : cd }),
			}),
		});
		await sessions.establish(CWD, "cd");
		await sessions.establish(CWD, "ci");
		expect(
			await sessions
				.credentials(CWD, "cd")
				.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).toEqual({ token: "cd-token" });
		expect(
			await sessions
				.credentials(CWD, "ci")
				.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).toEqual({ token: "ci-token" });
		sessions.invalidate?.(CWD, "ci");
		expect(sessions.status(CWD, "ci").established).toBe(false);
		expect(sessions.status(CWD, "cd").established).toBe(true);
		const withRelay = withRelaySession(sessions, {
			held: () => ({
				expiresAt: 1000,
				credentials: { resolve: async () => ({ token: "relay-token" }) },
			}),
			now: () => 0,
		});
		await expect(
			withRelay
				.credentials(CWD, "ci")
				.resolve("owner://HOBO_CD_VERCEL_TOKEN", "vercel.deploy:hobo-ci-relay"),
		).rejects.toMatchObject({ reason: "no-session" });
		expect(
			await withRelay
				.credentials(CWD, "ci")
				.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).toEqual({ token: "relay-token" });
		expect(
			await withRelay
				.credentials(CWD, "cd")
				.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).toEqual({ token: "cd-token" });
		await sessions.close();
	});

	it("keeps each project's sign-in in that project's vault", async () => {
		const vaults = new Map([
			["/project-a", createTrustedVault()],
			["/project-b", createTrustedVault()],
		]);
		const owner = ownerStoreFor({ chosen: true, port: await storeHolding({}) });
		const sessions = createOwnerStoreSessions({
			keptFor: (cwd) => {
				const vault = vaults.get(cwd);
				if (!vault) throw new Error("Unknown project.");
				return vault;
			},
			signIn: async ({ cwd, vault }) => {
				vault.put("INFISICAL_TOKEN", `token-for-${cwd}`);
				return { kind: "owner", owner };
			},
		});
		await sessions.establish("/project-a");
		await sessions.establish("/project-b");
		expect(vaults.get("/project-a")?.reveal("INFISICAL_TOKEN")).toBe(
			"token-for-/project-a",
		);
		expect(vaults.get("/project-b")?.reveal("INFISICAL_TOKEN")).toBe(
			"token-for-/project-b",
		);
		await sessions.close();
	});

	it.each([
		["an approval that lapsed", "HOBO_CI_BITWARDEN_NOT_APPROVED", "kept"],
		["a refused API key", "HOBO_CI_BITWARDEN_API_KEY_REJECTED", undefined],
	])(
		"after %s, the next sign-in has the API key the owner entered: %s",
		async (_case, code, expected) => {
			const kept = createTrustedVault();
			const seen: (string | undefined)[] = [];
			const sessions = createOwnerStoreSessions({
				keptFor: () => kept,
				signIn: async ({ vault }) => {
					seen.push(vault.reveal("BW_CLIENTSECRET"));
					vault.put("BW_CLIENTID", "user.synthetic-client");
					vault.put("BW_CLIENTSECRET", "kept");
					return {
						kind: "refused",
						code,
						message: "Not yet.",
						remediation: [],
					};
				},
			});
			await sessions.establish(CWD, "ci");
			await sessions.establish(CWD, "ci");
			expect(seen).toEqual([undefined, expected]);
			await sessions.close();
		},
	);

	it("says what failed when a sign-in throws, without its links or identifiers", async () => {
		const sessions = createOwnerStoreSessions({
			signIn: async () => {
				throw new TypeError(
					`fetch failed for https://vault.bitwarden.com/api/auth-requests/${PRIVATE_PROJECT}`,
				);
			},
		});
		const state = await sessions.establish(CWD);
		expect(state).toMatchObject({
			status: "sign-in-needed",
			code: "HOBO_OWNER_STORE_UNAVAILABLE",
			reason: "TypeError: fetch failed for <link>",
		});
		expect(JSON.stringify(state)).not.toContain(PRIVATE_PROJECT);
		await sessions.close();
	});

	it("discards a selected store and refuses an older sign-in that finishes later", async () => {
		const owner = ownerStoreFor({
			chosen: true,
			port: await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN }),
		});
		let finish: (() => void) | undefined;
		const signOut = vi.fn(async () => ({ signedOut: true as const }));
		let calls = 0;
		const sessions = createOwnerStoreSessions({
			signIn: async () => {
				calls += 1;
				if (calls === 2)
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
				if (calls < 2 || !owner.opened) return { kind: "owner", owner };
				const opened = { ...owner.opened, signOut };
				return { kind: "owner", owner: { ...owner, opened } };
			},
		});
		await sessions.establish(CWD);
		const credentials = sessions.credentials(CWD);
		const pending = sessions.establish(CWD);
		expect(finish).toBeDefined();
		sessions.invalidate?.(CWD);
		await expect(
			credentials.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
		finish?.();
		expect(await pending).toMatchObject({ code: "HOBO_OWNER_SESSION_CHANGED" });
		expect(signOut).toHaveBeenCalledTimes(1);
		expect(sessions.status(CWD)).toEqual({ established: false });
		await sessions.close();
	});

	it("revokes a dropped session's store token and reports one Infisical has not confirmed at close", async () => {
		const answers: StoreSignOut[] = [
			{ signedOut: false, code: "forbidden" },
			{ signedOut: false, code: "forbidden" },
		];
		let signOuts = 0;
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: await storeHolding({}),
					async signOut() {
						signOuts++;
						return answers.shift() ?? { signedOut: true };
					},
				}),
			),
		});
		await sessions.establish(CWD, "ci");
		sessions.invalidate?.(CWD, "ci");
		await expect(sessions.close()).rejects.toEqual(
			new OwnerStoreSignOutUnconfirmed(["forbidden"]),
		);
		await sessions.close();
		expect(signOuts).toBe(3);
		await sessions.close();
		expect(signOuts).toBe(3);
	});

	it("does not return a credential after its family session is invalidated", async () => {
		const store = await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN });
		let release: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const port: SecretsPort = {
			...store,
			access: async (name) => {
				const result = await store.access(name);
				await new Promise<void>((resolve) => {
					release = resolve;
					markStarted?.();
				});
				return result;
			},
		};
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: true, port })),
		});
		await sessions.establish(CWD, "ci");
		const pending = sessions
			.credentials(CWD, "ci")
			.resolve("owner://HOSTINGER_API_TOKEN", "test");
		await started;
		sessions.invalidate?.(CWD, "ci");
		release?.();
		await expect(pending).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
		await sessions.close();
	});

	it("establishes a session, keeps the store sign-in, and reports only the store's label", async () => {
		const kept = createTrustedVault();
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN }),
				}),
			),
			kept,
		});
		expect(sessions.status(CWD)).toEqual({ established: false });
		const state = await sessions.establish(CWD);
		expect(state).toEqual({ status: "established", store: "Infisical" });
		expect(sessions.status(`${CWD}/`)).toEqual({
			established: true,
			store: "Infisical",
		});
		expect(kept.reveal("INFISICAL_TOKEN")).toBe(STORE_SIGN_IN);
		const visible = JSON.stringify([state, sessions.status(CWD)]);
		expect(visible).not.toContain(PRIVATE_PROJECT);
		expect(visible).not.toContain(STORE_SIGN_IN);
		expect(sessions.status("/synthetic/other")).toEqual({ established: false });
	});

	it("reports sign-in-needed with a code, and unchosen, without opening a session", async () => {
		const refused = createOwnerStoreSessions({
			signIn: async () => ({
				kind: "refused",
				code: "HOBO_OWNER_SIGN_IN",
				message: `Open https://app.infisical.com/project/${PRIVATE_PROJECT}`,
				remediation: [PRIVATE_PROJECT],
			}),
		});
		const state = await refused.establish(CWD);
		expect(state).toEqual({
			status: "sign-in-needed",
			store: "Infisical",
			code: "HOBO_OWNER_SIGN_IN",
			reason: "Open <link>",
		});
		expect(JSON.stringify(state)).not.toContain(PRIVATE_PROJECT);
		const api = createOwnerStoreSessions({
			signIn: async () => ({
				kind: "refused",
				code: "HOBO_CD_INFISICAL_API",
				message: `Infisical refused creating this run's token (HTTP 400) for ${PRIVATE_PROJECT}.`,
				remediation: [],
			}),
		});
		const apiState = await api.establish(CWD);
		expect(apiState).toMatchObject({
			code: "HOBO_CD_INFISICAL_API",
			reason:
				"Infisical refused creating this run's token (HTTP 400) for <id>.",
		});
		expect(JSON.stringify(apiState)).not.toContain(PRIVATE_PROJECT);
		expect(refused.status(CWD)).toEqual({ established: false });

		const unchosen = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: false })),
		});
		expect(await unchosen.establish(CWD)).toEqual({ status: "unchosen" });

		const unopened = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: true, id: "bitwarden" })),
		});
		expect(await unopened.establish(CWD)).toEqual({
			status: "sign-in-needed",
			store: "Bitwarden",
			code: "HOBO_OWNER_SIGN_IN",
		});

		const unanswered = createOwnerStoreSessions({
			signIn: signedIn({
				...ownerStoreFor({ chosen: true }),
				unopened: {
					message: `Infisical refused the sign-in for ${PRIVATE_PROJECT}.`,
					remediation: [],
				},
			}),
		});
		expect(await unanswered.establish(CWD)).toEqual({
			status: "sign-in-needed",
			store: "Infisical",
			code: "HOBO_OWNER_SIGN_IN",
			reason: "Infisical refused the sign-in for <id>.",
		});

		const thrown = createOwnerStoreSessions({
			signIn: async () => {
				throw new Error(`cannot reach ${PRIVATE_PROJECT}`);
			},
		});
		const failure = await thrown.establish(CWD);
		expect(failure).toMatchObject({ status: "sign-in-needed" });
		expect(JSON.stringify(failure)).not.toContain(PRIVATE_PROJECT);
	});

	it("resolves only owner:// locators from the session and refuses env:// ones, never naming the store", async () => {
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN }),
				}),
			),
		});
		const credentials = sessions.credentials(CWD);
		await expect(
			credentials.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
		await expect(
			credentials.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).rejects.toThrow(/choose_secret_store/u);

		await sessions.establish(CWD);
		expect(
			await credentials.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).toEqual({ token: HOSTINGER_TOKEN });
		for (const ref of ["HOSTINGER_API_TOKEN", "AMBIENT_TOKEN"].map((name) =>
			["env", name].join("://"),
		)) {
			const refusal = await credentials
				.resolve(ref, "test")
				.catch((error) => error);
			expect(refusal).toBeInstanceOf(OwnerCredentialUnavailable);
			expect(refusal).toMatchObject({ reason: "environment-ref" });
			expect(String(refusal)).toMatch(/choose_secret_store/u);
			expect(String(refusal)).not.toContain(HOSTINGER_TOKEN);
		}
		for (const ref of [
			"owner://NOT_STORED",
			"vault://elsewhere/token",
			"owner://../escape",
		]) {
			await expect(credentials.resolve(ref, "test")).rejects.toBeInstanceOf(
				OwnerCredentialUnavailable,
			);
			const said = await credentials.resolve(ref, "test").catch(String);
			expect(said).not.toContain(PRIVATE_PROJECT);
			expect(said).not.toContain(HOSTINGER_TOKEN);
		}
		await expect(
			sessions
				.credentials("/synthetic/other")
				.resolve("owner://HOSTINGER_API_TOKEN", "test"),
		).rejects.toBeInstanceOf(OwnerCredentialUnavailable);

		sessions.close();
		expect(sessions.status(CWD)).toEqual({ established: false });
	});

	it("checks the bound runtime folder only in a current CI owner session", async () => {
		const { parseInfisicalBinding } = await import("@hobo/secrets-infisical");
		const binding = parseInfisicalBinding({
			siteUrl: "https://store.example",
			projectId: PRIVATE_PROJECT,
			environment: "prod",
			secretPath: "/relay",
		});
		const owner = ownerStoreFor({ chosen: true, port: await storeHolding({}) });
		if (!owner.opened) throw new Error("missing fixture store");
		let reads = 0;
		const sessions = createOwnerStoreSessions({
			signIn: signedIn({
				...owner,
				opened: {
					...owner.opened,
					readInfisicalFolder: async (target) => {
						expect(target).toEqual(binding);
						reads++;
						return {};
					},
				},
			}),
		});
		const inspect = sessions.entries(CWD, "ci").inspectRelay;
		if (!inspect) throw new Error("missing reader");
		const origin = "https://relay.example";
		await expect(inspect(binding, origin)).rejects.toBeInstanceOf(
			OwnerCredentialUnavailable,
		);
		await sessions.establish(CWD, "ci");
		const checked = await inspect(binding, origin);
		expect(checked.missing).toContain("HOBO_CI_GITHUB_APP_CLIENT_ID");
		await sessions.close();
		await expect(inspect(binding, origin)).rejects.toBeInstanceOf(
			OwnerCredentialUnavailable,
		);
		expect(reads).toBe(1);
	});
	it("rejects a write proof completed under a replacement owner session", async () => {
		const port = await storeHolding({});
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: true, port })),
		});
		const entries = sessions.entries(CWD, "ci");
		await sessions.establish(CWD, "ci");
		port.proveWritable = async () => {
			await sessions.establish(CWD, "ci");
		};
		await expect(
			entries.proveWritable?.([SECRET_STORE_BINDING_ENTRY]),
		).rejects.toEqual(
			new OwnerCredentialUnavailable(
				"owner://HOBO_CI_SECRET_STORE_BINDING",
				"no-session",
			),
		);
		expect(sessions.status(CWD, "ci").established).toBe(true);
		await sessions.close();
	});

	it("reads and writes owner store entries only inside an established session", async () => {
		const port = await storeHolding({});
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(ownerStoreFor({ chosen: true, port })),
		});
		const entries = sessions.entries(CWD);
		await expect(entries.read("HOBO_CI_SECRET_STORE_BINDING")).rejects.toEqual(
			new OwnerCredentialUnavailable(
				"owner://HOBO_CI_SECRET_STORE_BINDING",
				"no-session",
			),
		);
		await expect(
			entries.write("HOBO_CI_SECRET_STORE_BINDING", "{}"),
		).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
		await expect(
			entries.proveWritable?.(["HOBO_CI_SECRET_STORE_BINDING"]),
		).rejects.toBeInstanceOf(OwnerCredentialUnavailable);
		await sessions.establish(CWD);
		const asked: string[] = [];
		port.proveWritable = async (names) => {
			asked.push(...names);
		};
		await entries.proveWritable?.(["ONE_ENTRY", "ANOTHER_ENTRY"]);
		expect(asked).toEqual(["ONE_ENTRY", "ANOTHER_ENTRY"]);
		await expect(
			entries.read("HOBO_CI_SECRET_STORE_BINDING"),
		).resolves.toBeUndefined();
		await entries.write("HOBO_CI_SECRET_STORE_BINDING", '{"kind":"x"}');
		await expect(entries.read("HOBO_CI_SECRET_STORE_BINDING")).resolves.toBe(
			'{"kind":"x"}',
		);
		expect(port.names()).toEqual(["HOBO_CI_SECRET_STORE_BINDING"]);
		await expect(entries.read("not a name")).rejects.toBeInstanceOf(
			OwnerCredentialUnavailable,
		);
	});

	it("looks up an entry without taking an unreadable store for a missing one", async () => {
		const port = await storeHolding({ SAVED_ENTRY: "synthetic" });
		let readable = true;
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: {
						...port,
						access: (name) =>
							readable
								? port.access(name)
								: Promise.reject(new Error("synthetic outage")),
					},
				}),
			),
		});
		await sessions.establish(CWD);
		const { lookup } = sessions.entries(CWD);
		expect(await lookup?.("SAVED_ENTRY")).toBe("synthetic");
		expect(await lookup?.("OTHER_ENTRY")).toBeUndefined();
		readable = false;
		await expect(lookup?.("SAVED_ENTRY")).rejects.toThrow(
			OwnerCredentialUnavailable,
		);
		await sessions.close();
	});

	it("gives Hostinger's resolvers the owner's token through the session, only in the request header", async () => {
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN }),
				}),
			),
		});
		await sessions.establish(CWD);
		const credentials = sessions.credentials(CWD);
		const resolver = hostingerResolverRegistry({
			resolveCredential: async (ref) =>
				(await credentials.resolve(ref, "hostinger")).token ?? "",
		}).get(HOSTINGER_WEB_HOSTING_PRODUCT_ID);
		if (resolver === undefined) throw new Error("no web hosting resolver");
		const seen: TransportRequest[] = [];
		const transport = async (
			request: TransportRequest,
		): Promise<TransportResponse> => {
			seen.push(request);
			return {
				status: 200,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ data: [{ domain: "example.com" }], meta: {} }),
			};
		};
		const outcome = parseResolveOutcome(
			await resolver.reconcile(
				parseResolveRequest({
					ref: {
						slot: "web",
						productId: HOSTINGER_WEB_HOSTING_PRODUCT_ID,
						logicalId: "example.com",
						physicalId: "example.com",
					},
					desired: { orderId: 8675309 },
					credentialRef: "owner://HOSTINGER_API_TOKEN",
				}),
				transport,
			),
		);
		expect(outcome.outputs.domain).toBe("example.com");
		expect(seen.length).toBeGreaterThan(0);
		for (const request of seen)
			expect(request.headers.authorization).toBe(`Bearer ${HOSTINGER_TOKEN}`);
		expect(JSON.stringify(outcome)).not.toContain(HOSTINGER_TOKEN);
	});

	it("hands hobo cd the session's credentials for its project", async () => {
		const sessions = createOwnerStoreSessions({
			signIn: signedIn(
				ownerStoreFor({
					chosen: true,
					port: await storeHolding({ HOSTINGER_API_TOKEN: HOSTINGER_TOKEN }),
				}),
			),
		});
		await sessions.establish(CWD);
		let resolved: Readonly<Record<string, string>> | undefined;
		const deploy = createCdDeliveryCommand({
			env: {},
			hoboHome: "/synthetic/home",
			credentialsFor: sessions.credentials,
			openCd: async (input) => {
				resolved = await input.credentials?.resolve(
					"owner://HOSTINGER_API_TOKEN",
					"cd-realize:hostinger",
				);
				throw new Error("stop after the credentials were handed over");
			},
		});
		await deploy
			.run({
				context: { cwd: CWD },
				flags: {},
				args: ["status"],
				verb: "cd",
				emitProgress: () => undefined,
			})
			.catch(() => undefined);
		expect(resolved).toEqual({ token: HOSTINGER_TOKEN });
	});

	it("reports the connected CI store without treating it as CD access or asking for sign-in again", async () => {
		const scopes: string[] = [];
		const report = await createDoctorCommand({
			env: {},
			ownerSession: (cwd, family) => {
				expect(cwd).toBe(CWD);
				scopes.push(family ?? "default");
				return family === "ci"
					? { established: true, store: "Bitwarden" }
					: { established: false };
			},
		}).run({
			context: { cwd: CWD },
			flags: {},
			args: [],
			verb: "doctor",
			emitProgress: () => undefined,
		});
		expect(scopes.sort()).toEqual(["cd", "ci"]);
		expect(report.data).toMatchObject({
			ownerStoreSession: { established: false },
			ownerStoreSessions: {
				ci: { established: true },
				cd: { established: false },
			},
		});
		expect(report.message).toContain("CI owner store connected.");
		expect(JSON.stringify(report)).not.toContain("Bitwarden");
		expect(report.message).toContain("CD owner store disconnected.");
		expect(report.remediation?.join(" ") ?? "").not.toContain(
			"choose_secret_store",
		);
	});

	it("retains CD status for legacy clients and prompts only when neither store is connected", async () => {
		const established = await createDoctorCommand({
			env: {},
			ownerSession: (_, family) =>
				family === "cd"
					? { established: true, store: "Infisical" }
					: { established: false },
		}).run({
			context: { cwd: CWD },
			flags: {},
			args: [],
			verb: "doctor",
			emitProgress: () => undefined,
		});
		expect(established.data).toMatchObject({
			ownerStoreSession: { established: true, store: "Infisical" },
		});
		expect(established.message).toContain("CI owner store disconnected.");
		expect(established.message).toContain("CD owner store connected.");
		expect(established.message).not.toContain("Infisical");
		expect(established.data).toHaveProperty("ownerStoreSessions", {
			ci: { established: false },
			cd: { established: true },
		});
		expect(established.remediation?.join(" ") ?? "").not.toContain(
			"choose_secret_store",
		);
		const missing = await createDoctorCommand({
			env: {},
			ownerSession: () => ({ established: false }),
		}).run({
			context: { cwd: CWD },
			flags: {},
			args: [],
			verb: "doctor",
			emitProgress: () => undefined,
		});
		expect(missing.data).toMatchObject({
			ownerStoreSession: { established: false },
		});
		expect(missing.remediation).toContain(
			"Connect the owner's secret store with HoBo MCP's choose_secret_store so verbs can use the credentials it holds.",
		);
	});
});
