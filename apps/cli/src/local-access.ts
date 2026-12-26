import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ClaimError } from "@hobo/claims";
import type { ApplicationAccess } from "@hobo/ui-control-api";
import { LocalCredentialRefusal } from "./local-container-credentials.js";
import {
	localAccessCredential,
	type OpenOwnerSession,
	readLocalAccess,
	terminalSignInFrom,
} from "./local-containers.js";
import { unappliedSecrets } from "./local-deployment.js";
import {
	createFileOneTimeActionStore,
	type FileOneTimeActionStore,
} from "./one-time-action-store-file.js";
import {
	createOwnerStoreSessions,
	type OwnerStoreEntries,
} from "./owner-store-session.js";

const handoffMs = 120_000;

type Session = Readonly<{
	entries: OwnerStoreEntries;
	signOut: () => Promise<void>;
}>;

type Handoff = Session &
	Readonly<{ id: string; expiry: ReturnType<typeof setTimeout> }>;

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(new Error("The request was replaced"));
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		work
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", stop));
	});
}

export interface LocalAccessInput {
	readonly id: string;
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly tenant: string;
	readonly origin: () => Promise<string | undefined>;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly openSession?: OpenOwnerSession | undefined;
	readonly report?: ((line: string) => void) | undefined;
	readonly now?: (() => number) | undefined;
}

export function openLocalAccess({
	hoboHome,
	id: deployment,
	now = Date.now,
	openSession = () =>
		createOwnerStoreSessions({ signIn: terminalSignInFrom(hoboHome) }),
	ownerEntries,
	origin,
	projectDir,
	report,
	tenant,
}: LocalAccessInput): ApplicationAccess & { close(): Promise<void> } {
	let opened: FileOneTimeActionStore | undefined;
	let held: Handoff | undefined;
	let closed = false;
	let request = new AbortController();
	let signing: Promise<Session> | undefined;
	let abandon = async () => {};
	const actions = () => {
		opened ??= createFileOneTimeActionStore({
			home: join(hoboHome, "local-containers", `${deployment}.handoff`),
			key: randomBytes(32).toString("base64"),
		});
		return opened;
	};
	const principal = (nowMs: number) =>
		actions().owner({ tenant, namespace: deployment, nowMs });
	const problem = (error: Error) => {
		const next =
			error instanceof LocalCredentialRefusal
				? ` ${error.refusal().remediation.join(" ")}`
				: "";
		report?.(
			`hobo serve control: the sign-in value was not handed over. ${error.message.replace(/\.$/u, "")}.${next}`,
		);
	};
	const read = (entries: OwnerStoreEntries) =>
		readLocalAccess(projectDir, hoboHome, entries, (secrets) =>
			unappliedSecrets(projectDir, secrets).catch(() => {
				report?.(
					"hobo serve control: HoBo could not confirm that the running services use the saved sign-in value. If the application refuses it, run `hobo up`.",
				);
				return [];
			}),
		);

	async function end(handoff: Handoff | undefined) {
		if (!handoff) return;
		clearTimeout(handoff.expiry);
		try {
			await actions().revoke(handoff.id);
		} catch (error) {
			report?.(
				`hobo serve control: the spent handoff file could not be deleted. It holds no sign-in value. ${String(error)}`,
			);
		} finally {
			await handoff.signOut();
		}
	}
	async function replace(next?: Handoff) {
		const previous = held;
		held = next;
		await end(previous);
	}
	async function openEntries(): Promise<Session> {
		if (ownerEntries)
			return { entries: ownerEntries(projectDir), signOut: async () => {} };
		const session = openSession();
		let ended: Promise<void> | undefined;
		const signOut = () =>
			(ended ??= session
				.close()
				.catch((error: Error) =>
					report?.(`hobo serve control: ${error.message}`),
				));
		abandon = signOut;
		try {
			const state = await session.establish(projectDir, "cd").catch(() => {
				throw new Error("The secret store did not answer.");
			});
			if (state.status === "established")
				return { entries: session.entries(projectDir, "cd"), signOut };
			throw new Error(
				state.status === "unchosen"
					? "No secret store is chosen for this project. Choose one with HoBo MCP's choose_secret_store."
					: `Sign-in to ${state.store} did not complete (${state.code}).`,
			);
		} catch (error) {
			await signOut();
			throw error;
		} finally {
			abandon = async () => {};
		}
	}
	function signIn() {
		signing ??= openEntries().finally(() => {
			signing = undefined;
		});
		return signing;
	}
	async function prepare(audience: string, signal: AbortSignal) {
		const session = await untilAborted(signIn(), signal);
		const id = randomBytes(32).toString("base64url");
		const expiry = setTimeout(() => {
			if (held?.id === id) void replace();
		}, handoffMs).unref();
		const handoff = { id, ...session, expiry };
		try {
			await read(session.entries);
			const at = now();
			await actions().expire(at);
			await actions().put({
				id,
				value: deployment,
				owner: principal(at),
				audience,
				expiresAt: at + handoffMs,
				singleUse: true,
				now: at,
			});
			signal.throwIfAborted();
			return handoff;
		} catch (error) {
			await end(handoff);
			throw error;
		}
	}

	return {
		available: async () =>
			(await localAccessCredential(projectDir, hoboHome)) !== undefined,
		async offer() {
			request.abort();
			if (closed) return "application_closed";
			request = new AbortController();
			const { signal } = request;
			await replace();
			const audience = await origin();
			if (signal.aborted) return "handoff_spent";
			if (!audience) {
				await abandon();
				return "application_closed";
			}
			const handoff = await prepare(audience, signal).catch((error: Error) => {
				if (!signal.aborted) problem(error);
			});
			if (!handoff)
				return signal.aborted ? "handoff_spent" : "store_unavailable";
			await replace(handoff);
			return {
				status: "offered",
				handoffId: handoff.id,
				origin: audience,
				validForMs: handoffMs,
			};
		},
		async redeem(handoffId) {
			const audience = await origin();
			if (!audience) return "application_closed";
			const at = now();
			const handoff = held;
			if (handoff?.id !== handoffId) return "handoff_spent";
			try {
				await actions().redeem({
					id: handoffId,
					principal: principal(at),
					audience,
					now: at,
				});
			} catch (error) {
				if (error instanceof ClaimError) return "handoff_spent";
				throw error;
			}
			if (held === handoff) held = undefined;
			const value = await read(handoff.entries).catch(problem);
			await end(handoff);
			return value
				? { status: "revealed", origin: audience, value }
				: "store_unavailable";
		},
		async close() {
			closed = true;
			request.abort();
			await Promise.all([replace(), abandon()]);
		},
	};
}
