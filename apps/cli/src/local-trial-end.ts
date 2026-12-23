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
