import { spawn } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";

import { privateDirectory } from "./assets.mts";
import { type Bytes, type Digest, openBackup } from "./backup-archive.mts";
import { isDiskFull, stoppable } from "./backup-failure.mts";
import type { BackupEvent } from "./backup-journal.mts";
import { nearestExisting, storeLocation } from "./store-location.mts";

type CopyReason = Extract<
	BackupEvent,
	{ type: "nod.BackupCopyFailed" }
>["data"]["reason"];

export class CopyFailure extends Error {
	constructor(
		readonly reason: CopyReason,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}

	static from(error: Error | undefined, interrupted: boolean) {
		if (interrupted)
			return new CopyFailure("interrupted", "The copy was interrupted.", {
				cause: error,
			});
		if (isDiskFull(error))
			return new CopyFailure(
				"disk-full",
				"The disk for the other copy is full. Free some space there.",
				{ cause: error },
			);
		if (error instanceof CopyFailure) return error;
		return new CopyFailure(
			"destination",
			error?.message ?? "The copy did not finish.",
			{ cause: error },
		);
	}
}

export interface BackupDestination {
	readonly place: "directory" | "ssh";
	readonly prepare: () => Promise<void>;
	readonly list: () => Promise<readonly string[]>;
	readonly write: (
		name: string,
		source: Readable,
		signal: AbortSignal,
	) => Promise<void>;
	readonly read: (name: string) => Bytes;
	readonly rename: (from: string, to: string) => Promise<void>;
	readonly remove: (name: string) => Promise<void>;
}

export function directoryDestination(
	root: string,
	confirm = async () => {},
): BackupDestination {
	return {
		place: "directory",
		async prepare() {
			await confirm();
			await privateDirectory(root);
		},
		list: () => readdir(root),
		async write(name, source, signal) {
			await pipeline(
				source,
				createWriteStream(join(root, name), {
					flags: "wx",
					mode: 0o600,
					flush: true,
				}),
				{ signal },
			);
		},
		read: (name) => createReadStream(join(root, name)),
		async rename(from, to) {
			await rename(join(root, from), join(root, to));
			const directory = await open(await realpath(root), "r");
			try {
				await directory.sync();
			} finally {
				await directory.close();
			}
		},
		remove: (name) => rm(join(root, name), { force: true }),
	};
}

