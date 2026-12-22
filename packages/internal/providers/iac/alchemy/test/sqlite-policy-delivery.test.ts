import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Domain from "@alchemy.run/domain";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
	AuthOnboardingApi,
	AuthSessionId,
	authSessionClient,
	BetterAuthIssuerPort,
	BoxId,
	IssuerOrigin,
	NonEmptyReason,
	OwnerVaultPort,
	ownerActor,
	PrincipalId,
	SessionHandleDigest,
	SigningKeyFingerprint,
	TtlSeconds,
	WorkspaceAuthId,
} from "../src/domain/identity/index.js";
import { readCheckpoint } from "../src/host/checkpoint.js";
import {
	createAuthOnboardingSqliteLayer,
	createSignedAuthSessionMiddlewareLayer,
	signAuthActorProof,
} from "../src/host/identity/index.js";
import {
	createSqliteDomainPlatform,
	DomainDeliveries,
} from "../src/host/sqlite/domain-platform.js";
import type { SqliteDriver } from "../src/host/sqlite/driver.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

const DoorId = Schema.String.pipe(Schema.brand("DoorId"));

class DoorGranted extends Domain.Event("DoorGranted", {}) {}
class DoorRevoked extends Domain.Event("DoorRevoked", {}) {}

class GrantDoor extends Domain.Command("GrantDoor", {
	input: { aggregateId: DoorId },
	events: [DoorGranted],
	rejects: [],
}) {}

class RevokeDoor extends Domain.Command("RevokeDoor", {
	input: { aggregateId: DoorId },
	events: [DoorRevoked],
	rejects: [],
}) {}

class Door extends Domain.Aggregate("Door", {
	id: DoorId,
	state: Schema.Struct({ open: Schema.Boolean }),
	initial: { open: false },
	keyOf: (command) => command.aggregateId,
	commands: [GrantDoor, RevokeDoor],
	decide: {
		GrantDoor: () => [new DoorGranted()],
		RevokeDoor: () => [new DoorRevoked()],
	},
	evolve: {
		DoorGranted: () => ({ open: true }),
		DoorRevoked: () => ({ open: false }),
	},
}) {}

class DoorView extends Domain.View("DoorView", {
	from: [Door],
	key: Door,
	state: Schema.Struct({ open: Schema.Boolean }),
	initial: { open: false },
	evolve: {
		DoorGranted: () => ({ open: true }),
		DoorRevoked: () => ({ open: false }),
	},
}) {}

class EnforceDoorPolicy extends Domain.Policy("EnforceDoorPolicy", {
	from: Door,
	on: [DoorGranted, DoorRevoked],
}) {}

class Doors extends Domain.Model("Doors", {
	aggregates: [Door],
	views: [DoorView],
	policies: [EnforceDoorPolicy],
}) {}

type Enforce = (entry: string) => Effect.Effect<void>;

function doorsLayer(driver: SqliteDriver, enforce: Enforce) {
	return Doors.layer(
		EnforceDoorPolicy.toLayer(
			Effect.succeed(({ source, event }) =>
				enforce(`${source.id}:${event._tag}`),
			),
		),
	).pipe(Layer.provideMerge(createSqliteDomainPlatform(driver)));
}

const frontDoor = DoorId.make("front");
const backDoor = DoorId.make("back");
const pending = {
	_tag: "DeliveryPending",
	targets: ["EnforceDoorPolicy"],
};
const delivered = { _tag: "Delivered" };

const runWithTestClock = <A, E>(program: Effect.Effect<A, E>): Promise<A> =>
	Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));

const advance = (seconds: number) =>
	Effect.gen(function* () {
		for (let second = 0; second < seconds; second += 1) {
			yield* Effect.promise(
				() => new Promise((resolve) => setImmediate(resolve)),
			);
			yield* TestClock.adjust("1 second");
		}
		yield* Effect.promise(
			() => new Promise((resolve) => setImmediate(resolve)),
		);
	});

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function databasePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-sqlite-policy-delivery-"));
	tempDirs.push(dir);
	return join(dir, "doors.sqlite");
}

