import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTenantId } from "@hobo/core";
import { MemberState, Role } from "@hobo/fleet-core";
import {
	Algorithms,
	createCurve,
	createOperator,
	createServer,
	createUser,
	decode,
	encode,
	type KeyPair,
} from "@nats-io/jwt";
import { MatchersV3, MessageProviderPact, Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it } from "vitest";
import { answerCallout } from "../../src/bus/callout.js";
import { mintConnectToken } from "../../src/bus/connect-token.js";
import { tenantKeys, verifyJwt } from "../../src/bus/nats-jwt.js";
import { createTenant } from "../support/fixture.js";

const { integer, regex } = MatchersV3;
const provider = "FleetAuthCallout";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const server = createServer();
const serverXkey = createCurve();
const user = createUser().getPublicKey();
const keys = tenantKeys(
	decoder.decode(createOperator().getSeed()),
	parseTenantId("acme"),
);
const account = keys.account.getPublicKey();
const NONCE = "n-1";

type ConnectOptions = { protocol: number; auth_token?: string };

type Connect = Readonly<{
	member?: Readonly<{ roles?: Role[]; state?: MemberState }>;
	nonce?: string;
	signer?: KeyPair;
}>;

function userOf(jwt: string) {
	const { nats, ...claims } = decode<object>(jwt);
	return { ...claims, nats, natsClaims: Object.keys(nats).sort() };
}

async function answerTo(connect: Connect) {
	const tenant = await createTenant();
	const options: ConnectOptions = { protocol: 1 };
	if (connect.member !== undefined) {
		const device = await tenant.device(connect.member);
		options.auth_token = await mintConnectToken(
			device,
			await tenant.ticket(device),
			encoder.encode(connect.nonce ?? NONCE),
		);
	}
	const signer = connect.signer ?? server;
	const request = await encode(
		Algorithms.v2,
		{
			aud: "nats-authorization-request",
			jti: "r1",
			iat: 1,
			iss: signer.getPublicKey(),
			name: "",
			sub: server.getPublicKey(),
			nats: {
				server_id: { id: server.getPublicKey(), name: "n1", host: "h" },
				user_nkey: user,
				client_info: { nonce: NONCE },
				connect_opts: options,
				type: "authorization_request",
				version: 2,
			},
		},
		signer,
	);
	const seedOf = (pair: KeyPair) => decoder.decode(pair.getSeed());
	const sealed = await answerCallout(
		serverXkey.seal(encoder.encode(request), keys.xkey.getPublicKey()),
		serverXkey.getPublicKey(),
		{
			xkey: keys.xkey,
			accountPublicKey: account,
			accountSigningSeed: seedOf(keys.accountSigning),
			scopedSeeds: {
				observer: seedOf(keys.scoped.observer),
				executor: seedOf(keys.scoped.executor),
				dispatcher: seedOf(keys.scoped.dispatcher),
			},
			registry: tenant.bus.registry,
			replay: tenant.bus.replay,
			incarnation: 3,
			now: tenant.now,
			log: () => {},
		},
	);
	const opened =
		sealed === undefined
			? null
			: serverXkey.open(sealed, keys.xkey.getPublicKey());
	if (opened === null) throw new Error("no answer sealed to the server");
	const token = decoder.decode(opened);
	const { jti: _id, ...claims } = decode<{ jwt?: string }>(token);
	const { jwt } = claims.nats;
	const answer = { signed: verifyJwt(token), ...claims };
	return jwt === undefined ? answer : { ...answer, user: userOf(jwt) };
}

const response = {
	signed: true,
	aud: server.getPublicKey(),
	sub: user,
	iss: keys.accountSigning.getPublicKey(),
	iat: integer(1),
	exp: integer(61),
};
const claims = {
	type: "authorization_response",
	version: 2,
	issuer_account: account,
};
const admitted = (signer: KeyPair) => ({
	...response,
	nats: { ...claims, jwt: regex("^[\\w-]+\\.[\\w-]+\\.[\\w-]+$", "a.b.c") },
	user: {
		sub: user,
		iss: signer.getPublicKey(),
		name: regex("^dev_[0-9a-f]{32}$", `dev_${"0".repeat(32)}`),
		exp: integer(601),
		nats: { type: "user", version: 2, issuer_account: account },
		natsClaims: ["issuer_account", "type", "version"],
	},
});
const refused = (check: string) => ({
	...response,
	nats: { ...claims, error: `refused: ${check}` },
});

const connects: readonly Readonly<{
	from: string;
	connect: Connect;
	gets: ReturnType<typeof admitted> | ReturnType<typeof refused>;
}>[] = [
	{
		from: "an executor",
		connect: { member: { roles: [Role.EXECUTOR] } },
		gets: admitted(keys.scoped.executor),
	},
	{
		from: "a dispatcher",
		connect: { member: { roles: [Role.DISPATCHER] } },
		gets: admitted(keys.scoped.dispatcher),
	},
	{
		from: "an observer",
		connect: { member: { roles: [Role.OBSERVER] } },
		gets: admitted(keys.scoped.observer),
	},
	{
		from: "a revoked device",
		connect: { member: { state: MemberState.REVOKED } },
		gets: refused("not-active"),
	},
	{
		from: "a device that proved another connection's nonce",
		connect: { member: {}, nonce: "n-2" },
		gets: refused("nonce"),
	},
	{
		from: "a client without a connect token",
		connect: {},
		gets: refused("ticket"),
	},
	{
		from: "a device, in a request another server signed",
		connect: { member: {}, signer: createServer() },
		gets: refused("request-signature"),
	},
];

let dir = "";
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "fleet-callout-pact-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it.each(connects)("the server asks about $from", async ({ from, gets }) => {
	await new Pact({ consumer: "NatsServer", provider, dir, logLevel: "error" })
		.addAsynchronousInteraction()
		.expectsToReceive(from, (builder) => builder.withJSONContent(gets))
		.executeTest(async ({ contents }) => {
			const { aud, sub, nats } = JSON.parse(JSON.stringify(contents.content));
			expect({ aud, sub }).toEqual({ aud: server.getPublicKey(), sub: user });
			expect("jwt" in nats).toBe(!("error" in nats));
		});
});

it("the callout gives each of those answers", async () => {
	const files = await readdir(dir);
	expect(files).toHaveLength(1);
	await new MessageProviderPact({
		provider,
		logLevel: "error",
		pactUrls: files.map((file) => join(dir, file)),
		messageProviders: Object.fromEntries(
			connects.map(({ from, connect }) => [from, () => answerTo(connect)]),
		),
	}).verify();
});
