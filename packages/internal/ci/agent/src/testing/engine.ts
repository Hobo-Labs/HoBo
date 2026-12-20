import type {
	EngineAnswer,
	EngineRequest,
	ResolutionEngine,
} from "../resolver.js";

export function scriptedEngine(
	answer: (
		request: EngineRequest,
	) => EngineAnswer["regions"] | Promise<EngineAnswer["regions"]>,
	identity = { id: "scripted", model: "scripted-model" },
): ResolutionEngine & { requests: EngineRequest[] } {
	const requests: EngineRequest[] = [];
	return {
		...identity,
		requests,
		async resolve(request) {
			requests.push(request);
			return {
				regions: await answer(request),
				usage: { inputTokens: 100, outputTokens: 20 },
			};
		},
	};
}

export const takeBoth = (confidence = 0.95) =>
	scriptedEngine((request) =>
		request.regions.map((region) => ({
			id: region.id,
			resolution: region.ours + region.theirs,
			confidence,
		})),
	);
