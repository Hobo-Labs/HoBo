import type { Turn } from "./model-route.js";
import type { ModelChoice } from "./models.js";

export type HostMessage =
	| { type: "start"; memoryMiB: number }
	| { type: "models"; choice: ModelChoice }
	| { type: "connect" }
	| { type: "stop" };

export type WorkerMessage =
	| { type: "step"; text: string }
	| { type: "ready" }
	| { type: "harness"; text: string }
	| { type: "error"; message: string }
	| { type: "model"; progress: number }
	| { type: "stopped"; error?: string };

export type ModelRequest = { id: string; turns: Turn[]; maxTokens: number };
export type ModelReply =
	| { id: string; text: string }
	| { id: string; done: true; error?: string }
	| { progress: number };
