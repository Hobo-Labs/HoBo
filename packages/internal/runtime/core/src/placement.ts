import {
	type ActorLeaseScope,
	type ActorPlacementMode,
	type ActorRequirements,
	type ActorResolverCapabilities,
	DAPR_ACTOR_CAPABILITIES,
	evaluateActorResolver,
	NATIVE_ACTOR_CAPABILITIES,
	parseActorPlacementMode,
	RIVET_ACTOR_CAPABILITIES,
} from "@hobo/core";
import type { JsonValue } from "./json.js";

import type { ActorHost } from "./ports.js";

export type HostedActorPlacementMode = Exclude<ActorPlacementMode, "celld">;

export interface PlacedActorHost<Mode extends HostedActorPlacementMode>
	extends ActorHost {
	readonly placementMode: Mode;
	readonly leaseScope?: ActorLeaseScope;
}

export interface PlacementResolved {
	readonly mode: HostedActorPlacementMode;
	readonly host: ActorHost;
	readonly source: "explicit" | "camp-runtime" | "default";
}

export interface ResolveActorPlacementInput {
	readonly explicit?: JsonValue;
	readonly campRuntimeRequirements?: readonly string[];
	readonly actorRequirements: ActorRequirements;
	readonly deploymentScope: ActorLeaseScope;
	readonly nativeHost: ActorHost;
	readonly daprHost?: PlacedActorHost<"dapr">;
	readonly rivetHost?: PlacedActorHost<"rivet">;
}

const DEPLOYMENT_SCOPES: readonly ActorLeaseScope[] = [
	"process",
	"machine",
	"fleet",
];

const HOST_EVIDENCE = {
	native: NATIVE_ACTOR_CAPABILITIES,
	dapr: DAPR_ACTOR_CAPABILITIES,
	rivet: RIVET_ACTOR_CAPABILITIES,
} satisfies Record<HostedActorPlacementMode, ActorResolverCapabilities>;

interface PlacementSelection {
	readonly mode: ActorPlacementMode;
	readonly source: PlacementResolved["source"];
}

const CAMP_MODES = ["celld", "rivet", "dapr"] as const;

export function resolveActorPlacement(
	input: ResolveActorPlacementInput,
): PlacementResolved {
	const { mode, source } = selectActorPlacement(input);
	if (mode === "celld")
		throw new Error(
			"actor placement mode 'celld' is unavailable: no celld ActorHost adapter exists",
		);
	const { deploymentScope } = input;
	if (!DEPLOYMENT_SCOPES.includes(deploymentScope))
		throw new TypeError(
			`actor deploymentScope must be one of ${DEPLOYMENT_SCOPES.join(", ")}`,
		);
	const { host, leaseScope } = hostFor(input, mode);
	const { accepted, rejections } = evaluateActorResolver(
		input.actorRequirements,
		HOST_EVIDENCE[mode],
		{ deploymentScope, hostLeaseScope: leaseScope },
	);
	if (!accepted)
		throw new Error(
			`actor placement mode '${mode}' rejected requirements: ${rejections.join(", ")}`,
		);
	return { mode, host, source };
}

export function placeDirectActorHost(
	input: ResolveActorPlacementInput,
): ActorHost {
	const { inbox } = input.actorRequirements;
	if (inbox !== "none")
		throw new Error(
			`actor calls append directly to actor state and cannot provide inbox '${inbox}'`,
		);
	return resolveActorPlacement(input).host;
}

interface HostSlot {
	readonly host: ActorHost;
	readonly leaseScope: ActorLeaseScope;
}

function hostFor(
	input: ResolveActorPlacementInput,
	mode: HostedActorPlacementMode,
): HostSlot {
	if (mode === "native")
		return { host: input.nativeHost, leaseScope: "process" };
	const host = mode === "dapr" ? input.daprHost : input.rivetHost;
	if (host?.placementMode !== mode)
		throw new Error(
			`actor placement mode '${mode}' requires a ${mode}-backed ActorHost`,
		);
	return { host, leaseScope: host.leaseScope ?? "process" };
}

function selectActorPlacement(
	input: ResolveActorPlacementInput,
): PlacementSelection {
	if (input.explicit !== undefined)
		return {
			mode: parseActorPlacementMode(input.explicit),
			source: "explicit",
		};
	const requirements = input.campRuntimeRequirements ?? [];
	const mode = CAMP_MODES.find((family) =>
		requirements.some(
			(requirement) =>
				requirement === family ||
				requirement === `runtime-${family}` ||
				requirement.startsWith(`${family}:`),
		),
	);
	return mode
		? { mode, source: "camp-runtime" }
		: { mode: "native", source: "default" };
}

export async function signalActor(
	messaging: {
		publish: (
			topic: string & { readonly __brand: "TopicName" },
			body: JsonValue,
			options?: { key?: string },
		) => Promise<JsonValue>;
	},
	actorType: string,
	actorKey: string,
	message: JsonValue,
): Promise<void> {
	const topic = `actors.${actorType}` as string & {
		readonly __brand: "TopicName";
	};
	await messaging.publish(topic, message, { key: actorKey });
}
