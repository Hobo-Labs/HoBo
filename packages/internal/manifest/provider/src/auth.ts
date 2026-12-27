import {
	authMdDocumentUrl,
	protectedResourceMetadataUrl,
} from "@hobo/identity-auth-md";
import type {
	AuthFlow,
	AuthMdFlow,
} from "./_generated/provider_manifest_pb.js";
import type { ParsedProviderManifest } from "./parse.js";

export const AUTH_FLOW_PREFERENCE = [
	"oidc-federation",
	"oauth2-xaa",
	"oauth2-obo",
	"auth-md",
	"oauth2-authorization-code",
	"device-code",
	"oauth2-client-credentials",
	"api-key",
] as const;

const OAUTH2_GRANT_TYPES = new Map([
	["authorization-code", "oauth2-authorization-code"],
	["client-credentials", "oauth2-client-credentials"],
	["device-code", "device-code"],
	["token-exchange", "oauth2-obo"],
	["jwt-bearer", "oauth2-xaa"],
]);

const STATIC_SECRET_TYPES = new Set(["api-key", "oauth2-client-credentials"]);

export type AuthMdTargets = {
	readonly resource: string;
	readonly protectedResourceMetadataUrl: string;
	readonly authMdUrl: string;
};

export function authMdTargets(flow: AuthMdFlow): AuthMdTargets {
	return {
		resource: flow.resource,
		protectedResourceMetadataUrl: protectedResourceMetadataUrl(flow.resource),
		authMdUrl:
			flow.documentUrl === ""
				? authMdDocumentUrl(flow.resource)
				: flow.documentUrl,
	};
}

export function authFlowType(flow: AuthFlow): string {
	const variant = flow.flow;
	switch (variant.case) {
		case "oauth2":
			return OAUTH2_GRANT_TYPES.get(variant.value.grant) ?? "oauth2";
		case "authMd":
			return "auth-md";
		case "oidcFederation":
			return "oidc-federation";
		case "apiKey":
			return "api-key";
		case "extension":
			return variant.value.type;
		default:
			return "unknown";
	}
}

export type ResolvedAuthFlow = {
	readonly id: string;
	readonly type: string;
	readonly scopes: readonly string[];
	readonly staticSecret: boolean;
	readonly supported: boolean;
	readonly flow: AuthFlow;
};

const PREFERENCE: readonly string[] = AUTH_FLOW_PREFERENCE;

function preference(type: string): number {
	const index = PREFERENCE.indexOf(type);
	return index === -1 ? PREFERENCE.length : index;
}

export function resolveAuthFlows(
	manifest: ParsedProviderManifest,
): readonly ResolvedAuthFlow[] {
	const flows = manifest.auth?.flows ?? [];
	return flows
		.map((flow, index) => {
			const type = authFlowType(flow);
			return {
				index,
				resolved: {
					id: flow.id,
					type,
					scopes: flow.scopes.map((scope) => scope.name),
					staticSecret: STATIC_SECRET_TYPES.has(type),
					supported: flow.flow.case !== "extension",
					flow,
				},
			};
		})
		.sort(
			(left, right) =>
				preference(left.resolved.type) - preference(right.resolved.type) ||
				left.index - right.index,
		)
		.map((entry) => entry.resolved);
}
