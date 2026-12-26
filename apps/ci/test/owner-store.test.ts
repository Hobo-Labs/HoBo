import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { OnePasswordError } from "@hobo/secrets-1password";
import { BitwardenError } from "@hobo/secrets-bitwarden";
import { InfisicalError } from "@hobo/secrets-infisical";
import { describe, expect, it } from "vitest";

import {
	InfisicalReadOnlyError,
	type OpenedSecretStore,
	ownerStore,
	ownerStoreSessionEnvironment,
	storeWriteUncertain,
} from "../src/index.js";
import { signInOwnerStore } from "../src/owner-sign-in.js";

const UNCERTAIN_WRITES = [
	[
		"an Infisical write the provider may have taken",
		new InfisicalError("write secret", "write-uncertain"),
		true,
	],
	[
		"an Infisical write the provider refused",
		new InfisicalError("write secret", "forbidden", { status: 403 }),
		false,
	],
	[
		"an Infisical write the provider rejected",
		new InfisicalError("write secret", "rejected", { status: 400 }),
		false,
	],
	[
		"a sign-in Infisical refused before the write was sent",
		new InfisicalError("login", "login-denied", { status: 401 }),
		false,
	],
	["a write a read-only sign-in refuses", new InfisicalReadOnlyError(), false],
	[
		"a Bitwarden name refused before any request",
		new BitwardenError("secret name", "invalid-input"),
		false,
	],
	[
		"a Bitwarden write the SDK could not confirm",
		new BitwardenError("create secret", "unavailable"),
		true,
	],
	[
		"a 1Password write the SDK could not confirm",
		new OnePasswordError("create secret", "unavailable"),
		true,
	],
	[
		"a 1Password item HoBo did not make, refused before the write",
		new OnePasswordError("update secret", "ownership-unproven"),
		false,
	],
	["an error no store names", new TypeError("fetch failed"), true],
] as const;

describe("owner store continuity", () => {
	it("strips inherited store env once the session is marked chosen", async () => {
		let chosen = false;
		const locator = {
			hasSessionChoice: () => chosen,
			markSessionChosen: () => {
				chosen = true;
			},
			read: async () => ({ HOBO_SECRET_STORE: "infisical" }),
			write: async () => undefined,
		};
		locator.markSessionChosen();
		const inheritedStore = "HOBO_SECRET_STORE";
		const inheritedProject = "BWS_PROJECT_ID";
		const env = await ownerStoreSessionEnvironment(
			{ locator },
			{
				[inheritedStore]: "bitwarden",
				BWS_ACCESS_TOKEN: "ambient-credential",
				[inheritedProject]: "inherited-bitwarden-project",
			},
		);
		expect(env).toEqual({});
	});

	it("re-checks the owner selection after reading its settings", async () => {
		let current = true;
		await expect(
			ownerStoreSessionEnvironment(
				{
					locator: {
						hasSessionChoice: () => true,
						assertCurrent: () => {
							if (!current) throw new Error("owner selection changed");
						},
						read: async () => {
							current = false;
							return {};
						},
						write: async () => undefined,
					},
				},
				{ BWS_ACCESS_TOKEN: "ambient-credential" },
			),
		).rejects.toThrow("owner selection changed");
	});

	it("marks a committed write uncertain when the post-write selection check fails", async () => {
		let current = true;
		let uncertain = false;
		const port = createMemorySecretsPort({ id: "memory" });
		const store: OpenedSecretStore = {
			id: "infisical",
			port: {
				...port,
				put: async (name, value) => {
					await port.put(name, value);
					current = false;
				},
			},
			reference: (name) => `infisical://project/prod/hobo-cd/${name}`,
		};
		const vault = createTrustedVault();
		vault.put("INFISICAL_TOKEN", "synthetic-infisical-token");
		const opened = await ownerStore("cd", vault, {
			locator: {
				hasSessionChoice: () => true,
				assertCurrent: () => {
					if (!current) throw new Error("owner selection changed");
				},
				read: async () => ({
					HOBO_SECRET_STORE: "infisical",
					INFISICAL_PROJECT_ID: "project",
				}),
				write: async () => undefined,
				runStoreWrite: async <T>(operation: () => Promise<T>): Promise<T> =>
					operation(),
				markUncertainWrite: () => {
					uncertain = true;
				},
			},
			openStore: async () => ({ ok: true, store }),
		});
		await expect(opened.opened?.port.put("NAME", "value")).rejects.toThrow(
			"owner selection changed",
		);
		expect(uncertain).toBe(true);
		expect((await port.access("NAME")).material).toBe("value");
	});

	it.each(UNCERTAIN_WRITES)("classifies %s", (_case, error, uncertain) => {
		expect(storeWriteUncertain(error)).toBe(uncertain);
	});

	it.each(UNCERTAIN_WRITES)(
		"latches the owner session for %s only when the provider may have taken it",
		async (_case, error, uncertain) => {
			let marked = false;
			const store: OpenedSecretStore = {
				id: "infisical",
				port: {
					...createMemorySecretsPort({ id: "memory" }),
					put: async () => {
						throw error;
					},
					proveWritable: async (names) => {
						throw new Error(`cannot prove ${names.join(", ")}`);
					},
				},
				reference: (name) => `infisical://project/prod/hobo-cd/${name}`,
			};
			const vault = createTrustedVault();
			vault.put("INFISICAL_TOKEN", "synthetic-infisical-token");
			const opened = await ownerStore("cd", vault, {
				locator: {
					hasSessionChoice: () => true,
					assertCurrent: () => undefined,
					read: async () => ({
						HOBO_SECRET_STORE: "infisical",
						INFISICAL_PROJECT_ID: "project",
					}),
					write: async () => undefined,
					markUncertainWrite: () => {
						marked = true;
					},
				},
				openStore: async () => ({ ok: true, store }),
			});
			await expect(
				opened.opened?.port.proveWritable?.(["A", "B"]),
			).rejects.toThrow("cannot prove A, B");
			expect(marked).toBe(false);
			await expect(opened.opened?.port.put("NAME", "value")).rejects.toThrow(
				error,
			);
			expect(marked).toBe(uncertain);
		},
	);

	it("latches the owner session for a write that fails without an Error", async () => {
		let marked = false;
		const store: OpenedSecretStore = {
			id: "infisical",
			port: {
				...createMemorySecretsPort({ id: "memory" }),
				put: async () => {
					throw "connection lost";
				},
			},
			reference: (name) => `infisical://project/prod/hobo-cd/${name}`,
		};
		const vault = createTrustedVault();
		vault.put("INFISICAL_TOKEN", "synthetic-infisical-token");
		const opened = await ownerStore("cd", vault, {
			locator: {
				hasSessionChoice: () => true,
				assertCurrent: () => undefined,
				read: async () => ({
					HOBO_SECRET_STORE: "infisical",
					INFISICAL_PROJECT_ID: "project",
				}),
				write: async () => undefined,
				markUncertainWrite: () => {
					marked = true;
				},
			},
			openStore: async () => ({ ok: true, store }),
		});
		await expect(opened.opened?.port.put("NAME", "value")).rejects.toBe(
			"connection lost",
		);
		expect(marked).toBe(true);
	});
});

