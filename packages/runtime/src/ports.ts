// Port shapes the authoring runtime runs on. These are the seams the engine is
// injected with — never reinvented here. The ActorHost seam is the canonical
// `@hobo/core` port (ADR-0156). A Camp supplies the implementations in
// production. Tests inject the in-memory ports from `@hobo/runtime-local`.

export type {
	ActorHost,
	ActorLease,
	ActorStateHandle,
	FoldEvent,
} from "@hobo/core";

/** Deterministic clock seam; `sleep` is journaled, never a wall-clock wait. */
export interface RuntimeClock {
	now(): string;
	nowMs(): number;
}
