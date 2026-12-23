import { offering, type TrafficRoutingProviderProfile } from "@hobo/core";

export const CLOUDFLARE_TRAFFIC_ROUTING_PROFILE: TrafficRoutingProviderProfile =
	{
		provider: "cloudflare",
		offerings: [
			offering("lb.lifecycle", {
				features: ["create-pool", "create-lb", "update", "delete"],
			}),
			offering("lb.weighted", { features: ["random-steering"] }),
			offering("lb.health", {
				stability: "preview",
				features: ["monitors-optional"],
			}),
			offering("observe.health", {
				stability: "preview",
				features: ["pool-health"],
			}),
		],
		fallbacks: ["dns.weighted", "inprocess.weighted"],
	};

export type CloudflareTrafficSteering = "standard" | "geo-and-latency";

export function cloudflareTrafficRoutingProfile(
	trafficSteering: CloudflareTrafficSteering,
): TrafficRoutingProviderProfile {
	return trafficSteering === "standard"
		? CLOUDFLARE_TRAFFIC_ROUTING_PROFILE
		: {
				...CLOUDFLARE_TRAFFIC_ROUTING_PROFILE,
				offerings: [
					...CLOUDFLARE_TRAFFIC_ROUTING_PROFILE.offerings,
					offering("lb.locality", {
						stability: "preview",
						features: ["geo-steering", "dynamic-latency-steering"],
					}),
				],
			};
}

export const CLOUDFLARE_TRAFFIC_ROUTING_OFFERING_IDS = Object.freeze(
	CLOUDFLARE_TRAFFIC_ROUTING_PROFILE.offerings.map((entry) => entry.id),
);
