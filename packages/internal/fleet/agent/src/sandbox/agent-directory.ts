import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { errorCode } from "./error-code.js";

const NAME = /^(starting|agent|dead)-([0-9a-f]{8})$/u;
const LIFELINE = "alive";
const CLAIM_ATTEMPTS = 5;

export type AgentDirectory = Readonly<{ path: string }>;

export type AbandonedDirectories = Readonly<{
	dead: readonly string[];
	unproven: readonly Readonly<{ path: string; reason: string }>[];
}>;

const DIRECT_SOCKET_PATH_BYTES = 100;

type Lifeline = Readonly<{ server: Server; directory: number }>;

const lifelines = new Set<Lifeline>();

function lifelinePath(dir: string, directory: number): string {
	const direct = join(dir, LIFELINE);
	return Buffer.byteLength(direct) <= DIRECT_SOCKET_PATH_BYTES
		? direct
		: `/proc/self/fd/${directory}/${LIFELINE}`;
}

function endLifeline({ server, directory }: Lifeline): void {
	server.close(() => closeSync(directory));
}

function listenIn(dir: string): Promise<Lifeline> {
	const directory = openSync(dir, "r");
	return new Promise((resolve, reject) => {
		const server = createServer((peer) => peer.destroy());
		const refused = (cause: Error) => {
			closeSync(directory);
			reject(cause);
		};
		server.once("error", refused);
		server.listen(lifelinePath(dir, directory), () => {
			server.off("error", refused);
			server.unref();
			resolve({ server, directory });
		});
	});
}

async function claim(
	run: string,
): Promise<Readonly<{ path: string; lifeline: Lifeline }>> {
	mkdirSync(run, { recursive: true, mode: 0o711 });
	for (let attempt = 1; ; attempt += 1) {
		const id = randomBytes(4).toString("hex");
		const starting = join(run, `starting-${id}`);
		const path = join(run, `agent-${id}`);
		let lifeline: Lifeline | undefined;
		try {
			mkdirSync(starting, { mode: 0o711 });
			chmodSync(starting, 0o711);
			lifeline = await listenIn(starting);
			renameSync(starting, path);
			return { path, lifeline };
		} catch (error) {
			if (lifeline !== undefined) endLifeline(lifeline);
			if (errorCode(error) !== "ENOENT" || attempt === CLAIM_ATTEMPTS)
				throw error;
		}
	}
}

export async function claimAgentDirectory(
	run: string,
): Promise<AgentDirectory> {
	const { path, lifeline } = await claim(run);
	lifelines.add(lifeline);
	return { path };
}

export async function inOwnDirectory<T>(
	parent: string,
	use: (path: string) => Promise<T>,
): Promise<T> {
	const { path, lifeline } = await claim(parent);
	try {
		return await use(path);
	} finally {
		rmSync(path, { recursive: true, force: true });
		endLifeline(lifeline);
	}
}

function answerOf(path: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect(path);
		socket.once("connect", () => {
			socket.destroy();
			resolve("answered");
		});
		socket.once("error", (error) => resolve(errorCode(error) ?? String(error)));
	});
}

async function lifelineAnswer(dir: string): Promise<string> {
	let directory: number;
	try {
		directory = openSync(dir, "r");
	} catch (error) {
		return errorCode(error) ?? String(error);
	}
	try {
		return await answerOf(lifelinePath(dir, directory));
	} finally {
		closeSync(directory);
	}
}

function namesIn(run: string): readonly string[] {
	try {
		return readdirSync(run);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "EACCES") return [];
		throw error;
	}
}

function takeOver(run: string, name: string, id: string): string {
	const dead = join(run, `dead-${id}`);
	try {
		renameSync(join(run, name), dead);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	return dead;
}

export async function abandonedDirectories(
	run: string,
	owns: (path: string) => boolean,
): Promise<AbandonedDirectories> {
	const dead: string[] = [];
	const unproven: { path: string; reason: string }[] = [];
	for (const name of namesIn(run)) {
		const [, state, id] = NAME.exec(name) ?? [];
		const path = join(run, name);
		if (state === undefined || id === undefined || !owns(path)) continue;
		if (state === "dead") {
			dead.push(path);
			continue;
		}
		const answer = await lifelineAnswer(path);
		if (answer === "answered") continue;
		const gone =
			answer === "ECONNREFUSED" ||
			(answer === "ENOENT" && (state === "starting" || !existsSync(path)));
		if (!gone) {
			unproven.push({ path, reason: answer });
			continue;
		}
		dead.push(takeOver(run, name, id));
	}
	return { dead, unproven };
}