it("asks for the identity, not a store token, when the owner's HoBo sign-in opens Infisical", async () => {
	const owner = await ownerStore("cd", createTrustedVault(), {
		env: {
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_SIGN_IN: "hobo",
			INFISICAL_PROJECT_ID: "proj",
		},
		locator: { read: async () => ({}), write: async () => {} },
		hoboSession: async () => "header.payload.signature",
		fetch: async () => {
			throw new Error("nothing to send without an identity");
		},
	});
	expect(owner.missing).toEqual([]);
	expect(owner.unopened?.remediation.join(" ")).toContain(
		"INFISICAL_IDENTITY_ID",
	);
});

it.each([
	["chosen", { HOBO_SECRET_STORE: "infisical" }],
	["not chosen yet", {}],
])(
	"refuses the HoBo sign-in for a run that has none, with the store %s",
	async (_name, choice) => {
		const kept = createTrustedVault();
		kept.put("INFISICAL_TOKEN", "an earlier sign-in");
		const vault = createTrustedVault();
		const deps = {
			env: {
				...choice,
				INFISICAL_SIGN_IN: "hobo",
				INFISICAL_PROJECT_ID: "proj",
				INFISICAL_IDENTITY_ID: "identity-1",
			},
			locator: { read: async () => ({}), write: async () => {} },
			ownerChannel: { vault: kept },
			runCommand: async () => {
				throw new Error("the store's own sign-in must not start");
			},
		};
		expect(
			await signInOwnerStore({
				family: "cd",
				vault,
				open: () => ownerStore("cd", vault, deps),
				deps,
				plainEnv: deps.env,
				workloadOidc: undefined,
				whatIf: false,
				handOff: false,
				silent: false,
				emit: () => {},
			}),
		).toMatchObject({
			kind: "refused",
			code: "HOBO_CD_INFISICAL_SIGN_IN",
			remediation: [expect.stringContaining("your own computer")],
		});
		expect(kept.reveal("INFISICAL_TOKEN")).toBe("an earlier sign-in");
	},
);
