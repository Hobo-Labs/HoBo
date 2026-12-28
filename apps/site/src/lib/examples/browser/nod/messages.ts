import type { Turn } from "@hobo/ai/model-route";
import type { InferenceRoute, ModelReport } from "@hobo/ai/models";

export type HostMessage =
	| { type: "start"; memoryMiB: number }
	| { type: "routes"; routes: InferenceRoute[] }
	| { type: "connect" }
	| { type: "stop" };

export type WorkerMessage =
	| { type: "step"; text: string }
	| { type: "ready" }
	| { type: "harness"; text: string }
	| { type: "report"; report: ModelReport }
	| { type: "error"; message: string }
	| { type: "model"; progress: number }
	| { type: "stopped"; error?: string };

export type ModelRequest = { id: string; turns: Turn[]; maxTokens: number };
export type ModelReply =
	| { id: string; text: string }
	| { id: string; done: true; error?: string }
	| { progress: number };
