import { create } from "@bufbuild/protobuf";
import { type PrincipalRef, parseTenantId, type TenantId } from "@hobo/core";
import {
	type AuthorityRuntime,
	createAuthorityHandler,
	createStatusFeed,
	type SignInPart,
} from "@hobo/fleet-authority";
import {
	ApprovalMode,
	type AuthorityBus,
	type Clock,
	CoordinationMode,
	DeviceClass,
	type EnrollmentAuthority,
	type FleetBus,
	type FleetBusConnector,
	type FleetEventStore,
	FleetRecordSchema,
	type Outcome,
	type Role,
	TokenCreateRequestSchema,
	type VerifiedToken,
} from "@hobo/fleet-core";
import { createMemoryCredentialIssuer } from "@hobo/fleet-core/keys";
import { createTestAuthority } from "@hobo/fleet-core/testing";

export const AUTHORITY_ORIGIN = "https://authority.fleet.test";
export const TENANT: TenantId = parseTenantId("test");
export const FLEET = "hobo";
const ADMIN: PrincipalRef = { kind: "user", id: "admin" };

async function noSignIn<T>(): Promise<Outcome<T>> {
	return {
		ok: false,
		error: {
			code: "unavailable",
			message: "the box world signs in through createTestAuthority",
		},
	};
}

const SIGN_IN_REFUSED: SignInPart = {
	start: noSignIn,
	device: noSignIn,
	callback: noSignIn,
	approval: noSignIn,
	approve: noSignIn,
	complete: noSignIn,
	poll: noSignIn,
	refresh: noSignIn,
};

function authorityFetch(
	authority: EnrollmentAuthority,
	bus: AuthorityBus,
	store: FleetEventStore,
	now: Clock,
): typeof fetch {
	const runtime: AuthorityRuntime = {
		authority,
		signIn: SIGN_IN_REFUSED,
		status: createStatusFeed({ store, now, log: () => {} }),
		ready: () => true,
		start() {},
		tickOnce: () => authority.tick(),
		async stop() {},
	};
	const handle = createAuthorityHandler({
		runtime,
		issuer: AUTHORITY_ORIGIN,
		sessionKey: new Uint8Array(32).fill(7),
		credentials: createMemoryCredentialIssuer(now),
		store,
		registry: () => bus.registry,
		replay: bus.replay,
		now,
		log: () => {},
	});
	return async (input, init) => {
		const request = new Request(input, init);
		if (new URL(request.url).origin !== AUTHORITY_ORIGIN)
			throw new TypeError(`unexpected origin ${new URL(request.url).origin}`);
		return handle(request);
	};
}

function memoryConnector(bus: AuthorityBus): FleetBusConnector {
	return {
		async connect(input) {
			await input.ticket();
			let closed = false;
			const connection: FleetBus = {
				registry: bus.registry,
				observations: bus.observations,
				claims: bus.claims,
				offers: bus.offers,
				submissions: bus.submissions,
				orders: bus.orders,
				events: bus.events,
				control: bus.control,
				relay: bus.relay,
				status: () => (closed ? "closed" : "connected"),
				async close() {
					closed = true;
				},
			};
			return connection;
		},
	};
}

export async function boxWorld(
	now: Clock,
	options: Readonly<{ allowHostDocker: boolean }> = { allowHostDocker: false },
) {
	const composed = await createTestAuthority(now);
	await composed.signInAs(ADMIN, ["fleet-admin"]);
	const admin: VerifiedToken = {
		kind: "person",
		principal: ADMIN,
		tenant: TENANT,
		tags: ["fleet-admin"],
		jkt: "admin-key",
		expiresAtMs: now() + 24 * 3_600_000,
	};
	const defined = await composed.authority.defineFleet(
		create(FleetRecordSchema, {
			fleetId: FLEET,
			tenant: TENANT,
			owner: "user:admin",
			coordination: CoordinationMode.MANY_ACTIVE,
			policy: {
				approval: ApprovalMode.AUTO_OWNER,
				allowHostDocker: options.allowHostDocker,
				allowedClasses: options.allowHostDocker ? [DeviceClass.DEDICATED] : [],
			},
		}),
		admin,
	);
	if (!defined.ok) throw new Error(`defineFleet: ${defined.error.message}`);
	const token = async (name: string, roles: readonly Role[]) => {
		const issued = await composed.authority.issueToken(
			create(TokenCreateRequestSchema, {
				fleet: FLEET,
				name,
				displayName: name,
				deviceClass: DeviceClass.DEDICATED,
				roles: [...roles],
				ttlSeconds: 900,
			}),
			admin,
		);
		if (!issued.ok) throw new Error(`issueToken: ${issued.error.message}`);
		return issued.value.token;
	};
	return {
		...composed,
		fetch: authorityFetch(
			composed.authority,
			composed.bus,
			composed.store,
			now,
		),
		connector: memoryConnector(composed.bus),
		token,
	};
}
