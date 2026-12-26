import { readFile } from "node:fs/promises";
import { isIP, isIPv4 } from "node:net";
import type { Duplex } from "node:stream";
import { connect as connectTls, TLSSocket } from "node:tls";
import sasl, { type SaslSession } from "pg/lib/crypto/sasl";
import utils from "pg/lib/crypto/utils";
import type { CredentialedProtocolPlugin } from "./plugins.js";
import {
	AUTHENTICATION_OK,
	cString,
	errorFields,
	type Frame,
	fatalError,
	frame,
	readClientRequest,
	readFrame,
	SSL_REQUEST_PACKET,
	type StartupParameters,
	saslInitialResponse,
	startupPacket,
	strings,
} from "./postgres-wire.js";
import {
	parseTargetUrl,
	readExactly,
	SecretlessSessionError,
	type SessionInput,
	type TargetAddress,
	urlHost,
} from "./session.js";

type PostgresTarget = TargetAddress &
	Readonly<{
		user: string;
		database: string;
		tls: boolean;
		rootCertificatePath: string | undefined;
	}>;

type PostgresSession = Readonly<{ stream: Duplex; greeting: Buffer }>;

function isLoopback(host: string): boolean {
	return (
		host === "localhost" ||
		host === "::1" ||
		(isIPv4(host) && host.startsWith("127."))
	);
}

function parsePostgresTarget(targetRef: string): PostgresTarget {
	const url = parseTargetUrl(targetRef, ["postgres", "postgresql"]);
	const unknown = [...url.searchParams.keys()].filter(
		(name) => !["sslmode", "sslrootcert"].includes(name),
	);
	if (unknown.length > 0)
		throw new Error(
			"a postgres secretless target accepts only the sslmode and sslrootcert options",
		);
	const host = urlHost(url);
	const user = decodeURIComponent(url.username);
	if (user === "")
		throw new Error("a postgres secretless target must name its user");
	const rootCertificatePath = url.searchParams.get("sslrootcert") ?? undefined;
	const mode =
		url.searchParams.get("sslmode") ??
		(isLoopback(host) && rootCertificatePath === undefined
			? "disable"
			: "verify-full");
	if (mode !== "disable" && mode !== "verify-full")
		throw new Error(
			"a postgres secretless target accepts sslmode=verify-full or sslmode=disable",
		);
	if (mode === "disable" && rootCertificatePath !== undefined)
		throw new Error(
			"a postgres secretless target cannot combine sslrootcert with sslmode=disable",
		);
	return {
		host,
		port: Number(url.port || 5432),
		user,
		database: decodeURIComponent(url.pathname.slice(1)) || user,
		tls: mode === "verify-full",
		rootCertificatePath,
	};
}

async function openTransport(
	target: PostgresTarget,
	dial: SessionInput["dial"],
): Promise<Duplex> {
	const socket = await dial(target);
	if (!target.tls) return socket;
	const ca =
		target.rootCertificatePath === undefined
			? undefined
			: await readFile(target.rootCertificatePath);
	socket.write(SSL_REQUEST_PACKET);
	const answer = await readExactly(socket, 1);
	if (answer.toString() !== "S" || socket.readableLength > 0)
		throw new SecretlessSessionError(
			"target-refused",
			"the target does not accept TLS, which its sslmode requires",
		);
	return new Promise((resolve, reject) => {
		const secure = connectTls({
			socket,
			host: target.host,
			...(isIP(target.host) === 0 ? { servername: target.host } : undefined),
			...(ca === undefined ? undefined : { ca }),
		});
		const failed = (error?: Error) =>
			reject(
				new SecretlessSessionError(
					"target-refused",
					`the TLS connection to the target failed: ${error?.message ?? "closed"}`,
				),
			);
		const closed = () => failed();
		secure.on("error", failed);
		secure.once("close", closed);
		secure.once("secureConnect", () => {
			secure.off("close", closed);
			resolve(secure);
		});
	});
}

function serverRefusal(body: Buffer): SecretlessSessionError {
	const fields = errorFields(body);
	return new SecretlessSessionError(
		fields.get("C")?.startsWith("28")
			? "authentication-failed"
			: "target-refused",
		fields.get("M") ?? "the target refused the connection",
	);
}

