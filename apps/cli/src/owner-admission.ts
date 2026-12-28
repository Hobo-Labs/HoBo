const active = { on: { settle: "idle", shutdown: "draining" } } as const;

export const ownerStates = {
	idle: {
		on: {
			control: "controlling",
			reuse: "reusing",
			enroll: "enrolling",
			shutdown: "closed",
		},
	},
	controlling: active,
	reusing: active,
	enrolling: active,
	draining: { on: { settle: "closed" } },
	closed: { on: {} },
} as const;

type State = keyof typeof ownerStates;
type Event = keyof typeof ownerStates.idle.on | "settle";

export function ownerAdmission() {
	let state: State = "idle";
	return (event: Event) => {
		const transitions: Partial<Record<Event, State>> = ownerStates[state].on;
		const next = transitions[event];
		if (!next) return false;
		state = next;
		return true;
	};
}