const removeMs = 15_000;
const sshAddress =
	/^ssh:\/\/(?<host>(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*)(?::(?<port>[1-9][0-9]{0,4}))?(?<path>(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+)$/u;

function sshDestination(
	host: string,
	port: string | undefined,
	root: string,
	stopped: AbortSignal,
	idleMs: number,
): BackupDestination {
	function remote(script: string, signal = stopped, limitMs = idleMs) {
		const idle = new AbortController();
		const progress = () => timer.refresh();
		const timer = setTimeout(() => idle.abort(), limitMs);
		const child = spawn(
			"ssh",
			[
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=15",
				"-o",
				"ServerAliveInterval=15",
				`-oPort=${port ?? 22}`,
				"--",
				host,
				`exec sh -c '${script}'`,
			],
			{
				stdio: ["pipe", "pipe", "ignore"],
				signal: AbortSignal.any([signal, idle.signal]),
				killSignal: "SIGKILL",
			},
		);
		const ended = once(child, "close").catch((error) => {
			if (!idle.signal.aborted) throw error;
			throw new Error(
				"The other computer stopped answering. Check its disk and connection.",
				{ cause: error },
			);
		});
		const closed = ended
			.finally(() => clearTimeout(timer))
			.then(([status]) => {
				if (status === 0) return;
				throw new Error(
					status === 255
						? "The SSH connection to the other computer failed or was cut off. Check that you can connect to it without a password prompt and that its host key is known."
						: "The other computer refused the copy. Check its free disk, and that the folder belongs to that account and is private (chmod 700).",
				);
			});
		closed.catch(() => undefined);
		return { child, closed, progress };
	}
	async function result(
		script: string,
		...limits: [signal?: AbortSignal, limitMs?: number]
	) {
		const { child, closed } = remote(script, ...limits);
		child.stdin.end();
		const [output] = await Promise.all([text(child.stdout), closed]);
		return output;
	}
	async function send(
		source: Readable,
		target: Writable,
		progress: () => void,
	) {
		await pipeline(
			source,
			async function* (parts: AsyncIterable<Uint8Array>) {
				for await (const part of parts) {
					progress();
					yield part;
				}
			},
			target,
		);
	}
	return {
		place: "ssh",
		async prepare() {
			await result(
				`umask 077; mkdir -p ${root} && test -O ${root} && test "$(ls -ld ${root} | cut -c1-10)" = drwx------`,
			);
		},
		list: async () =>
			(await result(`ls -1A ${root}`)).split("\n").filter(Boolean),
		async write(name, source, signal) {
			const { child, closed, progress } = remote(
				`umask 077; set -C; cat > ${root}/${name} && sync`,
				signal,
			);
			child.stdout.resume();
			const [sent, ended] = await Promise.allSettled([
				send(source, child.stdin, progress),
				closed,
			]);
			if (ended.status === "rejected") throw ended.reason;
			if (sent.status === "rejected") throw sent.reason;
		},
		async *read(name) {
			const { child, closed, progress } = remote(`cat ${root}/${name}`);
			child.stdin.end();
			try {
				for await (const part of child.stdout) {
					progress();
					yield part;
				}
				await closed;
			} finally {
				child.kill("SIGKILL");
			}
		},
		async rename(from, to) {
			await result(`mv -f ${root}/${from} ${root}/${to} && sync`);
		},
		async remove(name) {
			await result(
				`rm -f ${root}/${name}`,
				new AbortController().signal,
				Math.min(idleMs, removeMs),
			);
		},
	};
}

export async function backupDestination(
	address: string,
	external: boolean,
	home: string,
	{
		diskOf = async (path: string) => (await stat(path)).dev,
		idleMs = 600_000,
		signal = new AbortController().signal,
	}: {
		readonly diskOf?: (path: string) => Promise<number>;
		readonly idleMs?: number;
		readonly signal?: AbortSignal;
	} = {},
): Promise<BackupDestination> {
	if (!address.startsWith("ssh://")) {
		const root = await storeLocation({ store: address, external });
		const confirm = async () => {
			if (
				(await diskOf(await nearestExisting(root))) ===
				(await diskOf(await nearestExisting(home)))
			)
				throw new Error(
					`${root} is on the same disk and file system as your backups. Check that the other disk is mounted, or choose a folder on another disk.`,
				);
		};
		await confirm();
		return directoryDestination(root, confirm);
	}
	const found = sshAddress.exec(address)?.groups;
	if (!found?.host || !found.path)
		throw new Error("Give --copy-to as ssh://owner@host/absolute/folder.");
	if (!external)
		throw new Error(
			"HoBo keeps Nod’s data on your own hardware unless you choose otherwise, and cannot tell who owns the computer at this address. Add --external-store to choose it.",
		);
	return sshDestination(found.host, found.port, found.path, signal, idleMs);
}

export async function copyBackup(
	destination: BackupDestination,
	{
		digest,
		key,
		name,
		path,
		prefix,
		retain,
		signal,
	}: {
		readonly digest: Digest;
		readonly key: KeyObject;
		readonly name: string;
		readonly path: string;
		readonly prefix: string;
		readonly retain: number;
		readonly signal: AbortSignal;
	},
) {
	const verified = async (stored: string) => {
		const found = await openBackup(
			stoppable(destination.read(stored), signal),
			{ key },
		).catch((error) => {
			throw new CopyFailure(
				"unverified",
				"The copy could not be read back intact. Check that disk or connection.",
				{ cause: error },
			);
		});
		signal.throwIfAborted();
		if (found.digest !== digest)
			throw new CopyFailure("unverified", "The stored copy is another backup.");
	};
	await destination.prepare();
	const partial = `${prefix}upload.partial`;
	const present = await destination.list();
	if (present.includes(partial)) await destination.remove(partial);
	const intact =
		present.includes(name) &&
		(await verified(name).then(
			() => true,
			() => false,
		));
	signal.throwIfAborted();
	if (!intact) {
		try {
			await destination.write(partial, createReadStream(path), signal);
			await verified(partial);
			await destination.rename(partial, name);
		} catch (error) {
			await destination.remove(partial).catch(() => undefined);
			throw error;
		}
	}
	const stored = (await destination.list())
		.filter((each) => each.startsWith(prefix) && each.endsWith(".nod"))
		.sort()
		.reverse();
	for (const old of stored.slice(retain))
		if (old < name) await destination.remove(old);
}