function unexpected(message: Frame): SecretlessSessionError {
	return message.type === "E"
		? serverRefusal(message.body)
		: new SecretlessSessionError(
				"protocol-error",
				"the target sent an unexpected message during authentication",
			);
}

async function authenticate(
	stream: Duplex,
	user: string,
	password: string,
): Promise<void> {
	let exchange: SaslSession | undefined;
	let serverProven = false;
	for (;;) {
		const message = await readFrame(stream);
		if (message.type === "N") continue;
		if (message.type !== "R" || message.body.length < 4)
			throw unexpected(message);
		const payload = message.body.subarray(4);
		switch (message.body.readInt32BE(0)) {
			case 0:
				if (exchange !== undefined && !serverProven)
					throw new SecretlessSessionError(
						"authentication-failed",
						"the target ended SCRAM without proving that it knows the password",
					);
				return;
			case 3:
				if (!(stream instanceof TLSSocket))
					throw new SecretlessSessionError(
						"authentication-failed",
						"the target asked for a cleartext password without TLS",
					);
				stream.write(frame("p", cString(password)));
				break;
			case 5:
				stream.write(
					frame(
						"p",
						cString(
							await utils.postgresMd5PasswordHash(user, password, payload),
						),
					),
				);
				break;
			case 10:
				exchange = sasl.startSession(strings(payload));
				stream.write(
					saslInitialResponse(exchange.mechanism, exchange.response),
				);
				break;
			case 11:
				if (exchange === undefined) throw unexpected(message);
				await sasl.continueSession(exchange, password, payload.toString());
				stream.write(frame("p", Buffer.from(exchange.response)));
				break;
			case 12:
				if (exchange === undefined) throw unexpected(message);
				sasl.finalizeSession(exchange, payload.toString());
				serverProven = true;
				break;
			default:
				throw new SecretlessSessionError(
					"authentication-failed",
					"the target asked for an authentication method that is not supported",
				);
		}
	}
}

async function readUntilReady(stream: Duplex): Promise<Buffer> {
	const messages: Buffer[] = [];
	for (;;) {
		const message = await readFrame(stream);
		if (message.type === "E") throw serverRefusal(message.body);
		messages.push(message.raw);
		if (message.type === "Z") return Buffer.concat(messages);
	}
}

async function connectSession(
	input: Readonly<{
		target: PostgresTarget;
		dial: SessionInput["dial"];
		password: string;
		parameters: StartupParameters;
	}>,
): Promise<PostgresSession> {
	const { target } = input;
	const stream = await openTransport(target, input.dial);
	stream.write(
		startupPacket({
			...input.parameters,
			user: target.user,
			database: target.database,
		}),
	);
	await authenticate(stream, target.user, input.password);
	return { stream, greeting: await readUntilReady(stream) };
}

async function forwardCancel(transport: Duplex, packet: Buffer): Promise<void> {
	const answered = new Promise<void>((resolve) => {
		transport.once("end", resolve);
		transport.once("close", resolve);
	});
	transport.resume().write(packet);
	await answered;
}

export const postgresPlugin: CredentialedProtocolPlugin = Object.freeze({
	id: "postgres",
	credential: "required",
	checkTarget: parsePostgresTarget,
	refusal: (reason) =>
		fatalError(`the secretless connector could not connect: ${reason}`),
	async openSession({ client, credentialMaterial, dial, targetRef }) {
		const target = parsePostgresTarget(targetRef);
		const connection = { target, dial, password: credentialMaterial };
		if (client === undefined)
			return (await connectSession({ ...connection, parameters: {} })).stream;
		const request = await readClientRequest(client);
		if (request.kind === "cancel") {
			await forwardCancel(await openTransport(target, dial), request.packet);
			return null;
		}
		const { parameters } = request;
		const session = await connectSession({ ...connection, parameters });
		client.write(
			Buffer.concat([request.negotiation, AUTHENTICATION_OK, session.greeting]),
		);
		return session.stream;
	},
});
