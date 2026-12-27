import { once } from "node:events";
import type { Stats } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import type { Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { FetchHandler, Queue } from "@hobo/core";

import {
	type LocalDownReportRecord,
	LocalDownReportRecordSchema,
} from "./_generated/provider_local_pb.js";
import { deterministicLocalResourceName } from "./definition.js";

export type LocalDownReport = LocalDownReportRecord;

type Teardown = () => void | Promise<void>;

export interface LocalRealization {
	readonly physicalName: string;
	revoke(): Promise<void>;
	present(): Promise<boolean>;
}

export interface RevocableRealization<Handle> extends LocalRealization {
	readonly handle: Handle;
}

export interface LocalDownLoop {
	register(realization: LocalRealization): void;
	down(): Promise<LocalDownReport>;
}

const REVOKE_TIMEOUT_MS = 30_000;
const RESPONSE_GRACE_MS = 5_000;
const SQLITE_FILE_SUFFIXES = ["-wal", "-shm", "-journal", ""] as const;
const nothingToTearDown: Teardown = () => {};

function untilItSucceeds(teardown: Teardown): () => Promise<void> {
	let done = false;
	return async () => {
		if (done) return;
		await teardown();
		done = true;
	};
}

async function revokeAndConfirm(realization: LocalRealization): Promise<void> {
	await realization.revoke();
	if (await realization.present())
		throw new Error("the resource is still there after it was revoked");
}

async function within(timeoutMs: number, work: Promise<void>): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`not revoked within ${timeoutMs} ms`)),
			timeoutMs,
		);
	});
	try {
		await Promise.race([work, expired]);
	} finally {
		clearTimeout(timer);
	}
}

export function createLocalDownLoop(
	timeoutMs: number = REVOKE_TIMEOUT_MS,
): LocalDownLoop {
	const registered = new Map<string, LocalRealization>();
	const attempts = new Map<string, Promise<void>>();
	let running: Promise<LocalDownReport> | undefined;

	function attempt(realization: LocalRealization): Promise<void> {
		const { physicalName } = realization;
		const pending =
			attempts.get(physicalName) ??
			revokeAndConfirm(realization).finally(() => {
				attempts.delete(physicalName);
			});
		attempts.set(physicalName, pending);
		return pending;
	}

	async function revokeAll(): Promise<LocalDownReport> {
		const report = create(LocalDownReportRecordSchema);
		for (const [physicalName, realization] of [...registered].reverse()) {
			try {
				await within(timeoutMs, attempt(realization));
				registered.delete(physicalName);
				report.revoked.push(physicalName);
			} catch (error) {
				report.remaining.push({
					$typeName: "hobo.provider.local.LocalRemainingResourceRecord",
					physicalName,
					reason: String(error),
				});
			}
		}
		return report;
	}

	return Object.freeze({
		register(realization: LocalRealization): void {
			const { physicalName } = realization;
			if (running !== undefined)
				throw new Error(
					`${physicalName} cannot be registered while down is running`,
				);
			if (registered.has(physicalName))
				throw new Error(`${physicalName} is already registered`);
			registered.set(physicalName, realization);
		},
		down(): Promise<LocalDownReport> {
			running ??= revokeAll().finally(() => {
				running = undefined;
			});
			return running;
		},
	});
}

