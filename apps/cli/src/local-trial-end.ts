import { setTimeout as setTimeoutAsync } from "node:timers/promises";

const CHECK_MS = 1_000;
const READ_ATTEMPTS = 60;
const MAX_RETRY_MS = 60_000;

export type LocalTrialEnds = {
	readonly trial: number | undefined;
	readonly ttl: number | undefined;
};

export async function settledTrialState(
	read: () => Promise<"kept" | "running" | "ended">,
	signal: AbortSignal,
): Promise<"kept" | "ended"> {
	for (let attempt = 1; !signal.aborted; attempt += 1) {
		try {
			const state = await read();
			if (state !== "running") return state;
		} catch {
			if (attempt >= READ_ATTEMPTS) break;
		}
		await setTimeoutAsync(CHECK_MS);
	}
	return "ended";
}

export type LocalTrialView = {
	readonly id: string;
	readonly state: "kept" | "running" | "ended";
	readonly endsAt: number | undefined;
};

const ENDED =
	"The trial in this folder has ended. Run `hobo claim status trial` to see its cleanup.";

export async function startWithinTrial(input: {
	readonly start: (signal?: AbortSignal) => Promise<void>;
	readonly read: () => Promise<LocalTrialView | undefined>;
	readonly stop: (trialId: string) => Promise<void>;
}): Promise<void> {
	const trial = await input.read();
	if (trial?.state === "ended") throw new Error(ENDED);
	if (trial?.state !== "running" || trial.endsAt === undefined)
		return input.start();
	const { id, endsAt } = trial;
	const ended = async () =>
		(await settledTrialState(
			async () => (await input.read())?.state ?? "ended",
			new AbortController().signal,
		)) === "ended";
	const cut = new AbortController();
	const finished = new AbortController();
	const watching = setTimeoutAsync(
		Math.max(0, endsAt - Date.now()),
		undefined,
		{ signal: finished.signal },
	).then(
		async () => {
			if (await ended()) cut.abort();
		},
		() => undefined,
	);
	const [started] = await Promise.allSettled([input.start(cut.signal)]);
	finished.abort();
	await watching;
	if (cut.signal.aborted || (Date.now() >= endsAt && (await ended()))) {
		try {
			await input.stop(id);
		} catch (cause) {
			throw new Error(
				`${ENDED} Its containers could not be stopped yet. \`hobo serve control\` removes them while it runs.`,
				{ cause },
			);
		}
		throw new Error(ENDED);
	}
	if (started.status === "rejected") throw started.reason;
}

export function enforceLocalTrialEnd(input: {
	readonly ends: LocalTrialEnds;
	readonly state: () => Promise<"kept" | "running" | "ended">;
	readonly stop: () => Promise<void>;
	readonly stopped: () => void;
}): () => void {
	let trialEnd = input.ends.trial;
	let unreadable = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancelled = false;
	let delay = CHECK_MS;
	const mustStop = async () => {
		const now = Date.now();
		if (input.ends.ttl !== undefined && now >= input.ends.ttl) return true;
		if (trialEnd === undefined || now < trialEnd) return false;
		try {
			const state = await input.state();
			if (state === "kept") trialEnd = undefined;
			return state === "ended";
		} catch {
			unreadable += 1;
			return unreadable >= READ_ATTEMPTS;
		}
	};
	const check = async () => {
		if (await mustStop()) {
			if (cancelled) return;
			try {
				await input.stop();
				input.stopped();
				return;
			} catch {
				cancelled = false;
				delay = Math.min(delay * 2, MAX_RETRY_MS);
			}
		}
		if (!cancelled) timer = setTimeout(check, delay);
	};
	timer = setTimeout(check, 0);
	return () => {
		cancelled = true;
		clearTimeout(timer);
	};
}
