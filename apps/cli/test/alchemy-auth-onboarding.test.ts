import {
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunInput } from "@hobo/commands";
import { openSqlite } from "@hobo/core/sqlite";
import { createNodeSqliteDriver } from "@hobo/data-eventstore-sqlite";
import {
	AuthOnboardingApi,
	AuthSessionId,
	authSessionClient,
	BetterAuthIssuerPort,
	NonEmptyReason,
	OwnerVaultPort,
	ownerActor,
	PrincipalId,
} from "@hobo-labs/platform-sdk/provisioning/alchemy/domain/identity";
import {
	createAuthOnboardingSqliteLayer,
	createSignedAuthSessionMiddlewareLayer,
	signAuthActorProof,
} from "@hobo-labs/platform-sdk/provisioning/alchemy/host/identity/sqlite";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { afterEach, describe, expect, it } from "vitest";
import { createDoctorCommand } from "../src/doctor-command.js";
import { loadHoboProfile } from "../src/hobo-profile.js";
import { createBrokerAwareLoginCommand } from "../src/login-command.js";
import { type NamedFlags, parsedInput } from "./support/parsed-input.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeLoginInput(
	flags: NamedFlags,
	cwd: string,
	verb = "login",
): CommandRunInput {
	return {
		...parsedInput(verb, [], flags, cwd),
		// SAFETY: login and doctor only read context.cwd at this unit boundary.
		context: { cwd } as CommandRunInput["context"],
		emitProgress: () => {},
	};
}

async function revokeAndStopBeforeTheIssuerAnswers(
	home: string,
	signingSecret: string,
	sessionId: string,
	email: string,
): Promise<void> {
	const key = Redacted.make(signingSecret);
	const driver = createNodeSqliteDriver({
		path: join(home, "auth-onboarding.sqlite"),
	});
	await Effect.runPromise(
		Effect.gen(function* () {
			const client = yield* AuthOnboardingApi.clientInProcess.pipe(
				Effect.provide(
					authSessionClient(
						signAuthActorProof(
							ownerActor(PrincipalId.make(`user:${email}`)),
							key,
						),
					),
				),
			);
			yield* client.RevokeAuthSession({
				aggregateId: AuthSessionId.make(sessionId),
				reason: NonEmptyReason.make("interrupted"),
			});
		}).pipe(
			Effect.scoped,
			Effect.provide(
				createAuthOnboardingSqliteLayer(
					driver,
					OwnerVaultPort.toLayer(
						Effect.succeed({
							verifyKeyLocator: () => Effect.never,
							invalidateCachedAccess: () => Effect.never,
						}),
					),
					BetterAuthIssuerPort.toLayer(
						Effect.succeed({
							bootstrapIssuer: () => Effect.never,
							verifySessionHandle: () => Effect.never,
							revokeSessionHandle: () => Effect.never,
						}),
					),
					createSignedAuthSessionMiddlewareLayer(key),
				),
			),
		),
	);
	driver.close();
}