describe("SQLite policy delivery", () => {
	it("answers a session revocation at once and reports it pending until the issuer confirms", async () => {
		const key = Redacted.make("hobo-test-auth-rpc-signing-key-32bytes");
		const fingerprint = SigningKeyFingerprint.make(
			"sha256:0123456789abcdef0123456789abcdef",
		);
		const sessionId = AuthSessionId.make("s");
		let issuerReachable = false;
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		const world = createAuthOnboardingSqliteLayer(
			driver,
			OwnerVaultPort.toLayer(
				Effect.succeed({
					verifyKeyLocator: () =>
						Effect.succeed({
							signingKeyFingerprint: fingerprint,
							reusableAcrossBoxes: true,
						}),
					invalidateCachedAccess: () => Effect.succeed({ invalidated: true }),
				}),
			),
			BetterAuthIssuerPort.toLayer(
				Effect.succeed({
					bootstrapIssuer: ({ signingKeyFingerprint }) =>
						Effect.succeed({ migrationsApplied: true, signingKeyFingerprint }),
					verifySessionHandle: () =>
						Effect.succeed({
							active: true,
							principalId: PrincipalId.make("user:o"),
						}),
					revokeSessionHandle: () =>
						Effect.sync(() => {
							return { revoked: issuerReachable };
						}),
				}),
			),
			createSignedAuthSessionMiddlewareLayer(key),
		);
		await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* AuthOnboardingApi.clientInProcess.pipe(
					Effect.provide(
						authSessionClient(
							signAuthActorProof(ownerActor(PrincipalId.make("user:o")), key),
						),
					),
				);
				yield* client.EstablishAuthSession({
					aggregateId: sessionId,
					workspaceId: WorkspaceAuthId.make("w"),
					issuerOrigin: IssuerOrigin.make("https://auth.example"),
					handleDigest: SessionHandleDigest.make(
						"sha256:aabbccddeeff00112233445566778899",
					),
					signingKeyFingerprint: fingerprint,
					boxId: BoxId.make("b"),
					ttlSeconds: TtlSeconds.make(3600),
					allowCrossBoxReuse: false,
				});
				const before = yield* Clock.currentTimeMillis;
				const revoke = yield* client
					.RevokeAuthSession({
						aggregateId: sessionId,
						reason: NonEmptyReason.make("logout"),
					})
					.pipe(
						Effect.flatMap((receipt) =>
							Clock.currentTimeMillis.pipe(
								Effect.map((answeredAt) => ({
									receipt,
									waited: answeredAt - before,
								})),
							),
						),
						Effect.forkChild({ startImmediately: true }),
					);
				yield* advance(20);
				const { receipt, waited } = yield* Fiber.join(revoke);
				expect(waited).toBe(0);
				const deliveries = yield* DomainDeliveries;
				const checkpoint = readCheckpoint(receipt);
				expect(yield* deliveries.status("AuthOnboarding", checkpoint)).toEqual({
					_tag: "DeliveryPending",
					targets: ["SessionRevocationPolicy"],
				});
				issuerReachable = true;
				yield* advance(20);
				expect(yield* deliveries.status("AuthOnboarding", checkpoint)).toEqual(
					delivered,
				);
			}).pipe(
				Effect.scoped,
				Effect.provide(world),
				Effect.provide(TestClock.layer()),
			),
		);
		driver.close();
	});

	it("answers a repeated command without waiting or enforcing it twice", async () => {
		const enforced: string[] = [];
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		await runWithTestClock(
			Effect.gen(function* () {
				const doors = yield* Door;
				const deliveries = yield* DomainDeliveries;
				const revoke = doors.send(new RevokeDoor({ aggregateId: frontDoor }), {
					commandId: "revoke",
				});
				const first = yield* revoke;
				expect(yield* deliveries.status("Doors", first)).toEqual(pending);
				const repeated = yield* revoke;
				expect(repeated).toEqual(first);
				expect(enforced).toEqual([]);
				yield* advance(10);
				expect(yield* deliveries.status("Doors", first)).toEqual(delivered);
				yield* revoke;
				yield* advance(10);
				expect(enforced).toEqual(["front:DoorRevoked"]);
			}).pipe(
				Effect.provide(
					doorsLayer(driver, (entry) =>
						Effect.sleep("5 seconds").pipe(
							Effect.andThen(Effect.sync(() => enforced.push(entry))),
							Effect.asVoid,
						),
					),
				),
			),
		);
		driver.close();
	});

	it("retries a failed grant in process before it delivers the later revoke", async () => {
		const attempts: string[] = [];
		const enforced: string[] = [];
		let reachable = false;
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		await runWithTestClock(
			Effect.gen(function* () {
				const doors = yield* Door;
				const deliveries = yield* DomainDeliveries;
				const grant = yield* doors.send(
					new GrantDoor({ aggregateId: frontDoor }),
				);
				expect(yield* deliveries.awaitRun("Doors", grant)).toEqual(pending);
				const revoke = yield* doors.send(
					new RevokeDoor({ aggregateId: frontDoor }),
				);
				expect(yield* deliveries.awaitRun("Doors", revoke)).toEqual(pending);
				yield* advance(1);
				expect(attempts).toEqual(["front:DoorGranted", "front:DoorGranted"]);
				expect(yield* deliveries.status("Doors", revoke)).toEqual(pending);
				reachable = true;
				yield* advance(2);
				expect(enforced).toEqual(["front:DoorGranted", "front:DoorRevoked"]);
				expect(yield* deliveries.status("Doors", revoke)).toEqual(delivered);
			}).pipe(
				Effect.provide(
					doorsLayer(driver, (entry) =>
						Effect.sync(() => {
							attempts.push(entry);
							if (!reachable) throw new Error("enforcement point unreachable");
							enforced.push(entry);
						}),
					),
				),
			),
		);
		driver.close();
	});

	it("keeps one unreachable door from delaying another, and keeps views current", async () => {
		const enforced: string[] = [];
		const driver = createNodeSqliteDriver({ path: ":memory:" });
		await runWithTestClock(
			Effect.gen(function* () {
				const doors = yield* Door;
				const views = yield* DoorView;
				const deliveries = yield* DomainDeliveries;
				const stuck = yield* doors.send(
					new GrantDoor({ aggregateId: frontDoor }),
				);
				expect(
					Option.getOrThrow(yield* views.get(Door.ref(frontDoor))),
				).toEqual({ open: true });
				const free = yield* doors.send(
					new RevokeDoor({ aggregateId: backDoor }),
				);
				expect(yield* deliveries.awaitRun("Doors", free)).toEqual(delivered);
				expect(yield* deliveries.status("Doors", stuck)).toEqual(pending);
				expect(enforced).toEqual(["back:DoorRevoked"]);
			}).pipe(
				Effect.provide(
					doorsLayer(driver, (entry) =>
						entry.startsWith("front")
							? Effect.never
							: Effect.sync(() => {
									enforced.push(entry);
								}),
					),
				),
			),
		);
		driver.close();
	});

	it("delivers what a crash left staged, in commit order, without a new command", async () => {
		const path = databasePath();
		const stopped = createNodeSqliteDriver({ path });
		const revoke = await runWithTestClock(
			Effect.gen(function* () {
				const doors = yield* Door;
				yield* doors.send(new GrantDoor({ aggregateId: frontDoor }));
				return yield* doors.send(new RevokeDoor({ aggregateId: frontDoor }));
			}).pipe(Effect.provide(doorsLayer(stopped, () => Effect.never))),
		);
		stopped.close();

		const enforced: string[] = [];
		const restarted = createNodeSqliteDriver({ path });
		await runWithTestClock(
			Effect.gen(function* () {
				const deliveries = yield* DomainDeliveries;
				expect(yield* deliveries.awaitRun("Doors", revoke)).toEqual(delivered);
				expect(enforced).toEqual(["front:DoorGranted", "front:DoorRevoked"]);
			}).pipe(
				Effect.provide(
					doorsLayer(restarted, (entry) =>
						Effect.sync(() => {
							enforced.push(entry);
						}),
					),
				),
			),
		);
		restarted.close();
	});
});
