import { join } from "node:path";
import { ensureWasmtimeBinary } from "../src/index.js";

export const TEST_TOOLS_HOME_ENV = "HOBO_TEST_TOOLS_HOME";

export function testToolsHome(env: NodeJS.ProcessEnv = process.env): string {
	const named = env[TEST_TOOLS_HOME_ENV]?.trim();
	if (named) return named;
	return join(
		import.meta.dirname,
		"..",
		"..",
		"..",
		"..",
		".cache",
		"hobo-test-tools",
	);
}

export default async function setup(): Promise<void> {
	if (process.env.HOBO_WASMTIME_BIN) return;
	try {
		const wasmtime = await ensureWasmtimeBinary({
			hoboHome: testToolsHome(),
		});
		process.env.HOBO_WASMTIME_BIN = wasmtime.binPath;
	} catch (error) {
		console.warn(
			`wasmtime global setup: warm cache unavailable (${String(error)}); tests will resolve wasmtime individually`,
		);
	}
}
