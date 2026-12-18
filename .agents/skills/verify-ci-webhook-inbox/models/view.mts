type State = {
	readonly completed: Readonly<Record<string, boolean>>;
	readonly processed: Readonly<Record<string, number>>;
	readonly stamp: Readonly<Record<string, number>>;
};
type Action = "Tick" | "Jump" | "Done" | "Stuck" | "Duplicate" | "Accept" | "Process";
const NEVER = 7;
export const title = "Deduplicate a webhook delivery";
export const state = (v: State) => {
	if (Object.values(v.processed).some((count) => count > 1)) return "Delivery processed twice";
	const stored = Object.keys(v.stamp).filter((id) => v.stamp[id] !== NEVER);
	if (stored.length === 0) return "Inbox empty";
	return stored.some((id) => !v.completed[id]) ? "Delivery waiting" : "Tombstones kept";
};
export const step = (action: Action) =>
	({
		Tick: "real and host clocks advance",
		Jump: "host clock jumps",
		Done: "finish",
		Stuck: "host clock at its bound",
		Duplicate: "refuse a redelivery",
		Accept: "accept and prune",
		Process: "process and acknowledge",
	})[action] ?? action;
