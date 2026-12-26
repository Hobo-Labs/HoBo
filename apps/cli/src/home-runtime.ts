import { join } from "node:path";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	bootstrapDefaultProviders,
	createDefaultYardRuntime,
	type DefaultYardRuntimeOptions,
	toRegistrableProvider,
} from "./compose.js";
import { createBareMetalProvider } from "./local-provider.js";

export async function openHomeRuntime(
	home: string | undefined,
	options: DefaultYardRuntimeOptions,
) {
	const runtime = createDefaultYardRuntime({
		...(home === undefined ? undefined : { dataDir: join(home, "runtime") }),
		...options,
	});
	await bootstrapDefaultProviders(runtime, [
		toRegistrableProvider(createCloudflareProvider()),
		createBareMetalProvider(),
	]);
	return runtime;
}
