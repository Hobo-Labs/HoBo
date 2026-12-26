import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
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

const lifelines = new Set<Server>();

function listenOn(path: string): Promise<Server> {
	return new Promise((resolve, reject) => {
		const server = createServer((peer) => peer.destroy());
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			server.unref();
			resolve(server);
		});
	});
}

export async function claimAgentDirectory(
	run: string,
): Promise<AgentDirectory> {
	mkdirSync(run, { recursive: true, mode: 0o711 });
	for (let attempt = 1; ; attempt += 1) {
		const id = randomBytes(4).toString("hex");
		const starting = join(run, `starting-${id}`);
		const path = join(run, `agent-${id}`);
		let lifeline: Server | undefined;
		try {
			mkdirSync(starting, { mode: 0o711 });
			chmodSync(starting, 0o711);
			lifeline = await listenOn(join(starting, LIFELINE));
			renameSync(starting, path);
			lifelines.add(lifeline);
			return { path };
		} catch (error) {
			lifeline?.close();
			if (errorCode(error) !== "ENOENT" || attempt === CLAIM_ATTEMPTS)
				throw error;
		}
	}
}

function lifelineAnswer(dir: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect(join(dir, LIFELINE));
		socket.once("connect", () => {
			socket.destroy();
			resolve("answered");
		});
		socket.once("error", (error) => resolve(errorCode(error) ?? String(error)));
	});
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
	for (const name of readdirSync(run)) {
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
