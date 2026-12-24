import {
	createHash,
	createHmac,
	pbkdf2Sync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import {
	createSecureContext,
	getCACertificates,
	setDefaultCACertificates,
	TLSSocket,
} from "node:tls";
import { generate } from "selfsigned";

export type Authentication =
	| "plain-scram"
	| "md5"
	| "cleartext"
	| "trust"
	| "plus";

export type SessionIdentity = Readonly<{
	database: string;
	username: string;
	primary: boolean;
	readWrite: boolean;
	canCreate: boolean;
	version: number;
}>;

export type SessionServer = Readonly<{
	port: number;
	received: () => Buffer;
	queries: readonly string[];
	close: () => Promise<void>;
}>;

export type Certificate = Readonly<{ cert: string; private: string }>;

export async function trustedCertificate(): Promise<
	Certificate & { distrust: () => void }
> {
	const pems = await generate([{ name: "commonName", value: "127.0.0.1" }], {
		algorithm: "sha256",
		extensions: [
			{
				name: "subjectAltName",
				altNames: [
					{ type: 2, value: "localhost" },
					// pg 8.23 passes host to tls.connect, so a connection to an IP
					// address is now checked against that IP rather than "localhost".
					{ type: 7, ip: "127.0.0.1" },
				],
			},
		],
	});
	const trusted = getCACertificates("default");
	setDefaultCACertificates([...trusted, pems.cert]);
	return {
		cert: pems.cert,
		private: pems.private,
		distrust: () => setDefaultCACertificates(trusted),
	};
}

const int16 = (value: number) => {
	const buffer = Buffer.alloc(2);
	buffer.writeInt16BE(value);
	return buffer;
};
const int32 = (value: number) => {
	const buffer = Buffer.alloc(4);
	buffer.writeInt32BE(value);
	return buffer;
};
const text = (value: string) => Buffer.from(`${value}\0`);
const message = (type: string, ...parts: readonly Buffer[]) => {
	const body = Buffer.concat(parts);
	return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const hmac = (key: Buffer, value: string) =>
	createHmac("sha256", key).update(value).digest();
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest();

const authentication = {
	ok: message("R", int32(0)),
	cleartext: message("R", int32(3)),
	md5: message("R", int32(5), Buffer.alloc(4)),
	sasl: (...mechanisms: string[]) =>
		message("R", int32(10), ...mechanisms.map(text), Buffer.of(0)),
	saslContinue: (value: string) => message("R", int32(11), Buffer.from(value)),
	saslFinal: (value: string) => message("R", int32(12), Buffer.from(value)),
};
const ready = message("Z", Buffer.from("I"));
const complete = (tag: string) => message("C", text(tag));

function row(columns: readonly (readonly [string, number, string])[]): Buffer {
	return Buffer.concat([
		message(
			"T",
			int16(columns.length),
			...columns.flatMap(([name, type]) => [
				text(name),
				int32(0),
				int16(0),
				int32(type),
				int16(-1),
				int32(-1),
				int16(0),
			]),
		),
		message(
			"D",
			int16(columns.length),
			...columns.flatMap(([, , value]) => [
				int32(Buffer.byteLength(value)),
				Buffer.from(value),
			]),
		),
	]);
}

function identityRow(identity: SessionIdentity): Buffer {
	const flag = (value: boolean) => (value ? "t" : "f");
	return row([
		["database", 25, identity.database],
		["username", 25, identity.username],
		["primary", 16, flag(identity.primary)],
		["read_write", 16, flag(identity.readWrite)],
		["can_create", 16, flag(identity.canCreate)],
		["version", 23, String(identity.version)],
	]);
}

function boundText(body: Buffer): string[] {
	let offset = body.indexOf(0) + 1;
	offset = body.indexOf(0, offset) + 1;
	offset += 2 + 2 * body.readInt16BE(offset);
	const values: string[] = [];
	const count = body.readInt16BE(offset);
	offset += 2;
	for (let index = 0; index < count; index++) {
		const length = body.readInt32BE(offset);
		values.push(body.toString("utf8", offset + 4, offset + 4 + length));
		offset += 4 + length;
	}
	return values;
}

function scramServer(password: string, certificate: string) {
	const salt = randomBytes(16);
	const iterations = 4096;
	const der = Buffer.from(
		certificate.replace(/-----[^-]+-----|\s/gu, ""),
		"base64",
	);
	let transcript = "";
	let nonce = "";
	return {
		first(body: Buffer): string {
			const start = body.indexOf(0) + 5;
			const initial = body.toString("utf8", start);
			const bare = initial.slice(initial.indexOf("n="));
			nonce = `${bare.slice(bare.indexOf("r=") + 2)}${randomBytes(9).toString("base64")}`;
			const reply = `r=${nonce},s=${salt.toString("base64")},i=${iterations}`;
			transcript = `${bare},${reply}`;
			return reply;
		},
		final(body: Buffer): string {
			const response = body.toString("utf8");
			const bare = response.slice(0, response.indexOf(",p="));
			const binding = Buffer.concat([
				Buffer.from("p=tls-server-end-point,,"),
				sha256(der),
			]).toString("base64");
			if (bare !== `c=${binding},r=${nonce}`)
				throw new Error("The client bound another channel");
			const signed = `${transcript},${bare}`;
			const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
			const clientKey = hmac(salted, "Client Key");
			const signature = hmac(sha256(clientKey), signed);
			const proof = clientKey.map((byte, i) => byte ^ (signature[i] ?? 0));
			const presented = Buffer.from(
				response.slice(response.indexOf(",p=") + 3),
				"base64",
			);
			if (!timingSafeEqual(presented, proof))
				throw new Error("The client presented another password");
			return `v=${hmac(hmac(salted, "Server Key"), signed).toString("base64")}`;
		},
	};
}

export async function servePostgresSession(options: {
	readonly certificate: Certificate;
	readonly authentication: Authentication;
	readonly password: string;
	readonly identity: SessionIdentity;
}): Promise<SessionServer> {
	const context = createSecureContext({
		cert: options.certificate.cert,
		key: options.certificate.private,
	});
	const sockets = new Set<Socket>();
	const queries: string[] = [];
	let received = Buffer.alloc(0);

	function serve(secure: TLSSocket) {
		const scram = scramServer(options.password, options.certificate.cert);
		let pending = Buffer.alloc(0);
		let started = false;
		let saslReplies = 0;
		let notification: Buffer = Buffer.alloc(0);
		const greeting = {
			"plain-scram": authentication.sasl("SCRAM-SHA-256"),
			plus: authentication.sasl("SCRAM-SHA-256", "SCRAM-SHA-256-PLUS"),
			md5: authentication.md5,
			cleartext: authentication.cleartext,
			trust: Buffer.concat([authentication.ok, ready]),
		}[options.authentication];
		const answer = new Map<string, (body: Buffer) => void>([
			[
				"p",
				(body) => {
					if (saslReplies++ === 0)
						secure.write(authentication.saslContinue(scram.first(body)));
					else
						secure.write(
							Buffer.concat([
								authentication.saslFinal(scram.final(body)),
								authentication.ok,
								ready,
							]),
						);
				},
			],
			[
				"Q",
				(body) => {
					const query = body.toString("utf8", 0, body.length - 1);
					queries.push(query);
					secure.write(
						Buffer.concat([
							query.startsWith("SELECT")
								? identityRow(options.identity)
								: Buffer.alloc(0),
							complete(query.split(" ", 1)[0] ?? ""),
							ready,
						]),
					);
				},
			],
			[
				"P",
				(body) => {
					queries.push(body.toString("utf8", 1, body.indexOf(0, 1)));
				},
			],
			[
				"B",
				(body) => {
					const [channel = "", payload = ""] = boundText(body);
					const notify = (name: string, value: string) =>
						message("A", int32(1), text(name), text(value));
					notification = Buffer.concat([
						notify("another_channel", payload),
						notify(channel, "another payload"),
						notify(channel, payload),
					]);
				},
			],
			[
				"S",
				() => {
					secure.write(
						Buffer.concat([
							message("1"),
							message("2"),
							message("n"),
							complete("SELECT 1"),
							notification,
							ready,
						]),
					);
				},
			],
		]);
		secure.on("data", (data: Buffer) => {
			pending = Buffer.concat([pending, data]);
			if (!started) {
				if (pending.length < 4 || pending.length < pending.readInt32BE())
					return;
				pending = pending.subarray(pending.readInt32BE());
				started = true;
				secure.write(greeting);
			} else received = Buffer.concat([received, data]);
			while (pending.length >= 5) {
				const length = pending.readInt32BE(1) + 1;
				if (pending.length < length) return;
				const type = pending.toString("latin1", 0, 1);
				const body = pending.subarray(5, length);
				pending = pending.subarray(length);
				try {
					answer.get(type)?.(body);
				} catch {
					secure.destroy();
				}
			}
		});
	}

	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => sockets.delete(socket));
		socket.once("data", () => {
			socket.write("S");
			const secure = new TLSSocket(socket, {
				isServer: true,
				secureContext: context,
			});
			secure.on("error", () => secure.destroy());
			serve(secure);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!(address instanceof Object)) throw new Error("Expected a TCP listener");
	return {
		port: address.port,
		received: () => received,
		queries,
		async close() {
			for (const socket of sockets) socket.destroy();
			server.close();
			await once(server, "close");
		},
	};
}
