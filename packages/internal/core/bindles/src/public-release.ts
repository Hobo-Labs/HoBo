import type { JsonObject } from "@hobo/core/json";
import type { ProviderAnnotation } from "./types.js";

export const PUBLIC_RELEASE_OPTION = "release" as const;

export interface PublicRelease {
	readonly application: string;
	readonly modelSignIn: string;
}

export function publicRelease({
	application,
	modelSignIn,
}: PublicRelease): ProviderAnnotation {
	return Object.freeze({
		provider: "hobo",
		option: PUBLIC_RELEASE_OPTION,
		config: Object.freeze({ application, modelSignIn }),
	});
}

export function readPublicRelease(
	annotations: readonly ProviderAnnotation[],
): JsonObject | undefined {
	return annotations.find(({ option }) => option === PUBLIC_RELEASE_OPTION)
		?.config;
}
