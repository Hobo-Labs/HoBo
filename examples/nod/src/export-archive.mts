import { createHash, type KeyObject, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { Decrypter, Encrypter } from "age-encryption";
import { pack } from "tar-stream";

import type { Bytes, Digest, ReceiveItem } from "./backup-archive.mts";

export const archiveName = "nod-backup.tar.age";
export const backupFolder = "nod-backup";
const scryptWorkFactor = 15;

const passphrase = (key: KeyObject) => key.export().toString("base64");

const replaced = new Map([
	["NOD_ANALYTICS_ENABLED", () => "false"],
	["NOD_FEEDBACK_ENABLED", () => "false"],
	["NOD_ONBOARDING_EMAIL_URL", () => ""],
	["NOD_TRACES_URL", () => ""],
	["NOD_TRACES_TOKEN", () => ""],
	["OTEL_EXPORTER_OTLP_ENDPOINT", () => ""],
	["NOD_AUTH_TOKEN", () => randomBytes(32).toString("hex")],
	["NOD_POSTGRES_PASSWORD", () => randomBytes(32).toString("hex")],
]);

export function portableSettings(settings: string) {
	const kept = settings
		.split("\n")
		.filter((line) => line && !replaced.has(line.slice(0, line.indexOf("="))));
	return [
		...kept,
		...[...replaced].map(([name, value]) => `${name}=${value()}`),
		"",
	].join("\n");
}

async function* hashedBy(hash: ReturnType<typeof createHash>, source: Bytes) {
	for await (const part of source) {
		hash.update(part);
		yield part;
	}
}

const digestOf = (hash: ReturnType<typeof createHash>): Digest =>
	`sha256:${hash.digest("hex")}`;

function streamOf(source: Bytes) {
	const parts = source[Symbol.asyncIterator]();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await parts.next();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		async cancel() {
			await parts.return?.();
		},
	});
}

async function* bytesOf(tar: AsyncIterable<unknown>) {
	for await (const part of tar) {
		if (!(part instanceof Uint8Array))
			throw new Error("The archive writer returned something else than bytes.");
		yield part;
	}
}

function opened(source: Bytes, key: KeyObject) {
	const decrypter = new Decrypter();
	decrypter.addPassphrase(passphrase(key));
	return decrypter.decrypt(streamOf(source));
}

export async function opensWith(path: string, key: KeyObject) {
	const source = createReadStream(path);
	try {
		const content = await opened(source, key);
		await content.cancel();
		return true;
	} catch {
		return false;
	} finally {
		source.destroy();
	}
}

export async function sealExport<T>(
	path: string,
	{
		copy,
		key,
		modifiedAtMs,
		signal,
	}: {
		readonly copy: (each: ReceiveItem) => Promise<T>;
		readonly key: KeyObject;
		readonly modifiedAtMs: number;
		readonly signal: AbortSignal;
	},
) {
	const tar = pack();
	const mtime = new Date(modifiedAtMs);
	const add = (name: string, size: number, content: Bytes) =>
		pipeline(
			content,
			tar.entry({ name: `${backupFolder}/${name}`, size, mode: 0o600, mtime }),
			{ signal },
		);
	async function fill() {
		tar.entry({
			name: `${backupFolder}/`,
			type: "directory",
			mode: 0o700,
			mtime,
		});
		const copied = await copy(async (name, bytes, content) => {
			if (name !== ".env") return add(name, bytes, content);
			const settings = Buffer.from(
				portableSettings((await buffer(content)).toString("utf8")),
			);
			await add(
				name,
				settings.length,
				(async function* () {
					yield settings;
				})(),
			);
		});
		tar.finalize();
		return copied;
	}
	const encrypter = new Encrypter();
	encrypter.setPassphrase(passphrase(key));
	encrypter.setScryptWorkFactor(scryptWorkFactor);
	const plain = createHash("sha256");
	const sealed = createHash("sha256");
	let bytes = 0;
	const file = await open(path, "wx", 0o600);
	const filled = fill().catch((error) => {
		tar.destroy(error);
		throw error;
	});
	async function write() {
		const stream = await encrypter.encrypt(
			streamOf(hashedBy(plain, bytesOf(tar))),
		);
		for await (const part of hashedBy(sealed, stream)) {
			bytes += part.length;
			await file.writeFile(part);
		}
		await file.sync();
	}
	const written = write().catch((error) => {
		tar.destroy(error);
		throw error;
	});
	const results = await Promise.allSettled([filled, written]);
	await file.close();
	const [copied] = results;
	if (copied.status === "rejected") throw copied.reason;
	await written;
	const contents = digestOf(plain);
	const read = createHash("sha256");
	for await (const _part of hashedBy(
		read,
		await opened(createReadStream(path), key),
	));
	if (digestOf(read) !== contents)
		throw new Error("The export could not be read back. Make it again.");
	return { copied: copied.value, bytes, sha256: digestOf(sealed) };
}
