import { afterEach, beforeEach } from "vitest";
import {
	ENGINE_READY_TIMEOUT_MS,
	ENGINE_STOP_GRACE_MS,
	type LocalRivetTestEngine,
	startLocalRivetTestEngine,
} from "./rivet-test-engine.js";

const ENGINE_HOOK_TIMEOUT_MS =
	ENGINE_READY_TIMEOUT_MS + ENGINE_STOP_GRACE_MS + 5_000;

export function useLocalRivetTestEngine(
	prefix?: string,
): () => LocalRivetTestEngine {
	let engine: LocalRivetTestEngine | undefined;
	beforeEach(async () => {
		engine = await startLocalRivetTestEngine(prefix);
	}, ENGINE_HOOK_TIMEOUT_MS);
	afterEach(async () => {
		await engine?.stop();
		engine = undefined;
	}, ENGINE_HOOK_TIMEOUT_MS);
	return () => {
		if (!engine) throw new Error("the local Rivet engine is not running");
		return engine;
	};
}
