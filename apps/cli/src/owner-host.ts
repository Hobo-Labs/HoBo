import type { BitwardenBinding } from "@hobo/relay/preflight";
import { createBitwardenRelayHost } from "./bitwarden-host.js";
import { composeHoboMcp as compose } from "./mcp-serve.js";

export function composeHoboMcp(
	options: Omit<
		Parameters<typeof compose>[0],
		"bitwardenRelay" | "ephemeralOwner" | "delegatedCd"
	> & { readonly bitwardenRelay: BitwardenBinding },
) {
	return compose({
		...options,
		bitwardenRelay: createBitwardenRelayHost(options.bitwardenRelay),
	});
}

export type {
	ProviderBinding,
	ProviderHost,
	ProviderIdentity,
	ProviderOffer,
	ProviderTarget,
} from "./mcp-provider-host.js";
export {
	type ProviderRegistration,
	registeredProviders,
	vercelCredentialOffer,
} from "./mcp-provider-registry.js";
export { serveHoboMcpOn } from "./mcp-serve.js";
export { takeOwnerBitwardenKey } from "./owner-bitwarden-bootstrap.js";
export { preparePhoneOwner } from "./owner-phone-host.js";
export type { RecoveryProviders } from "./owner-receipt-fallback.js";
export { startOwnerService } from "./owner-service.js";
