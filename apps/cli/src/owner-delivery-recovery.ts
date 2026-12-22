import { isJsonObject, type JsonValue } from "./json.js";

export type DeliveryTarget = "preview" | "production";
type Repair =
	| "host"
	| "placement"
	| "store"
	| "settings"
	| "vercel"
	| "checkout";

const headings = {
	host: "Connect the owner host",
	placement: "Check the deployment target",
	store: "Restore store access",
	settings: "Check relay settings",
	vercel: "Restore Vercel access",
	checkout: "Check the approved revision",
} satisfies Record<Repair, string>;

const corrections = new Map<string, [Repair, string]>([
	[
		"HOBO_CI_RELAY_PROJECTION_REQUIRED",
		[
			"host",
			"Connect this project to the persistent Bitwarden owner host. Check its workload reader and Vercel identity.",
		],
	],
	[
		"HOBO_CI_SECRET_STORE_NOT_CONNECTED",
		[
			"host",
			"Your store is connected. Connect the persistent owner host and verify its Vercel workload identity binding. Signing in again will not supply a binding.",
		],
	],
	[
		"HOBO_CI_SECRET_STORE_BINDING_INVALID",
		[
			"host",
			"Check the owner reader’s HTTPS origin, team and project against the saved binding.",
		],
	],
	[
		"HOBO_CI_RELAY_CONFIG_INCOMPLETE",
		[
			"settings",
			"Complete missing or invalid relay entries in the selected store. Keep verified entries.",
		],
	],
	[
		"HOBO_CI_RELAY_CONFIG_UNVERIFIED",
		["store", "Check the selected store’s read access and its relay binding."],
	],
	[
		"HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
		["store", "Reconnect the selected store for this project before retrying."],
	],
	[
		"HOBO_CI_RELAY_PLACEMENT_INVALID",
		["placement", "Correct the relay origin, team and project binding."],
	],
	[
		"HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET",
		["placement", "Configure the HTTPS verification origin for this target."],
	],
	[
		"HOBO_CI_DEPLOY_YARD_UNREADABLE",
		["checkout", "Check the Yard module and its dependencies."],
	],
	[
		"HOBO_CI_DEPLOY_AUTH_REQUIRED",
		[
			"vercel",
			"Check access to HOBO_CD_VERCEL_TOKEN in the connected store. If missing or expired, create a team-scoped Vercel token and save it there. Keep the current sign-in.",
		],
	],
]);

const reconcile = new Map([
	[
		"HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED",
		"Verify the pending store write with hobo can-deploy before changing any entries.",
	],
	[
		"HOBO_CI_DEPLOY_VERCEL_REFUSED",
		"Check Vercel team access and the deployment record.",
	],
	[
		"HOBO_CI_DEPLOY_ROLLED_BACK",
		"Verify that the previous production deployment is healthy.",
	],
	[
		"HOBO_CI_DEPLOY_ROLLBACK_FAILED",
		"Confirm which revision is live before attempting a manual rollback.",
	],
	[
		"HOBO_CI_DEPLOY_ROLLBACK_TARGET_UNKNOWN",
		"Identify the previously healthy production revision before rollback.",
	],
	[
		"HOBO_CI_RELAY_GRANT_UNCONFIRMED",
		"Verify the saved production grant against the live deployment.",
	],
	[
		"HOBO_CI_RELAY_STAGE_UNCONFIRMED",
		"Verify the staged preview and its workload authorization before promotion.",
	],
]);

export type DeliveryPause =
	| { kind: "repair"; code: string; repair: Repair; instruction: string }
	| { kind: "reconcile"; code: string; instruction: string };

export function deliveryPause(code: string, data?: JsonValue): DeliveryPause {
	const correction = corrections.get(code);
	const preflightOnly =
		data === undefined ||
		(isJsonObject(data) &&
			Object.keys(data).every((key) => key === "missing" || key === "invalid"));
	if (correction && preflightOnly) {
		const [repair, instruction] = correction;
		return { kind: "repair", code, repair, instruction };
	}
	const instruction = reconcile.get(code);
	return {
		kind: "reconcile",
		code: instruction || correction ? code : "HOBO_DEPLOYMENT_UNCONFIRMED",
		instruction: instruction ?? "The deployment result is unconfirmed.",
	};
}

export function recoveryPrompt(target: DeliveryTarget, pause: DeliveryPause) {
	const retry = pause.kind === "repair";
	const vercel = retry && pause.repair === "vercel";
	return {
		mode: "form",
		paused: true,
		retry,
		target,
		code: pause.code,
		message: retry
			? `${pause.instruction} No ${target} deployment was dispatched. Retry only after correcting the issue.`
			: `${pause.instruction} Check the ${target} delivery journal and Vercel before starting another deployment. HoBo will not replay this request.`,
		recovery: {
			heading: retry ? headings[pause.repair] : "Review the delivery journal",
			submit: retry ? `Retry ${target}` : "End session",
			links: vercel
				? [
						{
							label: "Manage Vercel tokens",
							href: "https://vercel.com/account/tokens",
						},
					]
				: [],
		},
		requestedSchema: { type: "object", properties: {} },
	};
}
