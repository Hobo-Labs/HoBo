import type { ModelChoice } from "./models.js";

let current: ModelChoice = { connections: [] };
const listeners = new Set<(choice: ModelChoice) => void>();

export function chooseModel(next: ModelChoice) {
	current = next;
	for (const listener of listeners) listener(current);
}

export function followModel(listener: (choice: ModelChoice) => void) {
	listeners.add(listener);
	listener(current);
	return () => {
		listeners.delete(listener);
	};
}
