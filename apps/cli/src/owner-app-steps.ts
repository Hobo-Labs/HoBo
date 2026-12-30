import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import { isJsonObject, type JsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import type { OwnerAppAccess } from "./owner-app-access.js";
import type { diagnoseOwnerApp } from "./owner-app-verify.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";

type Diagnosis = Awaited<ReturnType<typeof diagnoseOwnerApp>>;
export type AppProblem = Extract<Diagnosis, { problem: string }>["problem"];
type Prompt = {
	heading: string;
	submit: string;
	links: { label: string; href: string }[];
	autocheck?: boolean;
	code?: string;
	appUrls?: {
		homepage: string;
		webhook: string;
		setup: string;
		callbacks: string[];
	};
	alternative?: "device" | "signed" | "recheck" | "options";
};
type PromptOptions = { recovery?: Prompt };
export type AppForm = (
	message: string,
	properties: JsonObject,
	recovery?: Prompt,
) => Promise<JsonObject>;
export function ownerAppForm(
	request: ClientRequest,
	signal: AbortSignal,
): AppForm {
	return async (message, properties, recovery) => {
		checkOwnerSignal(signal);
		const details: PromptOptions = {};
		if (recovery) details.recovery = recovery;
		const reply = await request("elicitation/create", {
			mode: "form",
			ownerApp: true,
			message,
			...details,
			requestedSchema: {
				type: "object",
				properties,
				required: Object.keys(properties),
				additionalProperties: false,
			},
		});
		checkOwnerSignal(signal);
		if (
			recovery?.alternative &&
			isJsonObject(reply) &&
			reply.action === "accept" &&
			isJsonObject(reply.content) &&
			Object.keys(reply.content).length === 1 &&
			Object.hasOwn(reply.content, "ownerAccessMethod") &&
			reply.content.ownerAccessMethod === recovery.alternative
		)
			return reply.content;
		if (
			!isJsonObject(reply) ||
			reply.action !== "accept" ||
			!isJsonObject(reply.content) ||
			Object.keys(reply.content).some(
				(name) => !Object.hasOwn(properties, name),
			)
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_CANCELLED");
		return reply.content;
	};
}
export type AppHint = {
	appId: string;
	clientId: string;
	ownerLogin?: string;
	ownerType?: string;
};
const segment = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/u;
export function githubActions(
	project: string,
	repository: string,
	hint?: Pick<AppHint, "ownerLogin" | "ownerType">,
) {
	const org = repository.split("/")[0];
	const slug = segment.test(project) ? project : undefined;
	const owner = hint?.ownerLogin;
	const settings =
		owner && segment.test(owner) && hint?.ownerType === "Organization"
			? `/organizations/${owner}/settings/apps`
			: "/settings/apps";
	const link = (label: string, path: string) => ({
		label,
		href: `https://github.com${path}`,
	});
	const manage = link(
		"Open GitHub App settings",
		slug && hint ? `${settings}/${slug}` : "/settings/apps",
	);
	const install = slug
		? [link("Install GitHub App", `/apps/${slug}/installations/new`)]
		: [];
	const permissions = [
		...(org && segment.test(org)
			? [
					link(
						"Review repository access",
						`/organizations/${org}/settings/installations`,
					),
				]
			: []),
		link("Manage installations", "/settings/installations"),
	];
	return {
		manage,
		install,
		permissions,
		device: link("Authorize on GitHub", "/login/device"),
	};
}
type Actions = ReturnType<typeof githubActions>;
function reviewedUrls(relayUrl: string): Prompt["appUrls"] {
	try {
		const origin = new URL(relayUrl).origin;
		const manifest = createGithubAppManifest({
			name: "HoBo CI",
			relayUrl,
			manifestCallbackUrl: `${origin}/ci/app-bootstrap/callback`,
			installationCallbackUrl: `${origin}/ci/app-registration/install-callback`,
		});
		if (!manifest.hookAttributes?.url) return;
		return {
			homepage: manifest.url,
			webhook: manifest.hookAttributes.url,
			setup: manifest.setupUrl,
			callbacks: manifest.callbackUrls,
		};
	} catch {
		return;
	}
}
type Failure =
	| "registration"
	| "visibility"
	| "homepage"
	| AppProblem
	| Exclude<OwnerAppAccess, "authorized">;
export function appRecoveryStep(
	state: Failure,
	actions: Actions,
	target: string,
	relayOrigin?: string,
) {
	const { manage, install, permissions } = actions;
	const step = (
		heading: string,
		message: string,
		links: Prompt["links"],
		submit = "Check again",
		autocheck = false,
	) => ({ message, recovery: { heading, submit, links, autocheck } });
	switch (state) {
		case "registration":
			return step(
				"Check the App registration",
				"GitHub could not show the selected App. Check its slug and visibility with the registering owner. A hidden App may still be installed.",
				[manage],
				"Recheck registration",
			);
		case "visibility":
			return step(
				"Check registration access",
				"GitHub refused the registration lookup. Check organization restrictions and single sign-on with the App owner, then recheck access.",
				[manage],
				"Recheck access",
			);
		case "homepage":
			return step(
				"Correct the App homepage",
				"Check that this is the intended App before changing its Homepage URL. The approved relay is " +
					target +
					".",
				[manage],
				"Recheck homepage",
			);
		case "install":
			return step(
				"Install the GitHub App",
				"Choose the account that owns " +
					target +
					" and include that repository. If approval is pending, return after an administrator accepts.",
				install,
				"Check installation",
				true,
			);
		case "authorize":
			return step(
				"Grant repository access",
				"Select " +
					target +
					" and accept any pending permissions. Use a GitHub account with access to the repository.",
				permissions,
				"Check access",
				true,
			);
		case "suspended":
			return step(
				"Resume the installation",
				"Ask the account that suspended the installation to restore it, then check access again.",
				permissions,
				"Check installation",
				true,
			);
		case "configuration": {
			const appUrls = relayOrigin && reviewedUrls(relayOrigin);
			const message = [
				appUrls
					? "In General, compare the URLs below and keep unrelated callbacks. Use JSON and enable SSL verification for webhooks."
					: "Check the App’s callback and webhook settings.",
			];
			if (manage.href === "https://github.com/settings/apps")
				message.push(
					"For an organization-owned App, open the organization’s Developer settings.",
				);
			message.push(
				"Under Permissions & events, check access and the Workflow job and Workflow run subscriptions. Save changes before rechecking.",
			);
			const review = step(
				"Review GitHub App settings",
				message.join(" "),
				[manage],
				"Recheck App",
			);
			return appUrls
				? { ...review, recovery: { ...review.recovery, appUrls } }
				: review;
		}
		case "identity":
			return step(
				"Check the GitHub App identity",
				"The App and the approved relay or installation do not match. Verify the selected project and App before continuing.",
				[manage],
			);
		case "key":
			return step(
				"Replace the signing key",
				"GitHub rejected the signing key. Generate a new key in Private keys and keep the previous key until the new deployment is verified.",
				[manage],
				"Verify replacement",
			);
		case "unsupported":
			return step(
				"Verify with a signing key",
				"GitHub Device Flow is off. Choose the existing App’s PEM file or generate one under Private keys. HoBo will verify the App and repository before saving. Keep previous keys until deployment is verified. To use a code instead, enable Device Flow in GitHub and save.",
				[manage],
				"Verify signing key",
			);
		case "denied":
			return step(
				"Authorization declined",
				"GitHub did not grant access. Start a new request when ready, or cancel without changing the store.",
				[],
				"Request access",
			);
		case "expired":
			return step(
				"GitHub code expired",
				"Your store is still connected. Request a new code to continue.",
				[],
				"Get new code",
			);
		case "transient":
			return step(
				"GitHub is temporarily unavailable",
				"Wait for GitHub to respond or the rate limit to reset. Your entries are preserved.",
				[],
				"Retry check",
			);
		case "unknown":
			return step(
				"Check GitHub access",
				"HoBo could not confirm the GitHub App. Retry the check or correct an entry.",
				[manage],
			);
	}
}

export const signingKey = "HOBO_CI_GITHUB_APP_PRIVATE_KEY";
export const appId = "HOBO_CI_GITHUB_APP_ID";
export const clientId = "HOBO_CI_GITHUB_APP_CLIENT_ID";
export const secrets = [
	signingKey,
	"HOBO_CI_WEBHOOK_SECRET",
	"HOBO_CI_GITHUB_APP_CLIENT_SECRET",
];
export function nextAppStep(
	values: ReadonlyMap<string, string>,
	hint: AppHint | undefined,
	authorization: "unchecked" | "authorized" | "signed",
	checkAccess: boolean,
) {
	if (
		hint &&
		((values.has(appId) && values.get(appId) !== hint.appId) ||
			(values.has(clientId) && values.get(clientId) !== hint.clientId))
	)
		return "identity";
	if (!values.has(appId)) return "discover";
	if (!values.has(signingKey) && checkAccess && authorization === "unchecked")
		return "access";
	if (!values.has(signingKey)) return "recover";
	return "verify";
}
