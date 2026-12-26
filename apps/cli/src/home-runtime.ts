import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	bootstrapDefaultProviders,
	createDefaultYardRuntime,
	type DefaultYardRuntimeOptions,
	toRegistrableProvider,
} from "./compose.js";
import { createBareMetalProvider } from "./local-provider.js";
import { withLocalStateLockQueued } from "./local-state-lock.js";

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
	await bootstrapDefaultProviders(runtime, [
		toRegistrableProvider(createCloudflareProvider()),
		createBareMetalProvider(),
	]);
	return runtime;
}
