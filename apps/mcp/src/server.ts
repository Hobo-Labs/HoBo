import {
	type CommandModule,
	createHoboCli,
	type HoboCli,
} from "@hobo/commands";
import { CREDENTIAL_AUDIT_RETENTION } from "@hobo/identity-core";
import type { JsonValue } from "@hobo-labs/core/json";
import { isJsonObject, isJsonString } from "@hobo-labs/core/json-value";
import type { ParsedMcpToolDeclaration } from "./_generated/cue/hobo/parse.js";
import {
	type AuthContext,
	type AuthDecisionEvent,
	authorizeBinding,
	authorizedToolNames,
	denyToolDecision,
	type InertOutputObservation,
	MCP_EVENTS_SCHEMA_VERSION,
	MCP_TOOL_CALL_DECIDED,
	observeToolOutput,
	type ToolDecision,
} from "./auth.js";
import { type CdAgentHost, callCdTool } from "./cd-capabilities.js";
import {
	createRateLimiter,
	createThrottleEvent,
	MCP_RATE_LIMITED_CODE,
	type RateLimitEvent,
	type RateLimiter,
	type RateLimitPolicy,
} from "./rate-limit.js";
import {
	assertToolSurfaceParity,
	findTool,
	listedTools,
	MCP_TOOL_SURFACE,
	type ParityReport,
	type ToolDescriptor,
} from "./tool-surface.js";

export interface ToolCallInput {
	readonly cwd?: string;
	readonly camp?: string;
	readonly args?: readonly string[];
}

// domain-view: the inert tool-call result; its wire form is McpToolCallResult
export interface ToolCallResult {
	readonly ok: boolean;
	readonly tool: string;
	readonly status: string;
	readonly code: string;
	readonly output: unknown;
	readonly decision?: ToolDecision;
	readonly error?: { readonly code: string; readonly message: string };
}

export interface HoboMcpServer {
	readonly listTools: () => readonly ToolDescriptor[];
	readonly parity: () => ParityReport;
	readonly authorizedTools: (auth: AuthContext) => readonly string[];
	readonly authorizeTool: (
		name: string,
		auth: AuthContext,
	) => ToolCallResult | undefined;
	readonly callTool: (
		name: string,
		input: ToolCallInput,
		auth: AuthContext,
		options?: { correlationId?: string; signal?: AbortSignal },
	) => Promise<ToolCallResult>;
	readonly observeToolOutput: (input: {
		auth: AuthContext;
		tool: string;
		output: JsonValue;
	}) => InertOutputObservation;
	readonly getAuditEvents: () => readonly AuthDecisionEvent[];
	readonly getRateLimitEvents: () => readonly RateLimitEvent[];
}

export interface CreateHoboMcpServerOptions {
	readonly cli: HoboCli;
	readonly cd?: CdAgentHost;
	readonly isStagedCdSelection?: (args: readonly string[]) => boolean;
	readonly resolveOperations?: (
		auth: AuthContext,
	) => Promise<CommandModule | undefined>;
	readonly surface?: readonly ToolDescriptor[];
	readonly auditSink?: (event: AuthDecisionEvent) => void;
	readonly now?: () => string;
	readonly rateLimit?: RateLimitPolicy;
	readonly clock?: () => number;
	readonly rateLimitAuditSink?: (event: RateLimitEvent) => void;
}

