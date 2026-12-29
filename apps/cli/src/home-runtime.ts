import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withLocalStateLockQueued } from "./local-state-lock.js";
import {
	bootstrapDefaultProviders,
	createDefaultYardRuntime,
	type DefaultYardRuntimeOptions,
	defaultProviders,
} from "./platform/compose.js";

export async function openHomeRuntime(
	home: string | undefined,
	options: DefaultYardRuntimeOptions,
) {
	const dataDir =
		options.dataDir ?? (home === undefined ? undefined : join(home, "runtime"));
	if (dataDir !== undefined)
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const composed = {
		...(home !== undefined && { hoboHome: home }),
		...options,
	};
	const runtime =
		dataDir === undefined
			? createDefaultYardRuntime(composed)
			: await withLocalStateLockQueued(
					join(dataDir, "open-lock.sqlite"),
					async () => createDefaultYardRuntime({ ...composed, dataDir }),
				);
	await bootstrapDefaultProviders(runtime, defaultProviders());
	return runtime;
}
