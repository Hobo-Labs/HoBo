export {
	captureAll,
	createOwnerJobs,
	OWNER_CAPTURE_LINE_PREFIX,
	type OwnerChannel,
	type OwnerJobOutcome,
	type OwnerJobState,
	type OwnerJobs,
	OwnerSelectionChangedError,
	type OwnerSettingsStore,
	ownerCaptureLine,
	StoreOperationUncertainError,
} from "@hobo/ci/core";

export const KEPT_STORE_SIGN_INS = [
	"INFISICAL_TOKEN",
	"OP_SERVICE_ACCOUNT_TOKEN",
	"OP_CONNECT_TOKEN",
	"BWS_ACCESS_TOKEN",
	"BW_CLIENTID",
	"BW_CLIENTSECRET",
	"BITWARDEN_ORG_KEY",
] as const;
