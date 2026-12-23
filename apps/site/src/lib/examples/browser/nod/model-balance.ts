import type { InferenceRoute, InferenceTarget } from "./models.js";

export type Work =
	| { kind: "chat"; turn: string; continues: boolean }
	| { kind: "background" };

const restMs = 60_000;
const longestRestMs = 3_600_000;
const turnsKept = 32;
const requestFaults = new Set([400, 413, 422]);

function restFor(response: Response) {
	const seconds = Number(response.headers.get("retry-after"));
	return seconds > 0 ? Math.min(seconds * 1000, longestRestMs) : restMs;
}

export function modelBalance(now: () => number = Date.now) {
	const lastUsed = {
		chat: new Map<InferenceTarget, number>(),
		background: new Map<InferenceTarget, number>(),
	};
	const restUntil = new Map<string, number>();
	const turns = new Map<string, InferenceTarget>();
	let uses = 0;
	const rest = (route: InferenceRoute) => {
		const until = restUntil.get(JSON.stringify(route)) ?? 0;
		return until > now() ? until : 0;
	};
	return {
		order(routes: readonly InferenceRoute[], work: Work) {
			const pinned =
				work.kind === "chat" && work.continues
					? turns.get(work.turn)
					: undefined;
			const unsuited = ({ tag }: InferenceRoute) =>
				work.kind === "background" && tag === "browser" ? 1 : 0;
			const elsewhere = ({ tag }: InferenceRoute) => (tag === pinned ? 0 : 1);
			const used = ({ tag }: InferenceRoute) =>
				lastUsed[work.kind].get(tag) ?? 0;
			return [...routes].sort(
				(a, b) =>
					rest(a) - rest(b) ||
					unsuited(a) - unsuited(b) ||
					elsewhere(a) - elsewhere(b) ||
					used(a) - used(b),
			);
		},
		sent({ tag }: InferenceRoute, work: Work) {
			if (work.kind === "chat" && work.continues) return;
			lastUsed[work.kind].set(tag, ++uses);
		},
		answered(route: InferenceRoute, work: Work) {
			restUntil.delete(JSON.stringify(route));
			if (work.kind !== "chat") return;
			turns.delete(work.turn);
			turns.set(work.turn, route.tag);
			const [oldest] = turns.keys();
			if (turns.size > turnsKept && oldest !== undefined) turns.delete(oldest);
		},
		failed(route: InferenceRoute, response: Response) {
			if (requestFaults.has(response.status)) return;
			restUntil.set(JSON.stringify(route), now() + restFor(response));
		},
		resting: (routes: readonly InferenceRoute[]) =>
			routes.filter((route) => rest(route) > 0).map(({ tag }) => tag),
	};
}
