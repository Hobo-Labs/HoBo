import { type AuthContext, scopeAuthorizesCapability } from "../core/auth.js";
import { type CapabilityScope, MCP_TOOL_PORT } from "../core/tool-surface.js";
import {
	checkDeliveryReceipt,
	checkDeliveryRequest,
} from "./_generated/cue/mcp_cd/parse.js";
import type {
	DeliveryReceipt,
	DeliveryRequest,
	DeliveryVerb,
} from "./_generated/cue/mcp_cd/types.js";
import {
	type CdAgentContext,
	cdCaller,
	checked,
	refusal,
} from "./cd-capabilities.js";
import type { ToolCallInput, ToolCallResult } from "./server.js";

export type { DeliveryReceipt, DeliveryRequest, DeliveryVerb };

export type CdDeliveryContext = Pick<
	CdAgentContext,
	"tenant" | "subject" | "principal" | "now" | "signal"
> &
	Readonly<{
		request: DeliveryRequest;
		admitsApp(app: string): boolean;
		admitsEveryApp: boolean;
	}>;

export type CdDeliveryOutcome =
	| Readonly<{ ok: true; receipt: DeliveryReceipt }>
	| Readonly<{ ok: false; code: string; message: string }>;

export type CdDeliveryActor = (
	context: CdDeliveryContext,
) => Promise<CdDeliveryOutcome | undefined>;

type Command = Readonly<{
	verb: DeliveryVerb;
	words: readonly string[];
	operand?: string;
	options: Readonly<Record<string, string>>;
}>;

const REASON = { "--reason": "reason" };
const KEY = { "--idempotency-key": "idempotencyKey" };
const COMMANDS: readonly Command[] = [
	{
		verb: "promote-origin",
		words: ["promote", "origin"],
		operand: "origin",
		options: { "--pipeline": "pipeline", "--node": "node", ...KEY },
	},
	{ verb: "reject", words: ["reject"], operand: "id", options: REASON },
	{ verb: "abort", words: ["abort"], operand: "id", options: REASON },
	{
		verb: "retry-verification",
		words: ["verify", "rerun"],
		operand: "id",
		options: { ...REASON, ...KEY },
	},
	{
		verb: "rollback",
		words: ["rollback"],
		options: { "--camp": "campId", "--to": "toSetId", ...REASON, ...KEY },
	},
];

export const CD_DELIVERY_VERBS: readonly DeliveryVerb[] = Object.freeze(
	COMMANDS.map(({ verb }) => verb),
);

export function cdDeliveryCapability(
	app: string,
	verb: DeliveryVerb,
): CapabilityScope {
	return { port: MCP_TOOL_PORT, resource: `cd:app:${app}`, verb };
}

export function cdEveryDeliveryCapability(verb: DeliveryVerb): CapabilityScope {
	return { port: MCP_TOOL_PORT, resource: "cd:apps", verb };
}

function commandOf(input: ToolCallInput): Command | undefined {
	const args = input?.args;
	if (!Array.isArray(args)) return;
	return COMMANDS.find(({ words }) =>
		words.every((word, index) => args[index] === word),
	);
}

export function requestsDelivery(input: ToolCallInput): boolean {
	return commandOf(input) !== undefined;
}

function requestOf(input: ToolCallInput): DeliveryRequest | undefined {
	const command = commandOf(input);
	if (!command || Object.keys(input).some((key) => key !== "args")) return;
	const rest = [...(input.args ?? []).slice(command.words.length)];
	const fields = new Map<string, string>([["verb", command.verb]]);
	if (command.operand) {
		const operand = rest.shift();
		if (operand === undefined || operand.startsWith("-")) return;
		fields.set(command.operand, operand);
	}
	if (rest.at(-1) === "--json") rest.pop();
	if (rest.length % 2 !== 0) return;
	for (let at = 0; at < rest.length; at += 2) {
		const [flag, value] = rest.slice(at, at + 2);
		const field =
			flag !== undefined && Object.hasOwn(command.options, flag)
				? command.options[flag]
				: undefined;
		if (field === undefined || value === undefined || fields.has(field)) return;
		fields.set(field, value);
	}
	const request = checkDeliveryRequest(Object.fromEntries(fields));
	return request.ok ? request.value : undefined;
}

function grantsVerb(auth: AuthContext, verb: DeliveryVerb): boolean {
	return auth.scope.some(
		({ port, resource, verbs }) =>
			port === MCP_TOOL_PORT &&
			verbs.includes(verb) &&
			(resource === "cd:apps" || /^cd:app:[^:]+$/u.test(resource)),
	);
}

export async function callDelivery(
	act: CdDeliveryActor | undefined,
	input: ToolCallInput,
	auth: AuthContext,
	now: () => number,
	signal: AbortSignal,
): Promise<ToolCallResult> {
	try {
		const request = requestOf(input);
		const caller = cdCaller(auth);
		if (!act || !request || !caller || !grantsVerb(auth, request.verb))
			return refusal(
				"MCP_SCOPE_DENIED",
				"Request a delivery action this caller is granted, with a reason. Only a person approves one, with hobo cd approve.",
			);
		const { verb } = request;
		const outcome = await checked(signal, () =>
			act(
				Object.freeze({
					...caller,
					request,
					now,
					signal,
					admitsApp: (app: string) =>
						[
							cdDeliveryCapability(app, verb),
							cdEveryDeliveryCapability(verb),
						].some((capability) =>
							scopeAuthorizesCapability(auth.scope, capability),
						),
					admitsEveryApp: scopeAuthorizesCapability(
						auth.scope,
						cdEveryDeliveryCapability(verb),
					),
				}),
			),
		);
		if (!outcome)
			return refusal(
				"NOT_FOUND",
				"No delivery this caller may act on has that id. Read the promotion graph and use an id it lists.",
			);
		if (outcome.ok === false) return refusal(outcome.code, outcome.message);
		const receipt = checkDeliveryReceipt(outcome.receipt);
		if (!receipt.ok || receipt.value.verb !== verb)
			return refusal("UNAVAILABLE", "The CD host returned no valid receipt.");
		const proposed = receipt.value.status === "proposed";
		return {
			ok: true,
			tool: "cd",
			status: proposed ? "review-requested" : "applied",
			code: proposed ? "PROPOSED" : "APPLIED",
			output: {
				...receipt.value,
				...(proposed && {
					nextStep: `A person decides this with hobo cd approve ${receipt.value.id} or hobo cd reject ${receipt.value.id} --reason <text>.`,
				}),
			},
		};
	} catch {
		return signal.aborted
			? refusal(
					"MCP_CANCELLED",
					"The request was cancelled. Read the promotion graph to see whether it was recorded.",
				)
			: refusal(
					"UNAVAILABLE",
					"The CD host did not answer. Send the same request again; it is recorded once.",
				);
	}
}