describe("HoBo Alchemy auth onboarding, restart reuse, and cross-box session reuse", () => {
	it("fails closed when owner secret store session is absent", async () => {
		const home = makeTempDir("hobo-alchemy-no-store-");
		const login = createBrokerAwareLoginCommand({ env: { HOBO_HOME: home } });
		const result = await login.run(makeLoginInput({ setup: true, home }, home));
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_AUTH_OWNER_STORE_REQUIRED");
	});

	it.each([{ workspace: "ws-1" }, { setup: true, revoke: true }])(
		"refuses onboarding options without exactly one mode: %j",
		async (flags) => {
			const home = makeTempDir("hobo-alchemy-mode-");
			const login = createBrokerAwareLoginCommand({ env: { HOBO_HOME: home } });
			expect(await login.run(makeLoginInput(flags, home))).toMatchObject({
				ok: false,
				code: "HOBO_USAGE",
			});
		},
	);

	it("runs initial Alchemy + Better Auth setup, survives HoBo restarts, reuses session on a different box, and fails closed after revocation", async () => {
		const sharedDir = makeTempDir("hobo-alchemy-shared-");
		const box1Home = makeTempDir("hobo-alchemy-box1-");
		const box2Home = makeTempDir("hobo-alchemy-box2-");
		const sharedAuthDb = join(sharedDir, "shared-better-auth.sqlite");
		const sharedSecondaryDb = join(
			sharedDir,
			"shared-better-auth-secondary.sqlite",
		);
		const sharedDomainDb = join(sharedDir, "shared-auth-onboarding.sqlite");

		const signingKeyValue = "owner-vault-signing-secret-v1-at-least-32-chars";
		const ownerVault = new Map<string, string>([
			["HOBO_AUTH_SECRET", signingKeyValue],
			["HOBO_AUTH_OWNER_PASSCODE", "OwnerVaultPasscode!2026"],
		]);
		let heldCookieHeader: string | null = null;
		const sharedCustody = {
			getSessionCookie: () => heldCookieHeader,
			putSessionCookie: (cookie: string) => {
				heldCookieHeader = cookie;
			},
			clearSessionCookie: () => {
				heldCookieHeader = null;
			},
		};
		const resolveOwnerSecret = (name: string) => ownerVault.get(name);

		const box1InitialCli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: box1Home },
			alchemyAuth: () => ({
				resolveOwnerSecret,
				sessionCustody: sharedCustody,
			}),
		});

		const setupResult = await box1InitialCli.run(
			makeLoginInput(
				{
					setup: true,
					home: box1Home,
					workspace: "ws-hobo-prod",
					session: "sess-hobo-prod-1",
					email: "tyler@hobo.localhost",
					name: "Tyler Owner",
					box: "box-macbook-1",
					"auth-profile": "default",
					stage: "prod",
					"vault-provider": "infisical",
					issuer: "http://auth.hobo.localhost",
					"base-path": "/api/auth",
					"signing-key-ref": "owner://HOBO_AUTH_SECRET",
					storage: "secondary-sqlite",
					"auth-db": sharedAuthDb,
					"secondary-db": sharedSecondaryDb,
					"domain-db": sharedDomainDb,
				},
				box1Home,
			),
		);

		expect(setupResult.ok).toBe(true);
		expect(setupResult.data).toMatchObject({
			command: "login",
			authMethod: "alchemy-setup",
			authProvider: "HoboAuth",
			workspaceId: "ws-hobo-prod",
			workspacePhase: "Ready",
			sessionId: "sess-hobo-prod-1",
			boxId: "box-macbook-1",
			signingKeyLocator: "owner://HOBO_AUTH_SECRET",
			reusableAcrossBoxes: true,
		});
		expect(heldCookieHeader).toBeTruthy();

		const profileText = readFileSync(join(box1Home, "profile.json"), "utf8");
		expect(profileText).not.toContain(signingKeyValue);
		expect(profileText).not.toContain("OwnerVaultPasscode!2026");
		expect(profileText).not.toContain(heldCookieHeader ?? "");
		const domainDbBytes = readFileSync(sharedDomainDb, "latin1");
		expect(domainDbBytes).not.toContain(signingKeyValue);
		expect(domainDbBytes).not.toContain("OwnerVaultPasscode!2026");

		const parsedProfile = loadHoboProfile(box1Home);
		expect(parsedProfile?.alchemyAuth?.workspaceId).toBe("ws-hobo-prod");
		expect(parsedProfile?.alchemyAuth?.signingKeyLocator).toBe(
			"owner://HOBO_AUTH_SECRET",
		);

		const box1RestartedCli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: box1Home },
			alchemyAuth: () => ({
				resolveOwnerSecret,
				sessionCustody: sharedCustody,
			}),
		});
		const restartResult = await box1RestartedCli.run(
			makeLoginInput(
				{
					resume: true,
					home: box1Home,
					"secondary-db": sharedSecondaryDb,
				},
				box1Home,
			),
		);
		expect(restartResult.ok).toBe(true);
		expect(restartResult.data).toMatchObject({
			authMethod: "alchemy-resume",
			resumed: true,
			crossBox: false,
			boxId: "box-macbook-1",
			resumeCount: 1,
			observedBoxes: ["box-macbook-1"],
		});

		const box2Cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: box2Home },
			alchemyAuth: () => ({
				resolveOwnerSecret,
				sessionCustody: sharedCustody,
			}),
		});
		const unauthorizedBox2 = await box2Cli.run(
			makeLoginInput(
				{
					resume: true,
					home: box2Home,
					workspace: "ws-hobo-prod",
					session: "sess-hobo-prod-1",
					principal: "user:tyler@hobo.localhost",
					box: "box-devbox-2",
					storage: "secondary-sqlite",
					"auth-db": sharedAuthDb,
					"secondary-db": sharedSecondaryDb,
					"domain-db": sharedDomainDb,
				},
				box2Home,
			),
		);
		expect(unauthorizedBox2.ok).toBe(false);
		expect(unauthorizedBox2.code).toBe(
			"HOBO_AUTH_RESUME_BOXNOTAUTHORIZEDFORSESSION",
		);

		const authorizedBox2 = await box2Cli.run(
			makeLoginInput(
				{
					resume: true,
					home: box2Home,
					workspace: "ws-hobo-prod",
					session: "sess-hobo-prod-1",
					principal: "user:tyler@hobo.localhost",
					box: "box-devbox-2",
					"authorize-box": true,
					storage: "secondary-sqlite",
					"auth-db": sharedAuthDb,
					"secondary-db": sharedSecondaryDb,
					"domain-db": sharedDomainDb,
				},
				box2Home,
			),
		);
		expect(authorizedBox2.ok).toBe(true);
		expect(authorizedBox2.data).toMatchObject({
			authMethod: "alchemy-resume",
			resumed: true,
			crossBox: true,
			boxId: "box-devbox-2",
			resumeCount: 2,
			observedBoxes: ["box-macbook-1", "box-devbox-2"],
		});

		const doctor = createDoctorCommand({ env: { HOBO_HOME: box2Home } });
		const doctorResult = await doctor.run(
			makeLoginInput({}, box2Home, "doctor"),
		);
		expect(doctorResult.data).toMatchObject({
			alchemyAuth: {
				configured: true,
				authProvider: "HoboAuth",
				workspaceId: "ws-hobo-prod",
				signingKeyLocator: "owner://HOBO_AUTH_SECRET",
				boxId: "box-devbox-2",
				allowCrossBoxReuse: true,
				sessionExpired: false,
			},
		});
		expect(JSON.stringify(doctorResult)).not.toContain(signingKeyValue);

		const savedCookieBeforeRevoke = heldCookieHeader ?? "";
		const revokeResult = await box2Cli.run(
			makeLoginInput(
				{
					revoke: true,
					home: box2Home,
					reason: "signed-out-from-box-2",
					"secondary-db": sharedSecondaryDb,
				},
				box2Home,
			),
		);
		expect(revokeResult.ok).toBe(true);
		expect(revokeResult.data).toMatchObject({
			authMethod: "alchemy-revoke",
			revoked: true,
			revocation: "revoked",
			sessionId: "sess-hobo-prod-1",
			reason: "signed-out-from-box-2",
		});

		heldCookieHeader = savedCookieBeforeRevoke;
		const box1AfterRevoke = await box1RestartedCli.run(
			makeLoginInput(
				{
					resume: true,
					home: box1Home,
					"secondary-db": sharedSecondaryDb,
				},
				box1Home,
			),
		);
		expect(box1AfterRevoke.ok).toBe(false);
		expect(
			box1AfterRevoke.code === "HOBO_AUTH_BETTER_AUTH_SESSION_INVALID" ||
				box1AfterRevoke.code === "HOBO_AUTH_RESUME_AUTHSESSIONALREADYREVOKED",
		).toBe(true);
	});

	it.each([
		["beside the auth store, not a stale one in HOBO_HOME", {}],
		["at a chosen relative path", { "secondary-db": "chosen.sqlite" }],
	])(
		"revokes the cached session when the secondary store is %s",
		async (_label, chosen: { readonly "secondary-db"?: string }) => {
			const home = makeTempDir("hobo-alchemy-secondary-");
			const shared = makeTempDir("hobo-alchemy-secondary-shared-");
			const cwd = makeTempDir("hobo-alchemy-secondary-cwd-");
			const chosenPath = chosen["secondary-db"];
			const secondary =
				chosenPath === undefined
					? join(shared, "better-auth-secondary.sqlite")
					: join(cwd, chosenPath);
			openSqlite(join(home, "better-auth-secondary.sqlite")).close();
			let heldCookieHeader: string | null = null;
			const cli = createBrokerAwareLoginCommand({
				env: { HOBO_HOME: home },
				alchemyAuth: () => ({
					resolveOwnerSecret: (name: string) =>
						name === "HOBO_AUTH_SECRET"
							? "secondary-store-signing-secret-32-chars-min"
							: undefined,
					sessionCustody: {
						getSessionCookie: () => heldCookieHeader,
						putSessionCookie: (cookie: string) => {
							heldCookieHeader = cookie;
						},
					},
				}),
			});
			const cachedSessions = () => {
				const db = openSqlite(secondary);
				try {
					return db
						.prepare("SELECT value FROM hobo_better_auth_secondary_kv")
						.all()
						.filter((row) => String(row.value).includes('"session"'));
				} finally {
					db.close();
				}
			};
			const setup = await cli.run(
				makeLoginInput(
					{
						setup: true,
						home,
						workspace: "ws-secondary",
						session: "sess-secondary",
						email: "secondary@hobo.localhost",
						box: "box-secondary",
						storage: "secondary-sqlite",
						"auth-db": join(shared, "auth.sqlite"),
						...chosen,
					},
					cwd,
				),
			);
			expect(setup.ok).toBe(true);
			expect(cachedSessions()).toHaveLength(1);

			const revoked = await cli.run(
				makeLoginInput({ revoke: true, home }, home),
			);
			expect(revoked.data).toMatchObject({ revoked: true });
			expect(cachedSessions()).toHaveLength(0);
		},
	);

	const signIn = async (
		name: string,
		options: (paths: { home: string; shared: string }) => {
			readonly "secondary-db"?: string;
			readonly storage?: string;
		},
	) => {
		const home = makeTempDir(`hobo-alchemy-${name}-`);
		const shared = makeTempDir(`hobo-alchemy-${name}-shared-`);
		const authDb = join(shared, "auth.sqlite");
		let heldCookieHeader: string | null = null;
		const firstKey = "cached-session-signing-secret-at-least-32-chars";
		let signingKey = firstKey;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (secret: string) =>
					secret === "HOBO_AUTH_SECRET" ? signingKey : undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
				},
			}),
		});
		const setup = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: `ws-${name}`,
					session: `sess-${name}`,
					email: `${name}@hobo.localhost`,
					box: `box-${name}`,
					"auth-db": authDb,
					...options({ home, shared }),
				},
				home,
			),
		);
		expect(setup).toMatchObject({ ok: true });
		return {
			home,
			shared,
			signWith: (key = firstKey) => {
				signingKey = key;
			},
			revoke: (
				more: {
					readonly "secondary-db"?: string;
					readonly issuer?: string;
				} = {},
			) => cli.run(makeLoginInput({ revoke: true, home, ...more }, home)),
			setup: (more: { readonly "secondary-db": string }) =>
				cli.run(
					makeLoginInput(
						{
							setup: true,
							home,
							workspace: `ws-${name}`,
							session: `sess-${name}`,
							email: `${name}@hobo.localhost`,
							box: `box-${name}`,
							"auth-db": authDb,
							...more,
						},
						home,
					),
				),
			resume: () => cli.run(makeLoginInput({ resume: true, home }, home)),
			authDb,
			sessions: () => {
				const db = openSqlite(authDb);
				try {
					return db.prepare('SELECT id FROM "session"').all().length;
				} finally {
					db.close();
				}
			},
		};
	};

	it.each([
		["a cache left in HOBO_HOME", false],
		["the cache in use", true],
	])(
		"ends the session when %s is broken, and confirms it once that file is gone",
		async (_, inUse) => {
			const box = await signIn(`broken-${inUse}`, () =>
				inUse ? { storage: "secondary-sqlite" } : {},
			);
			const broken = join(
				inUse ? box.shared : box.home,
				"better-auth-secondary.sqlite",
			);
			for (const suffix of ["-wal", "-shm"])
				rmSync(`${broken}${suffix}`, { force: true });
			writeFileSync(broken, "not a database".repeat(100));
			expect(box.sessions()).toBe(1);

			const first = await box.revoke();
			expect(first.code).toBe("HOBO_AUTH_REVOCATION_UNCONFIRMED");
			expect(first.message).toContain(broken);
			expect(box.sessions()).toBe(0);

			rmSync(broken);
			expect((await box.revoke()).data).toMatchObject({ revoked: true });
		},
		60_000,
	);

	it("asks for the secondary store when an older profile does not record it", async () => {
		const box = await signIn("unrecorded", ({ shared }) => ({
			storage: "secondary-sqlite",
			"secondary-db": join(shared, "custom.sqlite"),
		}));
		const path = join(box.home, "profile.json");
		const { alchemyAuth, ...profile } = JSON.parse(readFileSync(path, "utf8"));
		const { secondaryDbPath, ...older } = alchemyAuth;
		writeFileSync(path, JSON.stringify({ ...profile, alchemyAuth: older }));

		expect(await box.resume()).toMatchObject({ ok: true });
		const first = await box.revoke();
		expect(first.code).toBe("HOBO_AUTH_REVOCATION_UNCONFIRMED");
		expect(first.message).toContain("--secondary-db");
		const mistyped = await box.revoke({
			"secondary-db": `${secondaryDbPath}-typo`,
		});
		expect(mistyped.message).toContain(`${secondaryDbPath}-typo`);
		const second = await box.revoke({ "secondary-db": secondaryDbPath });
		expect(second.data).toMatchObject({ revoked: true });
		const cache = openSqlite(secondaryDbPath);
		try {
			expect(
				cache
					.prepare("SELECT value FROM hobo_better_auth_secondary_kv")
					.all()
					.filter((row) => String(row.value).includes('"session"')),
			).toEqual([]);
		} finally {
			cache.close();
		}
	}, 60_000);

	it("clears a store given without --storage, also after a resume", async () => {
		const box = await signIn("path-only", () => ({}));
		const cachePath = join(box.shared, "extra.sqlite");
		expect(await box.setup({ "secondary-db": cachePath })).toMatchObject({
			ok: true,
		});
		expect(await box.resume()).toMatchObject({ ok: true });
		const cached = () => {
			const cache = openSqlite(cachePath);
			try {
				return cache
					.prepare("SELECT value FROM hobo_better_auth_secondary_kv")
					.all()
					.filter((row) => String(row.value).includes('"session"')).length;
			} finally {
				cache.close();
			}
		};
		expect(cached()).toBe(1);
		expect((await box.revoke()).data).toMatchObject({ revoked: true });
		expect(cached()).toBe(0);
	}, 60_000);

	it("confirms once a broken store the user named is deleted", async () => {
		const box = await signIn("named-broken", () => ({}));
		const named = join(box.shared, "named.sqlite");
		writeFileSync(named, "not a database".repeat(100));
		const first = await box.revoke({ "secondary-db": named });
		expect(first.message).toContain(named);
		rmSync(named);
		const second = await box.revoke({ "secondary-db": named });
		expect(second.data).toMatchObject({ revoked: true });
	}, 60_000);

	it("still signs out when it cannot keep a record", async () => {
		const box = await signIn("no-record", () => ({}));
		writeFileSync(join(box.home, "ended-auth-sessions"), "");
		expect((await box.revoke()).data).toMatchObject({ revoked: true });
		expect(box.sessions()).toBe(0);
	}, 60_000);

	it("clears a session that only the cache still holds", async () => {
		const box = await signIn("cache-only", () => ({
			storage: "secondary-sqlite",
		}));
		const auth = openSqlite(box.authDb);
		auth.exec('DELETE FROM "session"');
		auth.close();
		const revoked = await box.revoke();
		expect(revoked.code).toBe("HOBO_AUTH_REVOCATION_UNCONFIRMED");
		const cache = openSqlite(join(box.shared, "better-auth-secondary.sqlite"));
		try {
			expect(
				cache
					.prepare("SELECT value FROM hobo_better_auth_secondary_kv")
					.all()
					.filter((row) => String(row.value).includes('"session"')),
			).toEqual([]);
		} finally {
			cache.close();
		}
	}, 60_000);

	it("stays unconfirmed while a recorded cache cannot be reached", async () => {
		const box = await signIn("unreachable", ({ shared }) => ({
			storage: "secondary-sqlite",
			"secondary-db": join(shared, "volume", "cache.sqlite"),
		}));
		const volume = join(box.shared, "volume");
		renameSync(volume, `${volume}-away`);
		const first = await box.revoke();
		expect(first.code).toBe("HOBO_AUTH_REVOCATION_UNCONFIRMED");
		expect(first.message).toContain(join(volume, "cache.sqlite"));
		rmSync(volume, { recursive: true, force: true });
		renameSync(`${volume}-away`, volume);
		expect((await box.revoke()).data).toMatchObject({ revoked: true });
	}, 60_000);

	it("pairs an auth store only with its own secondary store", async () => {
		const home = makeTempDir("hobo-alchemy-pair-");
		const opened: string[] = [];
		const other = makeTempDir("hobo-alchemy-pair-other-");
		let heldCookieHeader: string | null = null;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET"
						? "paired-store-signing-secret-at-least-32-chars"
						: undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
				},
			}),
		});
		const setup = (directory: string, name: string) =>
			cli.run(
				makeLoginInput(
					{
						setup: true,
						home,
						workspace: `ws-pair-${name}`,
						session: `sess-pair-${name}`,
						email: "pair@hobo.localhost",
						box: "box-pair",
						storage: "secondary-sqlite",
						"auth-db": join(directory, "auth.sqlite"),
					},
					home,
				),
			);
		for (const [name, directory] of [
			["first", home],
			["second", other],
		] as const) {
			expect(await setup(directory, name)).toMatchObject({ ok: true });
			opened.push(loadHoboProfile(home)?.alchemyAuth?.secondaryDbPath ?? "");
		}
		expect(opened).toEqual([
			join(home, "better-auth-secondary.sqlite"),
			join(other, "better-auth-secondary.sqlite"),
		]);

		const local = await cli.run(
			makeLoginInput({ resume: true, home, storage: "sqlite-shared" }, home),
		);
		expect(local.ok).toBe(true);
		const caches = [home, other].map((directory) =>
			join(directory, "better-auth-secondary.sqlite"),
		);
		const cached = () =>
			caches.map((path) => {
				const db = openSqlite(path);
				try {
					return db
						.prepare("SELECT value FROM hobo_better_auth_secondary_kv")
						.all()
						.filter((row) => String(row.value).includes('"session"')).length;
				} finally {
					db.close();
				}
			});
		expect(cached()[1]).toBe(1);
		const revoked = await cli.run(makeLoginInput({ revoke: true, home }, home));
		expect(revoked.data).toMatchObject({ revoked: true });
		expect(cached()[1]).toBe(0);
	});

	it.each([
		["another issuer", { issuer: "https://auth.example.test" }, undefined],
		[
			"another signing key",
			{},
			"another-signing-secret-at-least-32-characters",
		],
	])(
		"does not confirm a revoke with %s while the auth store still has the session",
		async (what, flags, key) => {
			const box = await signIn(
				`still-stored-${what.replaceAll(" ", "-")}`,
				() => ({}),
			);
			const inStore = (sql: string) => {
				const db = openSqlite(box.authDb);
				try {
					db.exec(sql);
				} finally {
					db.close();
				}
			};
			const unconfirmed = {
				ok: false,
				code: "HOBO_AUTH_REVOCATION_UNCONFIRMED",
			};
			inStore(
				`CREATE TRIGGER keep_session BEFORE DELETE ON "session" BEGIN SELECT RAISE(ABORT, 'refused'); END`,
			);
			expect(await box.revoke()).toMatchObject(unconfirmed);
			inStore("DROP TRIGGER keep_session");
			box.signWith(key);
			expect(await box.revoke(flags)).toMatchObject(unconfirmed);
			expect(box.sessions()).toBe(1);
			box.signWith();
			expect((await box.revoke()).data).toMatchObject({ revoked: true });
			expect(box.sessions()).toBe(0);
			expect((await box.resume()).ok).toBe(false);
		},
		120_000,
	);

	it("fails closed when owner://HOBO_AUTH_SECRET rotates underneath an existing session", async () => {
		const home = makeTempDir("hobo-alchemy-rotate-");
		let currentSecret = "initial-signing-secret-value-at-least-32-chars";
		let heldCookieHeader: string | null = null;
		const deps = {
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET" ? currentSecret : undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
				},
			}),
		};
		const cli = createBrokerAwareLoginCommand(deps);
		const setup = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: "ws-rotate-e2e",
					session: "sess-rotate-e2e",
					email: "rotate@hobo.localhost",
					box: "box-rotate-1",
				},
				home,
			),
		);
		expect(setup.ok).toBe(true);

		currentSecret = "rotated-signing-secret-value-at-least-32-chars";
		const resumeAfterRotate = await cli.run(
			makeLoginInput({ resume: true, home }, home),
		);
		expect(resumeAfterRotate.ok).toBe(false);
		expect(resumeAfterRotate.code).toBe(
			"HOBO_AUTH_BETTER_AUTH_SESSION_INVALID",
		);
	});

	it("reports an unconfirmed sign-out, not a revoke, when HoBo holds no Better Auth session cookie", async () => {
		const home = makeTempDir("hobo-alchemy-unconfirmed-");
		let heldCookieHeader: string | null = null;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET"
						? "unconfirmed-signing-secret-value-at-least-32-chars"
						: undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
				},
			}),
		});
		const setup = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: "ws-unconfirmed",
					session: "sess-unconfirmed",
					email: "unconfirmed@hobo.localhost",
					box: "box-unconfirmed-1",
				},
				home,
			),
		);
		expect(setup.ok).toBe(true);
		heldCookieHeader = null;
		const revoke = await cli.run(makeLoginInput({ revoke: true, home }, home));
		expect(revoke.ok).toBe(false);
		expect(revoke.code).toBe("HOBO_AUTH_REVOCATION_UNCONFIRMED");
		expect(revoke.message).not.toContain("Revoked");
		expect(revoke.data).toMatchObject({
			authMethod: "alchemy-revoke",
			revoked: false,
			revocation: "unknown",
			sessionId: "sess-unconfirmed",
		});
	});

	it("finishes a revocation that an earlier process committed but never delivered, and never signs out another session for it", async () => {
		const home = makeTempDir("hobo-alchemy-undelivered-");
		const signingSecret = "undelivered-signing-secret-value-at-least-32-chars";
		const email = "undelivered@hobo.localhost";
		let heldCookieHeader: string | null = null;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET" ? signingSecret : undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
					clearSessionCookie: () => {
						heldCookieHeader = null;
					},
				},
			}),
		});
		const setup = (session: string) =>
			cli.run(
				makeLoginInput(
					{
						setup: true,
						home,
						workspace: "ws-undelivered",
						session,
						email,
						box: "box-undelivered-1",
					},
					home,
				),
			);
		expect((await setup("sess-first")).ok).toBe(true);
		const firstCookie = heldCookieHeader;
		await revokeAndStopBeforeTheIssuerAnswers(
			home,
			signingSecret,
			"sess-first",
			email,
		);

		heldCookieHeader = null;
		expect((await setup("sess-second")).ok).toBe(true);
		const secondCookie = heldCookieHeader;
		expect(secondCookie).not.toBe(firstCookie);
		const resume = () => cli.run(makeLoginInput({ resume: true, home }, home));
		expect((await resume()).ok).toBe(true);
		expect((await resume()).ok).toBe(true);

		heldCookieHeader = firstCookie;
		const revoke = () =>
			cli.run(
				makeLoginInput({ revoke: true, home, session: "sess-first" }, home),
			);
		const finished = await revoke();
		expect(finished.data).toMatchObject({
			revoked: true,
			revocation: "revoked",
			sessionId: "sess-first",
		});

		heldCookieHeader = secondCookie;
		expect((await revoke()).data).toMatchObject({ revoked: true });
		expect(heldCookieHeader).toBe(secondCookie);
		expect((await resume()).ok).toBe(true);
	});

	it("supports idempotent re-setup refresh, post-revoke re-establishment, and rejects unknown flags fail-closed", async () => {
		const home = makeTempDir("hobo-alchemy-resetup-");
		let heldCookieHeader: string | null = null;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET"
						? "resetup-signing-secret-value-at-least-32-chars"
						: undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
					clearSessionCookie: () => {
						heldCookieHeader = null;
					},
				},
			}),
		});

		const invalidVault = await cli.run(
			makeLoginInput({ setup: true, home, "vault-provider": "bogus" }, home),
		);
		expect(invalidVault.ok).toBe(false);
		expect(invalidVault.code).toBe("HOBO_AUTH_INVALID_FLAG");

		const invalidStorage = await cli.run(
			makeLoginInput({ setup: true, home, storage: "bogus" }, home),
		);
		expect(invalidStorage.ok).toBe(false);
		expect(invalidStorage.code).toBe("HOBO_AUTH_INVALID_FLAG");

		const firstSetup = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: "ws-resetup-1",
					session: "sess-resetup-1",
					email: "resetup@hobo.localhost",
					box: "box-resetup-1",
				},
				home,
			),
		);
		expect(firstSetup.ok).toBe(true);

		const refreshedSetup = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: "ws-resetup-1",
					session: "sess-resetup-1",
					email: "resetup@hobo.localhost",
					box: "box-resetup-1",
				},
				home,
			),
		);
		expect(refreshedSetup.ok).toBe(true);
		expect(refreshedSetup.data).toMatchObject({
			sessionId: "sess-resetup-1",
			workspacePhase: "Ready",
		});

		const revoked = await cli.run(makeLoginInput({ revoke: true, home }, home));
		expect(revoked.ok).toBe(true);

		const reestablished = await cli.run(
			makeLoginInput(
				{
					setup: true,
					home,
					workspace: "ws-resetup-1",
					session: "sess-resetup-1",
					email: "resetup@hobo.localhost",
					box: "box-resetup-1",
				},
				home,
			),
		);
		expect(reestablished.ok).toBe(true);
		expect(reestablished.data).toMatchObject({
			workspacePhase: "Ready",
		});
		const resumedFresh = await cli.run(
			makeLoginInput({ resume: true, home }, home),
		);
		expect(resumedFresh.ok).toBe(true);
	});

	it("recovers after a refused store and migrates the store of a Ready workspace", async () => {
		const home = makeTempDir("hobo-alchemy-ready-store-");
		let heldCookieHeader: string | null = null;
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (name: string) =>
					name === "HOBO_AUTH_SECRET"
						? "ready-store-signing-secret-at-least-32-chars"
						: undefined,
				sessionCustody: {
					getSessionCookie: () => heldCookieHeader,
					putSessionCookie: (cookie: string) => {
						heldCookieHeader = cookie;
					},
				},
			}),
		});
		const setup = () =>
			cli.run(
				makeLoginInput(
					{
						setup: true,
						home,
						workspace: "ws-ready-store",
						session: "sess-ready-store",
						email: "ready-store@hobo.localhost",
						box: "box-ready-store",
					},
					home,
				),
			);
		const store = (sql: string) => {
			const db = openSqlite(join(home, "better-auth.sqlite"));
			try {
				return db.prepare(sql).all();
			} finally {
				db.close();
			}
		};
		const sessionIndex =
			"SELECT name FROM sqlite_master WHERE name = 'session_userId_idx'";

		store('CREATE TABLE "user" ("id" text primary key)');
		expect((await setup()).code).toBe("HOBO_AUTH_STORE_NOT_READY");
		store('DROP TABLE "user"');
		expect((await setup()).data).toMatchObject({ workspacePhase: "Ready" });
		store('DROP INDEX "session_userId_idx"');
		expect((await setup()).data).toMatchObject({ workspacePhase: "Ready" });
		expect(store(sessionIndex)).toHaveLength(1);

		store('DROP INDEX "session_userId_idx"');
		store('DROP INDEX "account_userId_idx"');
		store('CREATE INDEX "account_userId_idx" ON "account" (lower("userId"))');
		const refused = await setup();
		expect(refused.ok).toBe(false);
		expect(refused.code).toBe("HOBO_AUTH_STORE_NOT_READY");
		expect(store(sessionIndex)).toHaveLength(0);
	});
});
