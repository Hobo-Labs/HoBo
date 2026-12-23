import { DatabaseSync } from "node:sqlite";
import { createMemorySecretsPort } from "@hobo/identity-core";
import {
	campSecretNameFromBetterAuthRef,
	planBetterAuthBundle,
} from "@hobo/packs-better-auth";
import { getMigrations } from "better-auth/db/migration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	type BetterAuthHostHarness,
	createBetterAuthHostHarness,
	parseBetterAuthHostDotEnv,
} from "./better-auth-host-harness.js";
import {
	betterAuthOptions,
	migrateBetterAuthStore,
	startBetterAuthBox,
} from "./better-auth-runtime.js";

const SYNTHETIC_SIGNING =
	"synthetic-better-auth-signing-secret-0123456789abcdef0123456789ab";
const ROTATED_SIGNING =
	"synthetic-rotated-better-auth-secret-0123456789abcdef0123456789ab";

const inputs = parseBetterAuthHostDotEnv();
const bundlePlan = planBetterAuthBundle(inputs.configInput, inputs.portsInput);
const secretName = campSecretNameFromBetterAuthRef(
	bundlePlan.config.secretRef,
	inputs.campAuthority,
);

let harness: BetterAuthHostHarness;
let secrets: ReturnType<typeof createMemorySecretsPort>;

const startBox = (host: BetterAuthHostHarness = harness) =>
	startBetterAuthBox({
		sessionStorePath: host.sessionStorePath,
		bundlePlan,
		campAuthority: inputs.campAuthority,
		secrets,
	});

beforeEach(async () => {
	harness = createBetterAuthHostHarness();
	secrets = createMemorySecretsPort({ id: "secrets:better-auth-sessions" });
	await secrets.put(secretName, SYNTHETIC_SIGNING);
});

afterEach(() => {
	harness.dispose();
});

describe("Better Auth sessions on the governed relational store", () => {
	it("keeps a signed-in session across a restart", async () => {
		const migration = await migrateBetterAuthStore(
			harness.sessionStorePath,
			bundlePlan,
		);
		expect(migration.status).toBe("completed");
		const before = await startBox();
		const cookie = await before.signUp("restart@example.test");
		const signedIn = await before.session(cookie);
		expect(signedIn?.user.email).toBe("restart@example.test");
		before.stop();

		const after = await startBox();
		try {
			expect(await after.session(cookie)).toEqual(signedIn);
			expect(await after.session("")).toBeNull();
		} finally {
			after.stop();
		}
	});

	it("rejects the old cookie after the brokered signing secret rotates", async () => {
		await migrateBetterAuthStore(harness.sessionStorePath, bundlePlan);
		const before = await startBox();
		const cookie = await before.signUp("rotation@example.test");
		before.stop();
		await secrets.put(secretName, ROTATED_SIGNING);

		const after = await startBox();
		try {
			expect(await after.session(cookie)).toBeNull();
		} finally {
			after.stop();
		}
	});

	it("shares sign-in and sign-out with a second box on the same store", async () => {
		await migrateBetterAuthStore(harness.sessionStorePath, bundlePlan);
		const secondHost = createBetterAuthHostHarness({
			sharedSessionStorePath: harness.sessionStorePath,
		});
		const boxA = await startBox();
		const boxB = await startBox(secondHost);
		try {
			const cookie = await boxA.signUp("cross-box@example.test");
			expect((await boxB.session(cookie))?.user.email).toBe(
				"cross-box@example.test",
			);
			expect(await boxA.signOut(cookie)).toBe(200);
			expect(await boxB.session(cookie)).toBeNull();
		} finally {
			boxB.stop();
			boxA.stop();
			secondHost.dispose();
		}
	});

	it.each([false, true])(
		"leaves Better Auth's own migrator nothing to do (organizations: %s)",
		async (enabled) => {
			const plan = planBetterAuthBundle(
				{ ...inputs.configInput, organizations: { enabled } },
				inputs.portsInput,
			);
			await migrateBetterAuthStore(harness.sessionStorePath, plan);
			const database = new DatabaseSync(harness.sessionStorePath);
			try {
				const pending = await getMigrations(
					betterAuthOptions(database, plan, SYNTHETIC_SIGNING),
				);
				expect(pending.toBeCreated).toEqual([]);
				expect(pending.toBeAdded).toEqual([]);
				expect(pending.toBeAddedIndexes).toEqual([]);
				expect(pending.schemaProblems).toEqual([]);
			} finally {
				database.close();
			}
		},
	);

	it("plans nothing for a store Better Auth's own migrator created", async () => {
		const database = new DatabaseSync(harness.sessionStorePath);
		try {
			const native = await getMigrations(
				betterAuthOptions(database, bundlePlan, SYNTHETIC_SIGNING),
			);
			await native.runMigrations();
		} finally {
			database.close();
		}
		const migration = await migrateBetterAuthStore(
			harness.sessionStorePath,
			bundlePlan,
		);
		expect(migration.status).toBe("completed");
		expect(migration.phases[0]).toMatchObject({
			phase: "expand",
			statements: 0,
		});
	});
});
