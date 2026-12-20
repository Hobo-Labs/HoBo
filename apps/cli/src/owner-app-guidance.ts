import type { checkOwnerAppAccess } from "./owner-app-access.js";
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
	const recheck = async (state: "install" | "authorize" | "suspended") => {
		const step = appRecoveryStep(state, actions, repository);
		await form(step.message, {}, step.recovery);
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
		const step = appRecoveryStep(result, actions, repository);
		if (result === "unsupported") {
			const response = await form(
				step.message,
				{
					method: {
						type: "string",
						title: "Verification method",
						default: "retry",
						oneOf: [
							{ const: "retry", title: "Retry device authorization" },
							{ const: "signed", title: "Check with the App signing key" },
						],
					},
				},
				step.recovery,
			);
			if (response.method === "signed") return "signed";
		} else await form(step.message, {}, step.recovery);
	}
}
