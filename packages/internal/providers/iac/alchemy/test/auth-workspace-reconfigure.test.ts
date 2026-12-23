import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { afterEach, describe, expect, it } from "vitest";
import {
	AlchemyProfileName,
	AlchemyStageName,
	AuthBasePath,
	AuthOnboardingApi,
	authSessionClient,
	BetterAuthIssuerPort,
	type BetterAuthStorageKind,
	BoxId,
	IssuerBootstrapFailed,
	IssuerOrigin,
	NonEmptyReason,
	OwnerKeyLocator,
	OwnerVaultPort,
	ownerActor,
	PrincipalId,
	SigningKeyFingerprint,
	WorkspaceAuthId,
} from "../src/domain/identity/index.js";
import {
	createAuthOnboardingSqliteLayer,
	createSignedAuthSessionMiddlewareLayer,
	signAuthActorProof,
} from "../src/host/identity/index.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

const SIGNING_KEY = Redacted.make("hobo-test-auth-rpc-signing-key-32bytes");
const FINGERPRINT = SigningKeyFingerprint.make(
	"sha256:0123456789abcdef0123456789abcdef",
);
const WORKSPACE = WorkspaceAuthId.make("ws-reconfigure");
const OWNER = PrincipalId.make("user:owner-reconfigure");

interface Issuer {
	readonly issuerOrigin: string;
	readonly basePath: string;
	readonly storageKind: BetterAuthStorageKind;
}

const INITIAL: Issuer = {
	issuerOrigin: "https://auth.first.example",
	basePath: "/api/auth",
	storageKind: "sqlite-shared",
};

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function openWorkspace() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-reconfigure-"));
	dirs.push(dir);
	const path = join(dir, "domain.sqlite");
	const bootstrapped: Issuer[] = [];
	const held = new Map<number, Promise<void>>();
	let failure: string | undefined;

	const vault = OwnerVaultPort.toLayer(
		Effect.succeed({
			verifyKeyLocator: () =>
				Effect.succeed({
					signingKeyFingerprint: FINGERPRINT,
					reusableAcrossBoxes: true,
				}),
			invalidateCachedAccess: () => Effect.succeed({ invalidated: true }),
		}),
	);
	const issuer = BetterAuthIssuerPort.toLayer(
		Effect.succeed({
			bootstrapIssuer: ({
				issuerOrigin,
				basePath,
				storageKind,
				signingKeyFingerprint,
			}) => {
				if (failure !== undefined) {
					return Effect.fail(
						new IssuerBootstrapFailed({
							issuerOrigin,
							reason: NonEmptyReason.make(failure),
						}),
					);
				}
				bootstrapped.push({ issuerOrigin, basePath, storageKind });
				const settled = held.get(bootstrapped.length) ?? Promise.resolve();
				return Effect.promise(() => settled).pipe(
					Effect.as({ migrationsApplied: true, signingKeyFingerprint }),
				);
			},
			verifySessionHandle: () =>
				Effect.succeed({ active: true, principalId: OWNER }),
			revokeSessionHandle: () => Effect.succeed({ revoked: true }),
		}),
	);

	const run = async <A, E>(
		use: (
			client: Effect.Success<typeof AuthOnboardingApi.clientInProcess>,
		) => Effect.Effect<A, E>,
	) => {
		const driver = createNodeSqliteDriver({ path });
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* AuthOnboardingApi.clientInProcess.pipe(
						Effect.provide(
							authSessionClient(
								signAuthActorProof(ownerActor(OWNER), SIGNING_KEY),
							),
						),
					);
					yield* use(client);
					for (let attempt = 0; attempt < 60; attempt += 1) {
						const view = yield* client.WorkspaceOnboardingView.get(WORKSPACE);
						if (view?._tag === "Ready" || view?._tag === "Suspended") {
							return view;
						}
						yield* Effect.sleep("25 millis");
					}
					return yield* client.WorkspaceOnboardingView.get(WORKSPACE);
				}).pipe(
					Effect.scoped,
					Effect.provide(
						createAuthOnboardingSqliteLayer(
							driver,
							vault,
							issuer,
							createSignedAuthSessionMiddlewareLayer(SIGNING_KEY),
						),
					),
				),
			);
		} finally {
			driver.close();
		}
	};

	return {
		path,
		held,
		run,
		bootstrapped,
		failWith: (reason: string | undefined) => {
			failure = reason;
		},
		begin: () =>
			run((client) =>
				client
					.BeginOnboarding({
						aggregateId: WORKSPACE,
						profileName: AlchemyProfileName.make("default"),
						stage: AlchemyStageName.make("dev"),
						vaultProvider: "owner-store",
						signingKeyLocator: OwnerKeyLocator.make("owner://HOBO_AUTH_SECRET"),
						initialBoxId: BoxId.make("box-1"),
					})
					.pipe(Effect.andThen(configure(client, INITIAL))),
			),
		configure: (next: Issuer) => run((client) => configure(client, next)),
		rotate: () =>
			run((client) =>
				client.RotateSigningKey({
					aggregateId: WORKSPACE,
					nextSigningKeyLocator: OwnerKeyLocator.make(
						"owner://HOBO_AUTH_SECRET_V2",
					),
				}),
			),
	};
}

