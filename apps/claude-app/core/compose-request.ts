import { type Composition, composeDashboard } from "@hobo/ui-widgets";
import { DEFAULT_DASHBOARD } from "../config/default-dashboard.js";
import { checkSampleFailure } from "../src/_generated/cue/claude_app/parse.js";

type WidgetLibrary = Parameters<typeof composeDashboard>[0];

export type SampleOptions = Readonly<{
	signal?: AbortSignal;
	onText?: (update: Readonly<{ text: string; delta: string }>) => void;
	modelTier?: "quick" | "default" | "complex";
}>;

export type ComposeOptions = SampleOptions &
	Readonly<{ onRepair?: () => void }>;

export type Sampler = (
	input: string,
	options?: SampleOptions,
) => Promise<Readonly<{ text: string; truncated: boolean }>>;

export type ComposeOutcome =
	| Readonly<{ kind: "composed"; program: string; composition: Composition }>
	| Readonly<{ kind: "unavailable" }>
	| Readonly<{ kind: "cancelled"; text: string }>
	| Readonly<{ kind: "failed"; code: string; text: string }>;

export const MAX_REQUEST_RUNES = 500;

const HIDDEN = new Set([
	"not_granted",
	"sampling_disabled",
	"not_declared",
	"capability_disabled",
	"capability_removed",
]);

const FENCE = /```[a-z-]*\n([\s\S]*?)```/;

export function composePrompt(
	library: WidgetLibrary,
	request: string,
	sources: readonly string[],
	commands: readonly string[] = [],
): string {
	return [
		library.prompt({
			preamble:
				"You lay out a HoBo operator dashboard. Answer with an OpenUI Lang program only, with no prose.",
			additionalRules: [
				`A Widget source must be one of these HoBo observation tools: ${sources.join(", ")}.`,
				"Use at most 24 widgets. Each widget id is unique, lowercase, and at most 64 characters.",
				commands.length > 0
					? `Widgets only read. Add a ToolAction only when the operator asks to act, and put it in the Dashboard actions list. It opens one HoBo command for the operator to check and run, so give it no input. Its tool must be one of these commands: ${commands.join(", ")}. Never add forms or other buttons.`
					: "Widgets only read. Add no ToolAction, forms or other buttons.",
			],
			examples: [DEFAULT_DASHBOARD],
			toolCalls: false,
			bindings: false,
		}),
		"The operator asks for:",
		request.slice(0, MAX_REQUEST_RUNES),
	].join("\n\n");
}

export function extractProgram(text: string): string {
	return (FENCE.exec(text)?.[1] ?? text).trim();
}

function repairPrompt(
	prompt: string,
	program: string,
	problems: readonly string[],
): string {
	return [
		prompt,
		"Your last answer was:",
		program,
		"HoBo refused it for these problems:",
		...problems.map((problem) => `- ${problem}`),
		"Answer again with a corrected OpenUI Lang program only, using only the tools listed above.",
	].join("\n\n");
}

export type ComposeTools = Readonly<{
	sources: readonly string[];
	commands?: readonly string[];
}>;

export async function requestDashboard(
	sample: Sampler,
	library: WidgetLibrary,
	request: string,
	tools: ComposeTools,
	options: ComposeOptions = {},
): Promise<ComposeOutcome> {
	const { onRepair, ...sampleOptions } = options;
	const prompt = composePrompt(library, request, tools.sources, tools.commands);
	try {
		const first = compose(
			library,
			tools,
			(await sample(prompt, sampleOptions)).text,
		);
		if (first.composition.ok) return first;
		onRepair?.();
		return compose(
			library,
			tools,
			(
				await sample(
					repairPrompt(prompt, first.program, first.composition.problems),
					sampleOptions,
				)
			).text,
		);
	} catch (error) {
		const failure = checkSampleFailure(error);
		const code = failure.ok ? failure.value.code : "upstream_error";
		const text = failure.ok ? (failure.value.text ?? "") : "";
		if (HIDDEN.has(code)) return { kind: "unavailable" };
		if (code === "cancelled") return { kind: "cancelled", text };
		return { kind: "failed", code, text };
	}
}

function compose(
	library: WidgetLibrary,
	tools: ComposeTools,
	text: string,
): Extract<ComposeOutcome, { kind: "composed" }> {
	const program = extractProgram(text);
	return {
		kind: "composed",
		program,
		composition: composeDashboard(
			library,
			program,
			tools.sources,
			tools.commands ?? [],
		),
	};
}
