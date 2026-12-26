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
import { recordEndedAuthSession } from "../src/ended-auth-session.js";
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
					"auth-db": sharedAuthDb,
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
					"auth-db": sharedAuthDb,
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
					"auth-db": sharedAuthDb,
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

	const signIn = async (name: string) => {
		const home = makeTempDir(`hobo-alchemy-${name}-`);
		const shared = makeTempDir(`hobo-alchemy-${name}-shared-`);
		const authDb = join(shared, "auth.sqlite");
		let heldCookieHeader: string | null = null;
		let refuse: "read" | "write" | undefined;
		const firstKey = "cached-session-signing-secret-at-least-32-chars";
		const secrets = new Map([
			["HOBO_AUTH_SECRET", firstKey],
			["HOBO_AUTH_OWNER_PASSCODE", "synthetic-owner-passcode"],
		]);
		const cli = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			alchemyAuth: () => ({
				resolveOwnerSecret: (secret: string) => secrets.get(secret),
				sessionCustody: {
					getSessionCookie: () => {
						if (refuse === "read")
							throw new Error("owner store refused the read");
						return heldCookieHeader;
					},
					putSessionCookie: (cookie: string) => {
						if (refuse === "write")
							throw new Error("owner store refused the write");
						heldCookieHeader = cookie;
					},
				},
			}),
		});
		const setup = (path = authDb) =>
			cli.run(
				makeLoginInput(
					{
						setup: true,
						home,
						workspace: `ws-${name}`,
						session: `sess-${name}`,
						email: `${name}@hobo.localhost`,
						box: `box-${name}`,
						"auth-db": path,
					},
					home,
				),
			);
		const first = await setup();
		expect(first).toMatchObject({ ok: true });
		expect(first.data).not.toHaveProperty("previousSession");
		return {
			home,
			setup,
			refuseCookies: (what?: "read" | "write") => {
				refuse = what;
			},
			signWith: (key = firstKey) => {
				secrets.set("HOBO_AUTH_SECRET", key);
			},
			revoke: (more: { readonly issuer?: string } = {}) =>
				cli.run(makeLoginInput({ revoke: true, home, ...more }, home)),
			resume: () => cli.run(makeLoginInput({ resume: true, home }, home)),
			authDb,
			sessions: (path = authDb) => {
				const db = openSqlite(path);
				try {
					return db.prepare('SELECT id FROM "session"').all().length;
				} finally {
					db.close();
				}
			},
		};
	};

	it("still signs out when it cannot keep a record", async () => {
		const box = await signIn("no-record");
		writeFileSync(join(box.home, "ended-auth-sessions"), "");
		expect((await box.revoke()).data).toMatchObject({ revoked: true });
		expect(box.sessions()).toBe(0);
	}, 60_000);

	it.each(["with the same key", "after its signing key rotated"])(
		"signs out the previous session when setup runs again %s",
		async (when) => {
			const box = await signIn(when.replaceAll(" ", "-"));
			if (when.includes("rotated"))
				box.signWith("another-signing-secret-at-least-32-characters");
			expect(await box.setup()).toMatchObject({
				ok: true,
				data: { previousSession: "revoked" },
			});
			expect(box.sessions()).toBe(1);
			expect(await box.resume()).toMatchObject({ ok: true });
			expect((await box.revoke()).data).toMatchObject({ revoked: true });
			expect(box.sessions()).toBe(0);
		},
	);

	it("signs out the previous session in the auth store it came from, and says when it cannot", async () => {
		const box = await signIn("moved");
		const moved = join(box.home, "moved.sqlite");
		expect((await box.setup(moved)).data).toMatchObject({
			previousSession: "revoked",
		});
		expect([box.sessions(), box.sessions(moved)]).toEqual([0, 1]);

		renameSync(moved, join(box.home, "renamed.sqlite"));
		expect(
			(await box.setup(join(box.home, "renamed.sqlite"))).data,
		).toMatchObject({ previousSession: "revoked" });

		rmSync(join(box.home, "renamed.sqlite"));
		const lost = await box.setup();
		expect(lost).toMatchObject({
			ok: true,
			data: { previousSession: "unknown" },
		});
		expect(lost.message).toContain("renamed.sqlite is missing");
	});

	it.each(["read", "write"] as const)(
		"keeps the held session when the owner store refuses the cookie %s",
		async (what) => {
			const box = await signIn(`refused-${what}`);
			box.refuseCookies(what);
			await expect(box.setup()).rejects.toThrow(`refused the ${what}`);
			expect(box.sessions()).toBe(1);
			box.refuseCookies();
			expect(await box.resume()).toMatchObject({ ok: true });
		},
	);

	it("reports a previous session from another HoBo home that it cannot find", async () => {
		const box = await signIn("other-home");
		rmSync(join(box.home, "profile.json"));
		const elsewhere = await box.setup(join(box.home, "own.sqlite"));
		expect(elsewhere).toMatchObject({
			ok: true,
			data: { previousSession: "unknown" },
		});
		expect(elsewhere.message).toContain("own.sqlite");
		expect(box.sessions()).toBe(1);
	});

	it("says nothing about a previous session that already ended", async () => {
		const box = await signIn("ended");
		const db = openSqlite(box.authDb);
		try {
			db.prepare('DELETE FROM "session"').run();
		} finally {
			db.close();
		}
		const again = await box.setup();
		expect(again).toMatchObject({ ok: true });
		expect(again.data).not.toHaveProperty("previousSession");
	});

	it("refuses a session that another box signed out", async () => {
		const box = await signIn("elsewhere");
		expect(await box.resume()).toMatchObject({ ok: true });
		const db = openSqlite(box.authDb);
		try {
			db.prepare('DELETE FROM "session"').run();
		} finally {
			db.close();
		}
		expect(await box.resume()).toMatchObject({
			ok: false,
			code: "HOBO_AUTH_BETTER_AUTH_SESSION_INVALID",
		});
	});

	it("confirms a revoke that stopped after the store ended the session", async () => {
		const box = await signIn("interrupted");
		const profile = loadHoboProfile(box.home)?.alchemyAuth;
		const db = openSqlite(box.authDb);
		try {
			const row = db.prepare('SELECT id FROM "session"').get();
			recordEndedAuthSession(box.home, {
				handleDigest: profile?.handleDigest ?? "",
				issuerSessionId: String(row?.id),
				authDbPath: box.authDb,
			});
			db.prepare('DELETE FROM "session"').run();
		} finally {
			db.close();
		}
		expect((await box.revoke()).data).toMatchObject({
			revoked: true,
			revocation: "already-gone",
		});
	});

	it("loads a profile that names the removed session cache", async () => {
		const box = await signIn("older");
		const path = join(box.home, "profile.json");
		const { alchemyAuth, ...profile } = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(
			path,
			JSON.stringify({
				...profile,
				alchemyAuth: {
					...alchemyAuth,
					storageKind: "secondary-sqlite",
					secondaryDbPath: join(box.home, "better-auth-secondary.sqlite"),
				},
			}),
		);
		expect(loadHoboProfile(box.home)?.alchemyAuth?.storageKind).toBe(
			"sqlite-shared",
		);
		expect(await box.resume()).toMatchObject({ ok: true });
		expect((await box.revoke()).data).toMatchObject({ revoked: true });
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
			const box = await signIn(`still-stored-${what.replaceAll(" ", "-")}`);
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

		for (const storage of ["bogus", "secondary-sqlite"]) {
			const invalidStorage = await cli.run(
				makeLoginInput({ setup: true, home, storage }, home),
			);
			expect(invalidStorage.ok).toBe(false);
			expect(invalidStorage.code).toBe("HOBO_AUTH_INVALID_FLAG");
		}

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