export function createHoboMcpServer(
	options: CreateHoboMcpServerOptions,
): HoboMcpServer {
	const surface = (options.surface ?? MCP_TOOL_SURFACE).map((tool) =>
		Object.freeze({
			...tool,
			capability: Object.freeze({ ...tool.capability }),
		}),
	);
	const now = options.now ?? (() => new Date().toISOString());
	const clock = options.clock ?? (() => Date.now());
	const limiter: RateLimiter | undefined = options.rateLimit
		? createRateLimiter(options.rateLimit)
		: undefined;
	const auditEvents: AuthDecisionEvent[] = [];
	const rateLimitEvents: RateLimitEvent[] = [];
	let seq = 0;
	const nextSeq = (): number => (seq += 1);

	function record(event: AuthDecisionEvent): void {
		auditEvents.push(event);
		options.auditSink?.(event);
	}

	function recordThrottle(event: RateLimitEvent): void {
		rateLimitEvents.push(event);
		options.rateLimitAuditSink?.(event);
	}

	function authorize(name: string, auth: AuthContext, correlationId: string) {
		const tool = findTool(name, surface);
		const seq = nextSeq();
		const time = now();
		const outcome = tool
			? authorizeBinding({ auth, tool, correlationId, seq, now: time })
			: {
					decision: deniedUnknown(name, auth, correlationId, seq, time),
					binding: undefined,
				};
		if (outcome.decision.effect === "deny") record(outcome.decision.event);
		return { ...outcome, known: tool !== undefined };
	}
	function checkAccess(
		name: string,
		auth: AuthContext,
		correlationId = `mcp:${name}:${auth.subject}`,
	):
		| ToolCallResult
		| { tool: ParsedMcpToolDeclaration; decision: ToolDecision } {
		if (limiter) {
			const rl = limiter.check({
				tenant: auth.tenant,
				principal: auth.principal,
				now: clock(),
			});
			if (!rl.allowed) {
				const event = createThrottleEvent({
					tool: name,
					auth,
					decision: rl,
					correlationId,
					seq: nextSeq(),
					now: now(),
				});
				recordThrottle(event);
				return {
					ok: false,
					tool: name,
					status: "throttled",
					code: MCP_RATE_LIMITED_CODE,
					output: null,
					error: {
						code: MCP_RATE_LIMITED_CODE,
						message: `rate limit exceeded (${rl.reason}); retry after ${rl.retryAfterMs}ms`,
					},
				};
			}
		}

		const {
			binding: tool,
			known,
			decision,
		} = authorize(name, auth, correlationId);
		if (!known) {
			return {
				ok: false,
				tool: name,
				status: "denied",
				code: "MCP_UNKNOWN_TOOL",
				output: null,
				decision,
				error: {
					code: "MCP_UNKNOWN_TOOL",
					message: `unknown tool "${name}"`,
				},
			};
		}

		if (!tool || decision.effect === "deny") {
			return {
				ok: false,
				tool: name,
				status: "denied",
				code: "MCP_SCOPE_DENIED",
				output: null,
				decision,
				error: { code: "MCP_SCOPE_DENIED", message: decision.reason },
			};
		}

		return { tool, decision };
	}
	return {
		authorizeTool(name, auth) {
			const outcome = checkAccess(name, auth);
			if ("ok" in outcome) return outcome;
			record(outcome.decision.event);
			return undefined;
		},
		listTools() {
			return listedTools(surface);
		},
		parity() {
			return assertToolSurfaceParity(surface);
		},
		authorizedTools(auth) {
			return authorizedToolNames(auth, surface);
		},
		async callTool(name, input, auth, callOptions) {
			const correlationId =
				callOptions?.correlationId ?? `mcp:${name}:${auth.subject}`;

			const outcome = checkAccess(name, auth, correlationId);
			if ("ok" in outcome) return outcome;
			const { tool, decision } = outcome;
			const ownerSetup =
				tool.verb === "cd" &&
				!options.cd &&
				auth.principal.kind === "user" &&
				!auth.principal.delegatedBy &&
				input?.camp === undefined &&
				Array.isArray(input?.args) &&
				input.args[0] === "up" &&
				input.args[1] === "--hand-off" &&
				(input.args.length === 2 ||
					(input.args.length === 12 &&
						input.args.every(isJsonString) &&
						options.isStagedCdSelection?.(input.args.slice(2)) === true));
			if (!ownerSetup && (tool.verb === "cd" || tool.verb === "deploy")) {
				const result = await callCdTool(
					tool.verb === "cd" ? options.cd : undefined,
					input,
					auth,
					clock,
					callOptions?.signal ?? new AbortController().signal,
				);
				const scoped = result.ok
					? decision
					: denyToolDecision(decision, result.code);
				record(scoped.event);
				return { ...result, tool: tool.name, decision: scoped };
			}
			record(decision.event);
			const argv = buildArgv(tool.verb, input);
			const runOptions = input.cwd !== undefined ? { cwd: input.cwd } : {};
			let cli = options.cli;
			if (
				tool.verb === "access" &&
				(options.resolveOperations || input.args?.includes("operate"))
			) {
				const reject = (status: string, reason: string) => {
					const code = `HOBO_OPERATION_${status.toUpperCase()}`;
					return {
						ok: false,
						tool: tool.name,
						status,
						code,
						output: { ok: false, status, code, data: { status, reason } },
						decision,
					};
				};
				if (
					input.camp !== undefined ||
					input.cwd !== undefined ||
					input.args?.[0] !== "operate" ||
					input.args.length !== 2 ||
					!operationEnvelope(input.args[1])
				)
					return reject("refused", "invalid");
				if (!options.resolveOperations) return reject("refused", "unsupported");
				try {
					const access = await options.resolveOperations(auth);
					if (!access) return reject("denied", "resource_access");
					cli = createHoboCli({ commands: { access } });
				} catch {
					return reject("unavailable", "refresh_before_retry");
				}
			}
			const run = await cli.run(argv, runOptions);
			const envelope = parseEnvelope(run.stdout);

			return {
				ok: run.exitCode === 0 && envelope.ok !== false,
				tool: tool.name,
				status: isJsonString(envelope.status) ? envelope.status : "unknown",
				code: isJsonString(envelope.code) ? envelope.code : "HOBO_OK",
				output: envelope,
				decision,
			};
		},
		observeToolOutput(input) {
			return observeToolOutput({ ...input, surface });
		},
		getAuditEvents() {
			return [...auditEvents];
		},
		getRateLimitEvents() {
			return [...rateLimitEvents];
		},
	};
}

