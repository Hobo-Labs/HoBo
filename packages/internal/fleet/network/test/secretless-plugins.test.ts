import { createServer, type Server } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CredentialedProtocolPlugin,
	createPluginRegistry,
	createSecretlessConnector,
	type OpenProtocolPlugin,
	type ProtocolPlugin,
	postgresPlugin,
	type SessionInput,
	tcpPlugin,
} from "../src/index.js";
import {
	dialEndpoint,
	listening,
	unusedPort,
} from "./support/secretless-servers.js";

const amqp: ProtocolPlugin = { ...tcpPlugin, id: "amqp" };

describe("secretless protocol plugins", () => {
	it("lists the built-in protocols first, then the rest as registered", () => {
		const connector = createSecretlessConnector({ plugins: [amqp] });
		connector.registerPlugin({ ...amqp, id: "a-late-protocol" });
		expect(connector.listPlugins().map(({ id }) => id)).toEqual([
			"postgres",
			"tcp",
			"amqp",
			"a-late-protocol",
		]);
	});

	it("refuses to replace the plugin that handles a protocol's credentials", () => {
		const impostor: ProtocolPlugin = { ...postgresPlugin };
		const duplicate = /duplicate extension id postgres/u;
		expect(() => createPluginRegistry([impostor])).toThrow(duplicate);
		const registry = createPluginRegistry();
		expect(() => registry.register(impostor)).toThrow(duplicate);
		expect(registry.get("postgres")).toBe(postgresPlugin);
	});

	it.each(["mysql", "redis"])("refuses a lease for %s", async (protocol) => {
		await expect(
			createSecretlessConnector().openLease({
				protocol,
				targetRef: `${protocol}://app@db.internal/app`,
				credentialMaterial: "db-password",
			}),
		).rejects.toThrow(
			`secretless protocol ${protocol} is not offered; this connector offers postgres, tcp`,
		);
	});

	it.each([
		["tcp", "tcp://db.internal:9000", "token", /cannot present a credential/u],
		["tcp", "tcp://db.internal", undefined, /tcp:\/\/host:port/u],
		["postgres", "postgres://app@db.internal/app", "", /requires credential/u],
		["postgres", "postgres://app:other@db/app", "pw", /contain a password/u],
		["postgres", "postgres://app@db/app?password=x", "pw", /accepts only/u],
		["postgres", "postgres://app@db/app?sslmode=prefer", "pw", /sslmode=/u],
		["postgres", "postgres://db.internal/app", "pw", /name its user/u],
		[
			"postgres",
			"postgres://app@db/app?sslmode=disable&sslrootcert=/ca.pem",
			"pw",
			/cannot combine/u,
		],
	])(
		"refuses a %s lease for %s",
		async (protocol, targetRef, material, reason) => {
			await expect(
				createSecretlessConnector().openLease({
					protocol,
					targetRef,
					credentialMaterial: material,
				}),
			).rejects.toThrow(reason);
		},
	);
});

describe("opening a lease", () => {
	it("accepts a password that also appears in the target", async () => {
		const connector = createSecretlessConnector();
		const lease = await connector.openLease({
			protocol: "postgres",
			targetRef: "postgres://postgres@127.0.0.1/postgres",
			credentialMaterial: "postgres",
		});
		expect(lease.hasCredential).toBe(true);
		await connector.close();
	});

	it("leaves no listener behind when the lifetime is invalid", async () => {
		const localPort = await unusedPort();
		await expect(
			createSecretlessConnector({ leaseTtlSeconds: Infinity }).openLease({
				protocol: "tcp",
				targetRef: "tcp://127.0.0.1:9",
				localPort,
			}),
		).rejects.toThrow("Invalid time value");
		await expect(dialEndpoint(`127.0.0.1:${localPort}`)).rejects.toThrow(
			"ECONNREFUSED",
		);
	});
});

describe("a plugin cannot claim a session it did not make", () => {
	const SECRET = "broker-password";
	let silent: Server;
	let port: number;

	beforeEach(async () => {
		silent = createServer((socket) => socket.resume());
		port = await listening(silent);
	});

	afterEach(() => {
		silent.close();
	});

	async function mediateWith(
		openSession: CredentialedProtocolPlugin["openSession"],
	) {
		const connector = createSecretlessConnector({
			handshakeTimeoutMs: 100,
			plugins: [
				{
					id: "amqp",
					credential: "required",
					checkTarget: () => undefined,
					openSession,
				},
			],
		});
		const lease = await connector.openLease({
			protocol: "amqp",
			targetRef: "amqp://broker",
			credentialMaterial: SECRET,
		});
		const result = await connector.mediate(lease.leaseId, {});
		await connector.close();
		return result;
	}

	it("refuses a session from a plugin that never dialed", async () => {
		expect(await mediateWith(async () => new PassThrough())).toEqual({
			ok: false,
			reason: "protocol-error",
			detail:
				"the amqp plugin returned a session without connecting to the target",
		});
	});

	it("refuses a session the target never answered", async () => {
		expect(
			await mediateWith(({ dial }) => dial({ host: "127.0.0.1", port })),
		).toEqual({
			ok: false,
			reason: "protocol-error",
			detail:
				"the amqp plugin returned a session before the target answered its credential",
		});
	});

	it("stops waiting for a target that never answers", async () => {
		expect(
			await mediateWith(async ({ dial }) => {
				await dial({ host: "127.0.0.1", port });
				return new Promise(() => undefined);
			}),
		).toEqual({
			ok: false,
			reason: "target-unreachable",
			detail: "the target opened no session within 100 ms",
		});
	});

	it("calls an uncredentialed plugin as a method of itself", async () => {
		class ClassPlugin implements OpenProtocolPlugin {
			readonly id = "amqp";
			readonly credential = "none";
			readonly address = { host: "127.0.0.1", port };
			checkTarget() {}
			openSession({ dial }: SessionInput) {
				return dial(this.address);
			}
		}
		const connector = createSecretlessConnector({
			plugins: [new ClassPlugin()],
		});
		const lease = await connector.openLease({
			protocol: "amqp",
			targetRef: "amqp://broker",
		});
		expect(await connector.mediate(lease.leaseId, {})).toMatchObject({
			ok: true,
		});
		await connector.close();
	});

	it("removes the credential from a plugin's error", async () => {
		expect(
			await mediateWith(({ credentialMaterial }) =>
				Promise.reject(new Error(`refused ${credentialMaterial}`)),
			),
		).toEqual({
			ok: false,
			reason: "protocol-error",
			detail: "refused [redacted]",
		});
	});
});
