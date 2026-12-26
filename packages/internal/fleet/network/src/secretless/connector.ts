import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	type AddressInfo,
	connect,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import { type Duplex, pipeline } from "node:stream";

import {
	createPluginRegistry,
	type ProtocolPlugin,
	type SecretlessProtocolId,
} from "./plugins.js";
import {
	type SecretlessFailureReason,
	SecretlessSessionError,
	type SessionInput,
	type TargetAddress,
} from "./session.js";

const MAX_TIMER_MS = 2_147_483_647;

export type SecretlessProtocol = SecretlessProtocolId;

export type IsolationTier = "shared" | "per-tenant" | "per-workload";

export type SecretlessLease = Readonly<{
	leaseId: string;
	protocol: SecretlessProtocol;
	localEndpoint: string;
	targetRef: string;
	expiresAt: string;
	hasCredential: boolean;
	isolation: IsolationTier;
	tenantId?: string;
	workloadId?: string;
}>;

export type LeaseHolder = Readonly<{
	tenantId?: string;
	workloadId?: string;
}>;

type SecretlessFailure = Readonly<{
	reason: SecretlessFailureReason;
	detail: string;
}>;

export type SecretlessMediation =
	| Readonly<{
			ok: true;
			protocol: SecretlessProtocol;
			handshakeBytes: number;
			bytesProxied: number;
	  }>
	| (SecretlessFailure & Readonly<{ ok: false }>);

export type SecretlessSessionFailure = SecretlessFailure &
	Readonly<{ leaseId: string; protocol: SecretlessProtocol }>;

export type SecretlessConnectorOptions = Readonly<{
	localHost?: string;
	leaseTtlSeconds?: number;
	maxLeaseLifetimeSeconds?: number;
	handshakeTimeoutMs?: number;
	isolation?: IsolationTier;
	plugins?: readonly ProtocolPlugin[];
	now?: () => string;
	onSessionFailure?: (failure: SecretlessSessionFailure) => void;
}>;

export type SecretlessLeaseRequest = Readonly<{
	protocol: SecretlessProtocol;
	targetRef: string;
	credentialMaterial?: string | undefined;
	namedHost?: string;
	localPort?: number;
	tenantId?: string;
	workloadId?: string;
	isolation?: IsolationTier;
}>;

type OpenLease = {
	lease: SecretlessLease;
	readonly lifetimeEndsAt: number;
	readonly server: Server;
	readonly sockets: Set<Socket>;
	readonly openSession: (input: SessionInput) => Promise<Duplex | null>;
	readonly refusal: (reason: SecretlessFailureReason) => Buffer | undefined;
	readonly redact: (text: string) => string;
	readonly ended: AbortController;
	expiry: NodeJS.Timeout | undefined;
	bytesProxied: number;
};

type Session = Readonly<{ relay: Duplex; handshakeBytes: number }>;

export type SecretlessConnector = {
	readonly openLease: (
		input: SecretlessLeaseRequest,
	) => Promise<SecretlessLease>;
	readonly renewLease: (
		leaseId: string,
		holder: LeaseHolder,
	) => SecretlessLease | null;
	readonly closeLease: (
		leaseId: string,
		holder: LeaseHolder,
	) => Promise<boolean>;
	readonly getLease: (leaseId: string) => SecretlessLease | undefined;
	readonly mediate: (
		leaseId: string,
		holder: LeaseHolder,
	) => Promise<SecretlessMediation>;
	readonly listLeases: (filter?: {
		tenantId?: string;
		workloadId?: string;
	}) => readonly SecretlessLease[];
	readonly registerPlugin: (plugin: ProtocolPlugin) => void;
	readonly listPlugins: () => readonly ProtocolPlugin[];
	readonly close: () => Promise<void>;
};

function leaseNotOpen(): SecretlessSessionError {
	return new SecretlessSessionError(
		"lease-not-open",
		"the lease is not open for this holder: it was closed, it expired, or it belongs to another tenant or workload",
	);
}

function describeFailure(
	{ reason, message }: SecretlessSessionError,
	redact: (text: string) => string,
): SecretlessFailure {
	return { reason, detail: redact(message) };
}

