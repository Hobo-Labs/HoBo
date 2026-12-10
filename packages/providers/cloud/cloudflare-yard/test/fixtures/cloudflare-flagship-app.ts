import { createCloudflareFlagshipHost } from "../../src/cloudflare-flagship-host.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	const flag = cloudflareBindings(context).flag("checkout");
	return Response.json(
		await flag.evaluateBoolean({
			fallback: false,
			context: { targetingKey: "user-1", attributes: [] },
		}),
	);
};
export const application = {
	name: "shop",
	resources: {
		checkout: {
			kind: "flag",
			name: "checkout",
			stableId: "flag:checkout",
			declaredAllow: ["eval"],
			dependsOn: [],
			annotations: [],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["flag"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [{ from: "web", to: "checkout" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
export default bindleCloudflareWorker(
	application,
	"web",
	createCloudflareFlagshipHost({
		maxInFlight: 2,
		timeoutMs: 5000,
		verify: () => true,
	}),
);
