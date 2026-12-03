import { bindle } from "../../../../../core/src/bindles/bindle.js";
import { sessionReplay } from "../../../../../core/src/bindles/session-replay.js";
import type { BindleRuntimeContext } from "../../../../../core/src/bindles/types.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
	withCloudflareEventualKv,
} from "../../src/cloudflare-runtime.js";

export const entrypoint = (context?: BindleRuntimeContext) => async () => {
	const value = await cloudflareBindings(context).kv("cache").get("greeting");
	return new Response(
		value === undefined ? "missing" : new TextDecoder().decode(value),
	);
};

export const neutralApplication = bindle(
	"kv-app",
	{
		require: ["http", "kv-eventual-read"],
		runtimes: ["javascript"],
	},
	(builder) => {
		const cache = builder.kv().allow("get");
		const web = builder
			.web(entrypoint)
			.with(sessionReplay({ enabled: false }))
			.dependsOn(cache);
		return { cache, web };
	},
);

export const application = withCloudflareEventualKv(neutralApplication, {
	cache: {
		mode: "read-only",
		grantEpoch: `sha256:${"1".repeat(64)}`,
		namespaceEpoch: `sha256:${"4".repeat(64)}`,
	},
});

export default bindleCloudflareWorker(application, "web");