function operationEnvelope(value: string | undefined) {
	if (!value || Buffer.byteLength(value) > 32768) return false;
	try {
		return isJsonObject(JSON.parse(value));
	} catch {
		return false;
	}
}

function buildArgv(verb: string, input: ToolCallInput): string[] {
	const argv = [verb, "--json"];
	if (input.camp !== undefined) {
		argv.push("--camp", input.camp);
	}
	if (input.args) {
		argv.push(...input.args);
	}
	return argv;
}

export interface CliEnvelope {
	ok?: boolean;
	status?: string;
	code?: string;
	message?: string;
	remediation?: string[];
	raw?: string;
	data?: JsonValue;
}

function parseEnvelope(stdout: string): CliEnvelope {
	try {
		const parsed = JSON.parse(stdout);
		if (isJsonObject(parsed)) {
			const envelope: CliEnvelope = {};
			if (parsed.ok === true || parsed.ok === false) envelope.ok = parsed.ok;
			if (isJsonString(parsed.status)) envelope.status = parsed.status;
			if (isJsonString(parsed.code)) envelope.code = parsed.code;
			if (isJsonString(parsed.message)) envelope.message = parsed.message;
			if (Array.isArray(parsed.remediation))
				envelope.remediation = parsed.remediation.filter((line) =>
					isJsonString(line),
				);
			if (parsed.data !== undefined) envelope.data = parsed.data;
			return envelope;
		}
		return { raw: stdout };
	} catch {
		return { raw: stdout };
	}
}

function deniedUnknown(
	name: string,
	auth: AuthContext,
	correlationId: string,
	seq: number,
	time: string,
): ToolDecision {
	const reason = `unknown tool "${name}"`;
	return {
		effect: "deny",
		tool: name,
		subject: auth.subject,
		tenant: auth.tenant,
		reason,
		event: {
			id: `evt-mcp-decided-${name}-${seq}`,
			type: MCP_TOOL_CALL_DECIDED,
			schemaVersion: MCP_EVENTS_SCHEMA_VERSION,
			tenant: auth.tenant,
			seq,
			time,
			actor: auth.principal,
			correlationId,
			retention: CREDENTIAL_AUDIT_RETENTION,
			data: { tool: name, subject: auth.subject, effect: "deny", reason },
		},
	};
}
