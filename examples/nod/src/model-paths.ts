type Link = { readonly text: string; readonly href: string };
export type Fact = {
	readonly state: "known" | "unknown" | "unsupported";
	readonly text: string;
	readonly link?: Link;
};
export type ModelPath = {
	readonly id: string;
	readonly name: string;
	readonly needs: Fact;
	readonly charges: Fact;
	readonly recipient: Fact;
	readonly location: Fact;
	readonly remoteSignIn: Fact;
	readonly quota: Fact;
	readonly policy: Fact;
	readonly nextStep: Fact;
	readonly billedSeparately: boolean;
	readonly staysOnServer: boolean;
};

const known = (text: string, link?: Link): Fact => ({
	state: "known",
	text,
	...(link && { link }),
});
const unknown = (text: string, link?: Link): Fact => ({
	state: "unknown",
	text,
	...(link && { link }),
});

export const MODEL_PATHS_CHECKED = "December 23, 2026";

export const factLabels = {
	needs: "What you need",
	charges: "Extra charges",
	recipient: "Who receives your chats",
	location: "Where chats are processed",
	remoteSignIn: "Sign-in on a rented server",
	quota: "Usage limit",
	policy: "Data policy",
	nextStep: "Next step in Nod",
} as const satisfies Partial<Record<keyof ModelPath, string>>;
export type FactName = keyof typeof factLabels;

export const modelPaths = [
	{
		id: "plan",
		name: "ChatGPT Plus or Pro",
		needs: known(
			"Your own Plus or Pro plan. If an organization manages it, an admin must allow third-party apps.",
			{
				text: "Countries OpenAI supports",
				href: "https://help.openai.com/en/articles/7947663-chatgpt-supported-countries",
			},
		),
		charges: known(
			"OpenAI bills your plan. Nod uses what the plan already includes.",
		),
		recipient: known("OpenAI."),
		location: unknown(
			"OpenAI names servers in the United States and other countries.",
		),
		remoteSignIn: unknown(
			"Nod documents a Callback URL field for this. HoBo hasn’t tested it.",
		),
		quota: unknown("See Settings → Usage in ChatGPT."),
		policy: unknown(
			"OpenAI’s policy depends on where you live. It covers ChatGPT but not its API, and HoBo hasn’t confirmed which applies here.",
			{
				text: "OpenAI privacy policy, with US and EU versions",
				href: "https://openai.com/policies/row-privacy-policy/",
			},
		),
		nextStep: known(
			"Open Settings → Models, choose OpenAI, then Sign in with ChatGPT.",
		),
		billedSeparately: true,
		staysOnServer: false,
	},
	{
		id: "api",
		name: "Your own API account",
		needs: known("A key from a model provider that Nod supports.", {
			text: "Providers in Nod",
			href: "https://nod.n8n.io/docs/connect/models/",
		}),
		charges: known("The provider bills you for each request."),
		recipient: known("The provider you choose."),
		location: unknown("It depends on the provider."),
		remoteSignIn: known("None. You paste the key in Nod."),
		quota: unknown("Check your account’s quota and spending limit."),
		policy: unknown("Read your provider’s terms before you send chats."),
		nextStep: known(
			"Open Settings → Models, choose the provider, then Use an API key.",
		),
		billedSeparately: true,
		staysOnServer: false,
	},
	{
		id: "local",
		name: "The bundled model",
		needs: known(
			"A machine that meets the local edition’s requirements. No model account.",
			{
				text: "Local edition guide",
				href: "https://github.com/Hobo-Labs/HoBo/blob/main/examples/nod/README.md#start-the-assistant",
			},
		),
		charges: known("No model bill. Replies can take several minutes."),
		recipient: known("Only whoever runs the machine."),
		location: known("On that machine."),
		remoteSignIn: known("None."),
		quota: known("None. Speed depends on the machine."),
		policy: known("No model provider is involved."),
		nextStep: known("Follow the local edition guide, then start a chat."),
		billedSeparately: false,
		staysOnServer: true,
	},
] as const satisfies readonly ModelPath[];

export type ModelPathId = (typeof modelPaths)[number]["id"];

export const factText = ({ state, text }: Fact) =>
	state === "known"
		? text
		: `${state === "unknown" ? "Unknown" : "Not supported"}. ${text}`;
