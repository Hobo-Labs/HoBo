import type { ModelChoice } from "@hobo/example-nod/src/first-use.ts";
import {
	type FactName,
	factLabels,
	factText,
	type ModelPath,
	modelPaths,
} from "@hobo/example-nod/src/model-paths.ts";
import type { HostingModel } from "./hosting-costs.js";
import { ANYWHERE, type Region } from "./hosting-needs.js";

const NO_MODEL = "none" satisfies ModelChoice;

export type ModelAnswer = {
	readonly choice: ModelChoice | undefined;
	readonly accepted: string | undefined;
};
export type PageNod = {
	readonly pageModel: HostingModel | undefined;
	readonly runsHere: boolean;
};
export const noAnswer: ModelAnswer = { choice: undefined, accepted: undefined };

export const modelChoice = (
	value: string | null | undefined,
): ModelChoice | undefined =>
	value === NO_MODEL ? NO_MODEL : modelPaths.find(({ id }) => id === value)?.id;

const summary: readonly FactName[] = [
	"needs",
	"charges",
	"recipient",
	"nextStep",
];
const checks: readonly FactName[] = [
	"remoteSignIn",
	"quota",
	"location",
	"policy",
];

export type ModelLine = {
	readonly label: string;
	readonly value: string;
	readonly link?: { readonly text: string; readonly href: string } | undefined;
};
export type ModelStep = {
	readonly status: string;
	readonly lines: readonly ModelLine[];
	readonly unconfirmed: readonly ModelLine[];
	readonly charge:
		| { readonly text: string; readonly terms: string }
		| undefined;
	readonly offer: boolean;
};

const line =
	(path: ModelPath) =>
	(name: FactName): ModelLine => ({
		label: factLabels[name],
		value: factText(path[name]),
		link: path[name].link,
	});

export function modelStep(
	path: ModelPath | undefined,
	{ choice, accepted }: ModelAnswer,
	{ pageModel, runsHere }: PageNod,
): ModelStep {
	const empty = { lines: [], unconfirmed: [], charge: undefined, offer: false };
	if (choice === NO_MODEL)
		return {
			...empty,
			status: `Don’t pay for a server yet. Nothing is set up or held for you. ${
				runsHere
					? "Close this to go back to Nod, which runs free in this browser."
					: "This browser can’t run Nod. Try Nod free in another browser."
			}`,
		};
	if (!path)
		return { ...empty, status: "Choose a model to see hosting plans." };
	const blocked = checks.some((name) => path[name].state === "unsupported");
	const charge =
		path.billedSeparately && !blocked
			? {
					text: `I accept this extra charge, on top of hosting. ${path.charges.text}`,
					terms: JSON.stringify([
						path.id,
						path.charges,
						path.recipient,
						pageModel,
					]),
				}
			: undefined;
	const offer =
		!blocked && !path.staysOnServer && (!charge || charge.terms === accepted);
	return {
		status: blocked
			? "This won’t work on a rented server. Choose another model above. Nothing is set up or held for you."
			: path.staysOnServer
				? "HoBo’s hosting plans can’t run this model. Install Nod on your own computer instead. Nothing is set up or held for you."
				: offer
					? "These are estimates for hosting it yourself. HoBo doesn’t run Nod servers, and you can’t buy one here."
					: "Accept the extra charge to see hosting plans.",
		lines: summary.map(line(path)),
		unconfirmed: checks
			.filter((name) => path[name].state !== "known")
			.map(line(path)),
		charge,
		offer,
	};
}

export const pathFor = (choice: ModelChoice | undefined) =>
	modelPaths.find(({ id }) => id === choice);

export function regionConflict(path: ModelPath | undefined, region: Region) {
	if (!path || region === ANYWHERE || path.staysOnServer) return "";
	return `Your chats may leave the ${region}, even if the server stays there. Where ${path.name} processes them: ${factText(path.location)}`;
}

const declared = {
	plan: { kind: "user-managed-subscription" },
	api: { kind: "metered" },
	local: { kind: "local" },
	none: undefined,
} satisfies Record<ModelChoice, HostingModel | undefined>;
export const declaredModel = (
	choice: ModelChoice | undefined,
): HostingModel | undefined => choice && declared[choice];
