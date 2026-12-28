import { defaultRoutes } from "@hobo/ai/model-plan";
import {
	type InferenceRoute,
	type ModelReport,
	noReport,
} from "@hobo/ai/models";

function store<T>(initial: T) {
	let current = initial;
	const listeners = new Set<(value: T) => void>();
	return {
		set(next: T) {
			current = next;
			for (const listener of listeners) listener(current);
		},
		follow(listener: (value: T) => void) {
			listeners.add(listener);
			listener(current);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

export const modelRoutes = store<InferenceRoute[]>(defaultRoutes);
export const modelReport = store<ModelReport>(noReport);
