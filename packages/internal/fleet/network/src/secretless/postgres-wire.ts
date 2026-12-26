import type { Duplex } from "node:stream";
import { readExactly, SecretlessSessionError } from "./session.js";

const PROTOCOL_3_0 = 196_608;
const SSL_REQUEST = 80_877_103;
const GSS_ENCRYPTION_REQUEST = 80_877_104;
const CANCEL_REQUEST = 80_877_102;
const MAX_STARTUP_BYTES = 10_000;
const MAX_HANDSHAKE_FRAME_BYTES = 1_048_576;

export type Frame = Readonly<{ type: string; body: Buffer; raw: Buffer }>;

export type StartupParameters = Readonly<Record<string, string>>;

export type ClientRequest =
	| Readonly<{ kind: "cancel"; packet: Buffer }>
	| Readonly<{
			kind: "session";
			parameters: StartupParameters;
			negotiation: Buffer;
	  }>;

function int32(value: number): Buffer {
	const buffer = Buffer.alloc(4);
	buffer.writeInt32BE(value);
	return buffer;
}

export function cString(value: string): Buffer {
	return Buffer.from(`${value}\0`);
}

function packet(...parts: readonly Buffer[]): Buffer {
	const body = Buffer.concat(parts);
	return Buffer.concat([int32(body.length + 4), body]);
}

export function frame(type: string, ...parts: readonly Buffer[]): Buffer {
	return Buffer.concat([Buffer.from(type), packet(...parts)]);
}

export const AUTHENTICATION_OK = frame("R", int32(0));

export const SSL_REQUEST_PACKET = packet(int32(SSL_REQUEST));

export function startupPacket(parameters: StartupParameters): Buffer {
	return packet(
		int32(PROTOCOL_3_0),
		...Object.entries(parameters).flat().map(cString),
		Buffer.alloc(1),
	);
}

export function saslInitialResponse(
	mechanism: string,
	response: string,
): Buffer {
	const payload = Buffer.from(response);
	return frame("p", cString(mechanism), int32(payload.length), payload);
}

export function fatalError(message: string): Buffer {
	return frame(
		"E",
		...["SFATAL", "VFATAL", "C08006", `M${message}`].map(cString),
		Buffer.alloc(1),
	);
}

export function strings(body: Buffer): readonly string[] {
	return body.toString("utf8").split("\0");
}

export function errorFields(body: Buffer): ReadonlyMap<string, string> {
	return new Map(
		strings(body)
			.filter((field) => field !== "")
			.map((field) => [field.slice(0, 1), field.slice(1)]),
	);
}

export async function readFrame(stream: Duplex): Promise<Frame> {
	const header = await readExactly(stream, 5);
	const size = header.readInt32BE(1) - 4;
	if (size < 0 || size > MAX_HANDSHAKE_FRAME_BYTES)
		throw new SecretlessSessionError(
			"protocol-error",
			"the target sent a message of an invalid size during the handshake",
		);
	const body = size === 0 ? Buffer.alloc(0) : await readExactly(stream, size);
	return {
		type: header.toString("latin1", 0, 1),
		body,
		raw: Buffer.concat([header, body]),
	};
}

function parseStartup(version: number, body: Buffer): ClientRequest {
	const fields = strings(body);
	const parameters: Record<string, string> = {};
	const unsupported: string[] = [];
	for (let index = 0; fields[index]; index += 2) {
		const name = fields[index] ?? "";
		if (name.startsWith("_pq_.")) unsupported.push(name);
		else parameters[name] = fields[index + 1] ?? "";
	}
	const negotiates = version !== PROTOCOL_3_0 || unsupported.length > 0;
	return {
		kind: "session",
		parameters,
		negotiation: negotiates
			? frame(
					"v",
					int32(PROTOCOL_3_0),
					int32(unsupported.length),
					...unsupported.map(cString),
				)
			: Buffer.alloc(0),
	};
}

export async function readClientRequest(
	client: Duplex,
): Promise<ClientRequest> {
	for (;;) {
		const header = await readExactly(client, 8);
		const size = header.readInt32BE(0);
		const code = header.readInt32BE(4);
		if (size < 8 || size > MAX_STARTUP_BYTES)
			throw new SecretlessSessionError(
				"protocol-error",
				"the client did not send a PostgreSQL startup message",
			);
		const body =
			size === 8 ? Buffer.alloc(0) : await readExactly(client, size - 8);
		if (code === SSL_REQUEST || code === GSS_ENCRYPTION_REQUEST)
			client.write("N");
		else if (code === CANCEL_REQUEST)
			return { kind: "cancel", packet: Buffer.concat([header, body]) };
		else if (code >>> 16 === 3) return parseStartup(code, body);
		else
			throw new SecretlessSessionError(
				"protocol-error",
				"the client asked for an unsupported PostgreSQL protocol version",
			);
	}
}
