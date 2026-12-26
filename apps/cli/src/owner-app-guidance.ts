import type {
	checkOwnerAppAccess,
	InstallationRecheck,
} from "./owner-app-access.js";
import {
	type AppForm,
	type AppHint,
	appRecoveryStep,
	githubActions,
} from "./owner-app-steps.js";
import { checkOwnerSignal } from "./owner-device-failure.js";
export async function confirmOwnerAccess(
	hint: AppHint,
	project: string,
	repository: string,
	signal: AbortSignal,
	form: AppForm,
	access: typeof checkOwnerAppAccess,
) {
	const actions = githubActions(project, repository, hint);
	const recheck = async (state: InstallationRecheck) => {
		const step = appRecoveryStep(state, actions, repository);
		await form(
			state === "transient"
				? "GitHub couldn’t confirm repository access. Wait for the service or rate limit to reset, then retry with your current authorization."
				: step.message,
			{},
			step.recovery,
		);
	};
	for (;;) {
		checkOwnerSignal(signal);
		const result = await access(
			hint.clientId,
			repository,
			signal,
			async (code) => {
				await form(
					"Use this one-time code to authorize " +
						project +
						" for " +
						repository +
						". Return here after GitHub confirms access. HoBo will discard the temporary grant.",
					{},
					{
						heading: "Authorize the GitHub App",
						submit: "I’ve authorized HoBo",
						links: [actions.device],
						code,
					},
				);
			},
			{ recheck },
		);
		checkOwnerSignal(signal);
		if (result === "authorized") return result;
		if (result === "unsupported") return "disabled" as const;
		const step = appRecoveryStep(result, actions, repository);
		if (result === "denied") {
			await form(step.message, {}, step.recovery);
			continue;
		}
		if (result === "configuration") {
			const answer = await form(
				"GitHub rejected the App configuration. Check the client ID and Device Flow setting for this App. After saving, recheck the App or verify with its signing key.",
				{},
				{
					...step.recovery,
					autocheck: false,
					alternative: "signed",
					submit: "Recheck App settings",
				},
			);
			return answer.ownerAccessMethod === "signed"
				? ("signed" as const)
				: ("rediscover" as const);
		}
		const exhausted =
			result === "install" || result === "authorize" || result === "suspended";
		const choice = await form(
			exhausted
				? `${step.message} The previous access check ended. Request a new code or verify with a signing key.`
				: result === "expired"
					? "Your store is still connected. Request a new code or verify with a signing key."
					: step.message,
			{},
			{
				...step.recovery,
				autocheck: false,
				alternative: "signed",
				submit: "Request new code",
			},
		);
		if (choice.ownerAccessMethod === "signed") return "signed" as const;
	}
}
