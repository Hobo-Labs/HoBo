import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";

export interface ActorProcessDriver {
	acquire(key: string, holderId: string): Promise<bigint>;
	append(
		key: string,
		eventId: string,
		expectedRevision: number,
	): Promise<number>;
	read(key: string): Promise<readonly string[]>;
	release(key: string): Promise<void>;
}

export interface ActorProcess extends ActorProcessDriver {
	kill(): Promise<void>;
}

export interface ActorProcessCommand {
	readonly modulePath: string;
	readonly args?: readonly string[];
	readonly execArgv?: readonly string[];
	readonly cwd?: string;
}

type ActorProcessResult = bigint | number | readonly string[] | undefined;

type ActorProcessCall = {
	[Method in keyof ActorProcessDriver]: {
		readonly method: Method;
		readonly args: Parameters<ActorProcessDriver[Method]>;
	};
}[keyof ActorProcessDriver];

interface ActorProcessRequest {
	readonly id: number;
	readonly call: ActorProcessCall;
}

type ActorProcessReply =
	| { readonly kind: "ready" }
	| {
			readonly kind: "result";
			readonly id: number;
			readonly value: ActorProcessResult;
	  }
	| { readonly kind: "error"; readonly id: number; readonly message: string };

interface PendingCall {
	resolve(value: ActorProcessResult): void;
	reject(error: Error): void;
}

const LOG_LIMIT = 8_000;

async function dispatch(
	driver: ActorProcessDriver,
	call: ActorProcessCall,
): Promise<ActorProcessResult> {
	switch (call.method) {
		case "acquire":
			return driver.acquire(...call.args);
		case "append":
			return driver.append(...call.args);
		case "read":
			return driver.read(...call.args);
		case "release":
			await driver.release(...call.args);
			return undefined;
	}
}

export function serveActorProcess(driver: ActorProcessDriver): void {
	const reply = (message: ActorProcessReply) => process.send?.(message);
	let queue = Promise.resolve();
	process.on("message", ({ id, call }: ActorProcessRequest) => {
		queue = queue.then(async () => {
			try {
				reply({ kind: "result", id, value: await dispatch(driver, call) });
			} catch (error) {
				reply({ kind: "error", id, message: String(error) });
			}
		});
	});
	process.once("disconnect", () => process.exit(0));
	reply({ kind: "ready" });
}

export async function startActorProcess(
	command: ActorProcessCommand,
): Promise<ActorProcess> {
	const child = fork(command.modulePath, [...(command.args ?? [])], {
		cwd: command.cwd,
		execArgv: [...(command.execArgv ?? [])],
		serialization: "advanced",
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	});
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream?.on("data", (chunk) => {
			log = (log + String(chunk)).slice(-LOG_LIMIT);
		});
	const pending = new Map<number, PendingCall>();
	const exited = once(child, "exit");
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", () => {
			const error = new Error(`actor process ${child.pid} exited\n${log}`);
			reject(error);
			for (const call of pending.values()) call.reject(error);
			pending.clear();
		});
		child.on("message", (message: ActorProcessReply) => {
			if (message.kind === "ready") {
				resolve();
				return;
			}
			const call = pending.get(message.id);
			pending.delete(message.id);
			if (message.kind === "result") call?.resolve(message.value);
			else call?.reject(new Error(message.message));
		});
	});
	return actorProcess(child, exited, pending);
}

function actorProcess(
	child: ChildProcess,
	exited: Promise<readonly (number | string | null)[]>,
	pending: Map<number, PendingCall>,
): ActorProcess {
	let sequence = 0;
	const send = <T extends ActorProcessResult>(
		call: ActorProcessCall,
	): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const id = ++sequence;
			pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
			});
			child.send({ id, call } satisfies ActorProcessRequest, (error) => {
				if (error === null) return;
				pending.delete(id);
				reject(error);
			});
		});
	return {
		acquire: (...args) => send({ method: "acquire", args }),
		append: (...args) => send({ method: "append", args }),
		read: (...args) => send({ method: "read", args }),
		async release(...args) {
			await send({ method: "release", args });
		},
		async kill() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}