export function localHttpServerRealization(
	logicalId: string,
	server: Server,
	teardown: Teardown = nothingToTearDown,
	responseGraceMs: number = RESPONSE_GRACE_MS,
): LocalRealization {
	const physicalName = deterministicLocalResourceName(
		"local:node-http-server",
		logicalId,
	);
	if (server.listening)
		throw new Error(
			`${physicalName} must be realized before its server listens, or connections it already holds could not be closed`,
		);
	const sockets = new Set<Socket>();
	const responses = new Set<ServerResponse>();
	const tearDownOnce = untilItSucceeds(teardown);
	let revoked = false;
	server.on("connection", (socket: Socket) => {
		if (revoked) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.prependListener("request", (_request, response: ServerResponse) => {
		responses.add(response);
		response.once("close", () => responses.delete(response));
	});
	server.on("listening", () => {
		if (revoked) server.close();
	});
	return Object.freeze({
		physicalName,
		async revoke() {
			revoked = true;
			if (server.listening) server.close();
			await within(
				responseGraceMs,
				Promise.all(
					[...responses].map((response) => once(response, "close")),
				).then(() => {}),
			).catch(() => {});
			await Promise.all(
				[...sockets].map(
					(socket) =>
						new Promise<void>((resolve) => {
							socket.once("close", () => resolve());
							socket.destroy();
						}),
				),
			);
			await tearDownOnce();
		},
		async present() {
			return server.listening || sockets.size > 0;
		},
	});
}

export function localSqliteFilePath(
	directory: string,
	logicalId: string,
): string {
	return join(
		directory,
		`${deterministicLocalResourceName("local:sqlite-file", logicalId)}.sqlite`,
	);
}

async function statusOf(path: string): Promise<Stats | undefined> {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

export function localSqliteFileRealization(
	logicalId: string,
	file: string,
	close: Teardown = nothingToTearDown,
): LocalRealization {
	const paths = SQLITE_FILE_SUFFIXES.map((suffix) => `${file}${suffix}`);
	const closeOnce = untilItSucceeds(close);
	return Object.freeze({
		physicalName: deterministicLocalResourceName(
			"local:sqlite-file",
			logicalId,
		),
		async revoke() {
			if ((await statusOf(file))?.isSymbolicLink())
				throw new Error(
					`${file} is a symbolic link, so deleting it would leave the store`,
				);
			await closeOnce();
			for (const path of paths) await rm(path, { force: true });
		},
		async present() {
			return (await Promise.all(paths.map(statusOf))).some(
				(status) => status !== undefined,
			);
		},
	});
}

interface HeldTarget<Target> {
	current(): Target;
	track<Result>(run: (target: Target) => Promise<Result>): Promise<Result>;
}

function inMemoryRealization<Target, Handle>(
	physicalName: string,
	target: Target,
	expose: (held: HeldTarget<Target>) => Handle,
	teardown: Teardown,
): RevocableRealization<Handle> {
	let reachable: { readonly target: Target } | undefined = { target };
	const inFlight = new Set<Promise<void>>();
	const tearDownOnce = untilItSucceeds(teardown);
	function current(): Target {
		if (reachable === undefined) throw new Error(`${physicalName} was revoked`);
		return reachable.target;
	}
	async function track<Result>(
		run: (target: Target) => Promise<Result>,
	): Promise<Result> {
		const result = run(current());
		const settled: Promise<void> = result.then(
			() => {
				inFlight.delete(settled);
			},
			() => {
				inFlight.delete(settled);
			},
		);
		inFlight.add(settled);
		return result;
	}
	return Object.freeze({
		physicalName,
		handle: expose({ current, track }),
		async revoke() {
			reachable = undefined;
			await Promise.all(inFlight);
			await tearDownOnce();
		},
		async present() {
			return reachable !== undefined || inFlight.size > 0;
		},
	});
}

export function revocableQueueRealization(
	logicalId: string,
	queue: Queue,
): RevocableRealization<Queue> {
	return inMemoryRealization(
		deterministicLocalResourceName("local:in-memory-queue", logicalId),
		queue,
		({ current, track }) =>
			Object.freeze<Queue>({
				enqueue: (name, body, options) =>
					track((held) => held.enqueue(name, body, options)),
				dequeue: (name, options) => current().dequeue(name, options),
				handle: (name, handler, options) =>
					track((held) =>
						held.handle(
							name,
							async (message) => {
								current();
								await handler(message);
							},
							options,
						),
					),
				complete: (messageId, leaseId) =>
					current().complete(messageId, leaseId),
				release: (messageId, leaseId) => current().release(messageId, leaseId),
				simulateRedelivery: (messageId) =>
					current().simulateRedelivery(messageId),
				signal: (actorKey, message, options) =>
					track((held) => held.signal(actorKey, message, options)),
			}),
		nothingToTearDown,
	);
}

export function revocableWorkerRealization(
	logicalId: string,
	handler: FetchHandler,
	close: Teardown = nothingToTearDown,
): RevocableRealization<FetchHandler> {
	return inMemoryRealization(
		deterministicLocalResourceName("local:in-process-worker", logicalId),
		handler,
		({ track }): FetchHandler =>
			(request) =>
				track(async (held) => held(request)),
		close,
	);
}