function sessionOpener(
	plugin: ProtocolPlugin,
	credentialMaterial: string | undefined,
): OpenLease["openSession"] {
	if (plugin.credential === "none") {
		if (credentialMaterial !== undefined)
			throw new Error(
				`secretless protocol ${plugin.id} cannot present a credential to its target; open the lease without credentialMaterial`,
			);
		return (input) => plugin.openSession(input);
	}
	if (!credentialMaterial)
		throw new Error("secretless lease requires credential material");
	return (input) => plugin.openSession({ ...input, credentialMaterial });
}

function dialTarget({ host, port }: TargetAddress): Socket {
	const socket = connect({ host, port, allowHalfOpen: true, noDelay: true });
	socket.on("error", () => undefined);
	return socket;
}

async function connected(
	socket: Socket,
	{ host, port }: TargetAddress,
): Promise<void> {
	try {
		await once(socket, "connect");
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "closed";
		throw new SecretlessSessionError(
			"target-unreachable",
			`cannot reach ${host}:${port} (${code})`,
		);
	}
}

export function createSecretlessConnector(
	options: SecretlessConnectorOptions = {},
): SecretlessConnector {
	const localHost = options.localHost ?? "127.0.0.1";
	const ttl = options.leaseTtlSeconds ?? 900;
	const maxLifetime = options.maxLeaseLifetimeSeconds ?? ttl * 4;
	const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
	const defaultIsolation = options.isolation ?? "shared";
	const now = options.now ?? (() => new Date().toISOString());
	const leases = new Map<string, OpenLease>();
	const registry = createPluginRegistry(options.plugins ?? []);
	let connectorClosed = false;

	function expireAt(from: string, lifetimeEndsAt: number): string {
		return new Date(
			Math.min(Date.parse(from) + ttl * 1000, lifetimeEndsAt),
		).toISOString();
	}

	async function endLease(open: OpenLease): Promise<void> {
		leases.delete(open.lease.leaseId);
		clearTimeout(open.expiry);
		open.ended.abort();
		const stopped = new Promise<void>((resolve) =>
			open.server.close(() => resolve()),
		);
		for (const socket of open.sockets) socket.destroy();
		await stopped;
	}

	function current(leaseId: string): OpenLease | undefined {
		const open = leases.get(leaseId);
		if (open === undefined) return undefined;
		if (Date.parse(now()) < Date.parse(open.lease.expiresAt)) return open;
		void endLease(open);
		return undefined;
	}

	function scheduleExpiry(open: OpenLease): void {
		clearTimeout(open.expiry);
		const remaining = Date.parse(open.lease.expiresAt) - Date.parse(now());
		open.expiry = setTimeout(
			() => {
				if (current(open.lease.leaseId) !== undefined) scheduleExpiry(open);
			},
			Math.min(Math.max(remaining, 1), MAX_TIMER_MS),
		);
		open.expiry.unref();
	}

	function heldBy(leaseId: string, holder: LeaseHolder): OpenLease | undefined {
		const open = current(leaseId);
		return open?.lease.tenantId === holder.tenantId &&
			open?.lease.workloadId === holder.workloadId
			? open
			: undefined;
	}

	function resolveIsolation(input: {
		tenantId?: string;
		workloadId?: string;
		isolation?: IsolationTier;
	}): IsolationTier {
		if (input.isolation) return input.isolation;
		if (defaultIsolation !== "shared") return defaultIsolation;
		if (input.workloadId) return "per-workload";
		if (input.tenantId) return "per-tenant";
		return "shared";
	}

	async function openSession(
		open: OpenLease,
		client?: Socket,
	): Promise<Session | SecretlessSessionError | null> {
		const dialed: Socket[] = [];
		let targetReached = false;
		let stopped: SecretlessSessionError | undefined;
		let interrupt: (error: SecretlessSessionError) => void = () => undefined;
		const release = () => {
			for (const socket of dialed) socket.destroy();
		};
		const interrupted = new Promise<never>((_, reject) => {
			interrupt = (error) => {
				stopped = error;
				reject(error);
			};
		});
		const startDeadline = () =>
			setTimeout(
				() =>
					interrupt(
						dialed.length === 0
							? new SecretlessSessionError(
									"protocol-error",
									`the client did not complete its request within ${handshakeTimeoutMs} ms`,
								)
							: new SecretlessSessionError(
									"target-unreachable",
									`the target opened no session within ${handshakeTimeoutMs} ms`,
								),
					),
				handshakeTimeoutMs,
			);
		let deadline = startDeadline();
		const leaseEnded = () => interrupt(leaseNotOpen());
		open.ended.signal.addEventListener("abort", leaseEnded, { once: true });
		const dial = async (address: TargetAddress): Promise<Socket> => {
			if (stopped !== undefined) throw stopped;
			if (dialed.length === 0) {
				clearTimeout(deadline);
				deadline = startDeadline();
			}
			const socket = dialTarget(address);
			dialed.push(socket);
			open.sockets.add(socket);
			socket.once("close", () => open.sockets.delete(socket));
			await connected(socket, address);
			targetReached = true;
			return socket;
		};
		try {
			const relay = await Promise.race([
				open.openSession({ targetRef: open.lease.targetRef, client, dial }),
				interrupted,
			]);
			if (relay === null) {
				release();
				return null;
			}
			const received = dialed.reduce((sum, s) => sum + s.bytesRead, 0);
			const sent = dialed.reduce((sum, s) => sum + s.bytesWritten, 0);
			if (!targetReached)
				throw new SecretlessSessionError(
					"protocol-error",
					`the ${open.lease.protocol} plugin returned a session without connecting to the target`,
				);
			if (open.lease.hasCredential && received === 0)
				throw new SecretlessSessionError(
					"protocol-error",
					`the ${open.lease.protocol} plugin returned a session before the target answered its credential`,
				);
			relay.once("close", release);
			return { relay, handshakeBytes: received + sent };
		} catch (error) {
			release();
			return error instanceof SecretlessSessionError
				? error
				: new SecretlessSessionError(
						"protocol-error",
						error instanceof Error ? error.message : String(error),
					);
		} finally {
			stopped ??= new SecretlessSessionError(
				"protocol-error",
				"the session's handshake is over",
			);
			clearTimeout(deadline);
			open.ended.signal.removeEventListener("abort", leaseEnded);
		}
	}

	function reportFailure(failure: SecretlessSessionFailure): void {
		try {
			options.onSessionFailure?.(failure);
		} catch {
			process.emitWarning(
				"the secretless onSessionFailure callback threw an error",
			);
		}
	}

	async function serve(open: OpenLease, client: Socket): Promise<void> {
		client.on("error", () => undefined);
		if (current(open.lease.leaseId) !== open) {
			client.destroy();
			return;
		}
		open.sockets.add(client);
		client.once("close", () => open.sockets.delete(client));
		const session = await openSession(open, client);
		if (session === null) {
			client.destroySoon();
			return;
		}
		if (session instanceof SecretlessSessionError) {
			const failure = describeFailure(session, open.redact);
			const farewell = open.refusal(failure.reason);
			if (farewell !== undefined) client.write(farewell);
			client.destroySoon();
			reportFailure({
				leaseId: open.lease.leaseId,
				protocol: open.lease.protocol,
				...failure,
			});
			return;
		}
		const count = (chunk: Buffer) => {
			open.bytesProxied += chunk.length;
		};
		client.on("data", count);
		session.relay.on("data", count);
		pipeline(client, session.relay, () => undefined);
		pipeline(session.relay, client, () => undefined);
	}

	return {
		async openLease(input) {
			if (connectorClosed)
				throw new Error("the secretless connector is closed");
			const plugin = registry.get(input.protocol);
			if (!plugin) {
				const offered = registry.list().map(({ id }) => id);
				throw new Error(
					`secretless protocol ${input.protocol} is not offered; this connector offers ${offered.join(", ")}`,
				);
			}
			const { credentialMaterial } = input;
			const openPluginSession = sessionOpener(plugin, credentialMaterial);
			plugin.checkTarget(input.targetRef);

			const openedAt = now();
			const lifetimeEndsAt = Date.parse(openedAt) + maxLifetime * 1000;
			const expiresAt = expireAt(openedAt, lifetimeEndsAt);
			const isolation = resolveIsolation(input);
			const server = createServer({ allowHalfOpen: true, noDelay: true });
			server.listen(input.localPort ?? 0, localHost);
			await once(server, "listening");
			if (connectorClosed) {
				server.close();
				throw new Error("the secretless connector is closed");
			}
			const lease: SecretlessLease = Object.freeze({
				leaseId: `lease_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
				protocol: input.protocol,
				localEndpoint: `${input.namedHost ?? localHost}:${(server.address() as AddressInfo).port}`,
				targetRef: input.targetRef,
				expiresAt,
				hasCredential: plugin.credential === "required",
				isolation,
				...(input.tenantId !== undefined
					? { tenantId: input.tenantId }
					: undefined),
				...(input.workloadId !== undefined
					? { workloadId: input.workloadId }
					: undefined),
			});
			const open: OpenLease = {
				lease,
				lifetimeEndsAt,
				server,
				sockets: new Set(),
				openSession: openPluginSession,
				refusal: (reason) => plugin.refusal?.(reason),
				redact: (text) =>
					credentialMaterial
						? text.replaceAll(credentialMaterial, "[redacted]")
						: text,
				ended: new AbortController(),
				expiry: undefined,
				bytesProxied: 0,
			};
			server.on("connection", (client) => void serve(open, client));
			leases.set(lease.leaseId, open);
			scheduleExpiry(open);
			return lease;
		},
		renewLease(leaseId, holder) {
			const open = heldBy(leaseId, holder);
			if (!open) return null;
			open.lease = Object.freeze({
				...open.lease,
				expiresAt: expireAt(now(), open.lifetimeEndsAt),
			});
			scheduleExpiry(open);
			return open.lease;
		},
		async closeLease(leaseId, holder) {
			const open = heldBy(leaseId, holder);
			if (!open) return false;
			await endLease(open);
			return true;
		},
		getLease(leaseId) {
			return current(leaseId)?.lease;
		},
		async mediate(leaseId, holder) {
			const open = heldBy(leaseId, holder);
			const refuse = (
				error: SecretlessSessionError,
				redact: (text: string) => string = String,
			): SecretlessMediation => ({
				ok: false,
				...describeFailure(error, redact),
			});
			if (!open) return refuse(leaseNotOpen());
			const session = await openSession(open);
			if (session instanceof SecretlessSessionError)
				return refuse(session, open.redact);
			if (session === null)
				return refuse(
					new SecretlessSessionError(
						"protocol-error",
						`the ${open.lease.protocol} plugin opened no session`,
					),
				);
			session.relay.on("error", () => undefined);
			session.relay.destroy();
			if (heldBy(leaseId, holder) !== open) return refuse(leaseNotOpen());
			return {
				ok: true,
				protocol: open.lease.protocol,
				handshakeBytes: session.handshakeBytes,
				bytesProxied: open.bytesProxied,
			};
		},
		listLeases(filter) {
			let items = [...leases.keys()].flatMap((id) => current(id)?.lease ?? []);
			if (filter?.tenantId) {
				items = items.filter((l) => l.tenantId === filter.tenantId);
			}
			if (filter?.workloadId) {
				items = items.filter((l) => l.workloadId === filter.workloadId);
			}
			return Object.freeze(
				items.sort((a, b) => a.leaseId.localeCompare(b.leaseId)),
			);
		},
		registerPlugin(plugin) {
			registry.register(plugin);
		},
		listPlugins() {
			return registry.list();
		},
		async close() {
			connectorClosed = true;
			await Promise.all([...leases.values()].map(endLease));
		},
	};
}

export function openPostgresSecretlessLease(
	connector: SecretlessConnector,
	input: Omit<SecretlessLeaseRequest, "protocol" | "credentialMaterial"> &
		Readonly<{ credentialMaterial: string }>,
): Promise<SecretlessLease> {
	return connector.openLease({ ...input, protocol: "postgres" });
}
