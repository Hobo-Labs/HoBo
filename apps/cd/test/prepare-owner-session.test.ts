import {
	type OpenedSecretStore,
	OwnerSelectionChangedError,
	type OwnerSettingsStore,
	StoreOperationUncertainError,
} from "@hobo/ci-cli";
import type { CommandRunInput, PrepareInput } from "@hobo/cli-shell";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { prepareVercelConnection } from "../src/index.js";

function handOff(): PrepareInput {
	const run: Pick<CommandRunInput, "emitProgress" | "flags"> = {
		emitProgress: () => undefined,
		flags: { json: false, quiet: false } as CommandRunInput["flags"],
	};
	return {
		action: "up",
		projectDir: "/box/project",
		whatIf: false,
		yes: false,
		handOff: true,
		run: run as CommandRunInput,
	};
}

function mcpSessionLocator(saved: Readonly<Record<string, string>>) {
	let generation = 0;
	let latched = false;
	const locator = {
		read: async () => saved,
		write: async () => undefined,
		assertCurrent: () => {
			if (generation > 0) throw new OwnerSelectionChangedError();
			if (latched) throw new StoreOperationUncertainError();
		},
		markUncertainWrite: () => {
			latched = true;
		},
		onOwnerChoice: () => {
			generation += 1;
		},
	} satisfies OwnerSettingsStore;
	return {
		locator,
		reselect: () => {
			generation += 1;
		},
	};
}

const SAVED = { HOBO_SECRET_STORE: "infisical", INFISICAL_PROJECT_ID: "proj" };

const noPage = () => {
	throw new Error("a handed-off run serves no page");
};

const signedIn = () => {
	const vault = createTrustedVault();
	vault.put("INFISICAL_TOKEN", "fixture-handed-over-access-token");
	return vault;
};

describe("hobo cd up: the owner session's currency after the ceremony", () => {
	it("refuses as uncertain, opening nothing, while a store write is unreconciled", async () => {
		const session = mcpSessionLocator(SAVED);
		session.locator.markUncertainWrite?.();
		const opened: string[] = [];
		const outcome = await prepareVercelConnection(handOff(), {
			vault: signedIn(),
			locator: session.locator,
			openStore: async (id) => {
				opened.push(id);
				return { ok: false, message: "unreachable", remediation: [] };
			},
			startPage: noPage,
		});
		expect(outcome).toMatchObject({
			kind: "refused",
			result: {
				code: "HOBO_CD_STORE_OPERATION_UNCERTAIN",
				remediation: [
					"Reconcile the store operation before trying setup again.",
				],
			},
		});
		expect(opened).toEqual([]);
	});

	it("reports a store the owner changed while the store opened as the choice changing", async () => {
		const session = mcpSessionLocator(SAVED);
		const outcome = await prepareVercelConnection(handOff(), {
			vault: signedIn(),
			locator: session.locator,
			openStore: async () => {
				session.reselect();
				return {
					ok: true,
					store: {
						id: "infisical",
						port: createMemorySecretsPort({ id: "memory" }),
						reference: (name) => `infisical://proj/prod/hobo-cd/${name}`,
					} satisfies OpenedSecretStore,
				};
			},
			startPage: noPage,
		});
		expect(outcome).toMatchObject({
			kind: "refused",
			result: {
				code: "HOBO_CD_OWNER_CHOICE_CHANGED",
				remediation: ["Run hobo cd up again for the selected store."],
			},
		});
	});
});

describe("hobo cd up: a Bitwarden sign-in in the server's environment", () => {
	const SIGN_IN = {
		BWS_ACCESS_TOKEN: "example-access-token",
		BITWARDEN_ACCESS_TOKEN: "example-access-token-alias",
		BW_CLIENTID: "example-client-id",
		BW_CLIENTSECRET: "example-client-secret",
	};
	const left = () => Object.keys(process.env).filter((name) => name in SIGN_IN);

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([
		["the store was chosen in the session", { hasSessionChoice: () => true }],
		["the session needs a new choice", { requiresOwnerChoice: () => true }],
	])("is removed and unused when %s", async (_case, choice) => {
		for (const [name, value] of Object.entries(SIGN_IN))
			vi.stubEnv(name, value);
		vi.stubEnv("HOBO_UNRELATED_SETTING", "kept");
		const lines: string[] = [];
		const held: (string | undefined)[] = [];
		const input = handOff();
		const outcome = await prepareVercelConnection(
			{
				...input,
				run: { ...input.run, emitProgress: (line) => lines.push(line) },
			},
			{
				vault: signedIn(),
				locator: { ...mcpSessionLocator(SAVED).locator, ...choice },
				openStore: async (_id, _coordinates, signIn) => {
					held.push(...Object.keys(SIGN_IN).map((name) => signIn.reveal(name)));
					return { ok: false, message: "unreachable", remediation: [] };
				},
				startPage: noPage,
			},
		);
		expect(left()).toEqual([]);
		expect(Object.keys(process.env)).toContain("HOBO_UNRELATED_SETTING");
		expect(held.filter((value) => value !== undefined)).toEqual([]);
		expect(lines.join("\n")).toContain("BWS_ACCESS_TOKEN");
		for (const value of Object.values(SIGN_IN))
			expect(JSON.stringify([lines, outcome])).not.toContain(value);
	});

	it("is handed to the next run that reads its store from the environment", async () => {
		vi.stubEnv("BWS_ACCESS_TOKEN", SIGN_IN.BWS_ACCESS_TOKEN);
		const signIns: (string | undefined)[] = [];
		const run = (locator: OwnerSettingsStore) =>
			prepareVercelConnection(handOff(), {
				locator,
				openStore: async (_id, _coordinates, signIn) => {
					signIns.push(signIn.reveal("BWS_ACCESS_TOKEN"));
					return { ok: false, message: "unreachable", remediation: [] };
				},
				fetch: async () => {
					throw new Error("offline");
				},
				startPage: noPage,
			});
		await run({
			...mcpSessionLocator(SAVED).locator,
			hasSessionChoice: () => true,
		});
		expect(left()).toEqual([]);
		signIns.length = 0;
		const bitwarden = {
			HOBO_SECRET_STORE: "bitwarden",
			BWS_ORGANIZATION_ID: "00000000-0000-4000-8000-000000000001",
			BWS_PROJECT_ID: "00000000-0000-4000-8000-000000000002",
		};
		await run(mcpSessionLocator(bitwarden).locator);
		expect(signIns[0]).toBe(SIGN_IN.BWS_ACCESS_TOKEN);
	});
});