const configure = (
	client: Effect.Success<typeof AuthOnboardingApi.clientInProcess>,
	issuer: Issuer,
) =>
	client.ConfigureBetterAuthIssuer({
		aggregateId: WORKSPACE,
		issuerOrigin: IssuerOrigin.make(issuer.issuerOrigin),
		basePath: AuthBasePath.make(issuer.basePath),
		storageKind: issuer.storageKind,
	});

describe("reconfiguring an auth workspace", () => {
	it.each<[string, Partial<Issuer>]>([
		["storage", { storageKind: "secondary-sqlite" }],
		["issuer origin", { issuerOrigin: "https://auth.second.example" }],
		["base path", { basePath: "/auth" }],
	])(
		"bootstraps a ready workspace again for a new %s, and back",
		async (_, change) => {
			const workspace = openWorkspace();
			expect(await workspace.begin()).toMatchObject({ _tag: "Ready" });
			const changed = { ...INITIAL, ...change };
			expect(await workspace.configure(changed)).toMatchObject({
				_tag: "Ready",
				...changed,
			});
			expect(await workspace.configure(INITIAL)).toMatchObject({
				_tag: "Ready",
				...INITIAL,
			});
			expect(workspace.bootstrapped).toEqual([INITIAL, changed, INITIAL]);
		},
	);

	it("returns to ready after the signing key is rotated", async () => {
		const workspace = openWorkspace();
		await workspace.begin();
		expect(await workspace.rotate()).toMatchObject({ _tag: "Ready" });
		expect(workspace.bootstrapped).toHaveLength(2);
	});

	it("recovers on the next setup after a bootstrap failed", async () => {
		const workspace = openWorkspace();
		workspace.failWith("store-unavailable");
		expect(await workspace.begin()).toMatchObject({ _tag: "Suspended" });
		workspace.failWith(undefined);
		expect(await workspace.configure(INITIAL)).toMatchObject({ _tag: "Ready" });
	});

	it.each<[string, BetterAuthStorageKind]>([
		["other", "sqlite-local"],
		["the same", "secondary-sqlite"],
	])(
		"does not let a superseded bootstrap with %s settings finish a newer one",
		async (_, storageKind) => {
			const workspace = openWorkspace();
			await workspace.begin();
			let releaseOlder = () => {};
			let releaseNewer = () => {};
			workspace.held.set(
				2,
				new Promise((resolve) => {
					releaseOlder = resolve;
				}),
			);
			workspace.held.set(
				3,
				new Promise((resolve) => {
					releaseNewer = resolve;
				}),
			);
			const older: Issuer = { ...INITIAL, storageKind };
			const newer: Issuer = { ...INITIAL, storageKind: "secondary-sqlite" };
			let afterOlder: string | undefined;
			const view = await workspace.run((client) =>
				Effect.gen(function* () {
					yield* configure(client, older);
					yield* configure(client, newer);
					while (workspace.bootstrapped.length < 3) {
						yield* Effect.sleep("5 millis");
					}
					releaseOlder();
					yield* Effect.sleep("200 millis");
					afterOlder = (yield* client.WorkspaceOnboardingView.get(WORKSPACE))
						?._tag;
					releaseNewer();
				}),
			);
			expect(afterOlder).toBe("ProvisioningIssuer");
			expect(view).toMatchObject({ _tag: "Ready", ...newer });
		},
	);

	it("resumes a bootstrap that an earlier version stored under the workspace id", async () => {
		const workspace = openWorkspace();
		workspace.held.set(1, new Promise(() => {}));
		expect(await workspace.begin()).toMatchObject({
			_tag: "ProvisioningIssuer",
		});
		const database = new DatabaseSync(workspace.path);
		database.exec(`
			UPDATE domain_workflow_pending_runs SET run_key = 'AuthOnboarding/BootstrapAuthWorkspace/${WORKSPACE}';
			UPDATE domain_workflow_executions SET execution_id = '${WORKSPACE}',
				payload_json = json_set(json_remove(payload_json, '$.workspaceId'), '$.key', '${WORKSPACE}');
			DELETE FROM domain_workflow_activity_journal;
		`);
		database.close();
		workspace.held.clear();
		expect(await workspace.run(() => Effect.void)).toMatchObject({
			_tag: "Ready",
			...INITIAL,
		});
	});
});
