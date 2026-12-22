import type { Turn } from "./model-route.js";

export type HostMessage =
	| { type: "start"; memoryMiB: number }
	| { type: "connect" }
	| { type: "claim" }
	| { type: "stop" };

export type WorkerMessage =
	| { type: "step"; text: string }
	| { type: "ready" }
	| { type: "error"; message: string }
	| { type: "claim"; token: string }
	| { type: "model"; progress: number }
	| { type: "stopped"; error?: string };

export type ModelRequest = { id: string; turns: Turn[]; maxTokens: number };
export type ModelReply =
	| { id: string; text: string }
	| { id: string; done: true; error?: string }
	| { progress: number };
