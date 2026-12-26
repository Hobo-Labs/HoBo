import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { createSecureContext, TLSSocket } from "node:tls";
import { generate } from "selfsigned";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createSecretlessConnector,
	type SecretlessMediation,
	type SecretlessSessionFailure,
} from "../src/index.js";
import { readExactly } from "../src/secretless/session.js";
import { dialEndpoint, listening } from "./support/secretless-servers.js";

const PASSWORD = "scripted-password";

function int32(value: number): string {
	const bytes = Buffer.alloc(4);
	bytes.writeInt32BE(value);
	return bytes.toString("latin1");
}

function message(type: string, ...parts: readonly string[]): Buffer {
	const body = parts.join("");
	return Buffer.from(`${type}${int32(body.length + 4)}${body}`, "latin1");
}

const AUTHENTICATED = message("R", int32(0));
const READY = message("Z", "I");

describe("postgres sessions with an untrustworthy target", () => {
	let server: Server | undefined;
	let directory: string;
	let certificate: Awaited<ReturnType<typeof generate>>;
	let received: Buffer[];

	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "hobo-secretless-"));
		certificate = await generate([{ name: "commonName", value: "localhost" }], {
			algorithm: "sha256",
			keySize: 2048,
			extensions: [
				{ name: "basicConstraints", cA: true, critical: true },
				{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] },
			],
		});
		writeFileSync(join(directory, "ca.pem"), certificate.cert);
	});

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	afterEach(() => {
		server?.close();
	});

	async function mediate(
		accept: (socket: Socket) => void,
		query = "",
	): Promise<SecretlessMediation> {
		received = [];
		server = createServer((socket) => {
			socket.on("error", () => undefined);
			accept(socket);
		});
		const port = await listening(server);
		const connector = createSecretlessConnector({ handshakeTimeoutMs: 2_000 });
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: `postgres://app@127.0.0.1:${port}/orders${query}`,
			credentialMaterial: PASSWORD,
		});
		const result = await connector.mediate(lease.leaseId, {});
		await connector.close();
		expect(JSON.stringify(result)).not.toContain(PASSWORD);
		return result;
	}

	const replies =
		(...answers: readonly Buffer[]) =>
		(socket: Socket) => {
			const remaining = [...answers];
			socket.on("data", (chunk: Buffer) => {
				received.push(chunk);
				const answer = remaining.shift();
				if (answer !== undefined) socket.write(answer);
			});
		};

	const overTls =
		(...answers: readonly Buffer[]) =>
		(socket: Socket) => {
			socket.once("data", () => {
				socket.write("S");
				const secure = new TLSSocket(socket, {
					isServer: true,
					secureContext: createSecureContext({
						key: certificate.private,
						cert: certificate.cert,
					}),
				});
				secure.on("error", () => undefined);
				replies(...answers)(secure);
			});
		};

	const verified = () => `?sslrootcert=${join(directory, "ca.pem")}`;

	it("never sends a cleartext password without TLS", async () => {
		expect(await mediate(replies(message("R", int32(3))))).toEqual({
			ok: false,
			reason: "authentication-failed",
			detail: "the target asked for a cleartext password without TLS",
		});
		expect(Buffer.concat(received).toString()).not.toContain(PASSWORD);
	});

	it("refuses a server that skips its half of SCRAM", async () => {
		expect(
			await mediate(
				replies(
					message("R", int32(10), "SCRAM-SHA-256\0\0"),
					Buffer.concat([AUTHENTICATED, READY]),
				),
			),
		).toEqual({
			ok: false,
			reason: "authentication-failed",
			detail:
				"the target ended SCRAM without proving that it knows the password",
		});
	});

	it("authenticates over TLS that the target's certificate proves", async () => {
		const result = await mediate(
			overTls(message("R", int32(3)), Buffer.concat([AUTHENTICATED, READY])),
			verified(),
		);
		expect(result).toMatchObject({ ok: true, protocol: "postgres" });
		expect(Buffer.concat(received).toString()).toContain(PASSWORD);
	});

	it("relays a client's session over TLS without warnings", async () => {
		const warnings: Error[] = [];
		const collect = (warning: Error) => warnings.push(warning);
		process.on("warning", collect);
		received = [];
		server = createServer(
			overTls(
				message("R", int32(3)),
				Buffer.concat([AUTHENTICATED, READY]),
				message("C", "SELECT 1\0"),
			),
		);
		const connector = createSecretlessConnector();
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: `postgres://app@127.0.0.1:${await listening(server)}/orders${verified()}`,
			credentialMaterial: PASSWORD,
		});
		const client = await dialEndpoint(lease.localEndpoint);
		client.write(message("", int32(196_608), "user\0someone\0\0"));
		const greeting = Buffer.concat([AUTHENTICATED, READY]);
		expect(await readExactly(client, greeting.length)).toEqual(greeting);
		client.write(message("Q", "select 1\0"));
		const reply = message("C", "SELECT 1\0");
		expect(await readExactly(client, reply.length)).toEqual(reply);
		client.destroy();
		await connector.close();
		process.off("warning", collect);
		expect(warnings).toEqual([]);
	});

	it.each([
		["presents an unknown certificate", overTls(), "?sslmode=verify-full"],
		["refuses TLS", replies(Buffer.from("N")), "?sslmode=verify-full"],
		[
			"injects bytes before TLS starts",
			replies(Buffer.concat([Buffer.from("S"), AUTHENTICATED])),
			"?sslmode=verify-full",
		],
	])("sends nothing to a target that %s", async (_, accept, query) => {
		expect(await mediate(accept, query)).toMatchObject({
			ok: false,
			reason: "target-refused",
		});
		expect(Buffer.concat(received).toString()).not.toContain("app");
	});

	it.each([
		{
			when: "the target never answers",
			startup: message("", int32(196_608), "user\0someone\0\0"),
			reason: "target-unreachable",
			detail: "the target opened no session within 100 ms",
		},
		{
			when: "the client sends nothing",
			startup: Buffer.alloc(0),
			reason: "protocol-error",
			detail: "the client did not complete its request within 100 ms",
		},
	])("tells the client and the operator when $when", async (scenario) => {
		server = createServer(replies());
		received = [];
		const failures: SecretlessSessionFailure[] = [];
		const connector = createSecretlessConnector({
			handshakeTimeoutMs: 100,
			onSessionFailure: (failure) => {
				failures.push(failure);
				throw new Error("the operator's logger is down");
			},
		});
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: `postgres://app@127.0.0.1:${await listening(server)}/orders`,
			credentialMaterial: PASSWORD,
		});
		const client = await dialEndpoint(lease.localEndpoint);
		client.write(scenario.startup);
		expect(await text(client)).toContain(
			`the secretless connector could not connect: ${scenario.reason}`,
		);
		const { reason, detail } = scenario;
		expect(failures).toEqual([
			{ leaseId: lease.leaseId, protocol: "postgres", reason, detail },
		]);
		await connector.close();
	});

	it("counts a cancel as delivered when the target resets", async () => {
		const cancel = message("", int32(80_877_102), int32(7), int32(11));
		received = [];
		server = createServer((socket) => {
			socket.on("data", (chunk) => {
				received.push(chunk);
				socket.resetAndDestroy();
			});
		});
		const failures: SecretlessSessionFailure[] = [];
		const connector = createSecretlessConnector({
			onSessionFailure: (failure) => failures.push(failure),
		});
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: `postgres://app@127.0.0.1:${await listening(server)}/orders`,
			credentialMaterial: PASSWORD,
		});
		const client = await dialEndpoint(lease.localEndpoint);
		client.write(cancel);
		expect(await text(client)).toBe("");
		expect(received).toEqual([cancel]);
		expect(failures).toEqual([]);
		await connector.close();
	});

	it("negotiates down a client that asks for a newer protocol", async () => {
		received = [];
		server = createServer(replies(Buffer.concat([AUTHENTICATED, READY])));
		const connector = createSecretlessConnector();
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: `postgres://app@127.0.0.1:${await listening(server)}/orders`,
			credentialMaterial: PASSWORD,
		});
		const client = await dialEndpoint(lease.localEndpoint);
		client.write(
			message(
				"",
				int32(196_610),
				"user\0someone\0_pq_.extra\0on\0DateStyle\0ISO\0\0",
			),
		);
		const expected = Buffer.concat([
			message("v", int32(196_608), int32(1), "_pq_.extra\0"),
			AUTHENTICATED,
			READY,
		]);
		expect(await readExactly(client, expected.length)).toEqual(expected);
		expect(Buffer.concat(received)).toEqual(
			message(
				"",
				int32(196_608),
				"user\0app\0DateStyle\0ISO\0database\0orders\0\0",
			),
		);
		client.destroy();
		await connector.close();
	});

	it("refuses an oversized handshake message", async () => {
		expect(
			await mediate(replies(Buffer.from([0x52, 0x7f, 0xff, 0xff, 0xff]))),
		).toMatchObject({ ok: false, reason: "protocol-error" });
	});
});
