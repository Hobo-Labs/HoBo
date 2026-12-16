import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import {
	checkObservationQuery,
	checkObservationSource,
	parseObservationBatch,
	parseObservationPage,
} from "./_generated/cue/mcp_observations/parse.js";
import type {
	Observation,
	ObservationSource,
} from "./_generated/cue/mcp_observations/types.js";
import {
	type AuthContext,
	type AuthDecisionEvent,
	scopeAuthorizesCapability,
	type ToolCallInput,
	toolDecision,
} from "./auth.js";
import { createRateLimiter } from "./rate-limit.js";
import type { ToolCallResult } from "./server.js";
import {
	capabilityForTool,
	TOOL_INPUT_SCHEMA,
	type ToolDescriptor,
} from "./tool-surface.js";

export type ObservationApproval = (request: {
	auth: AuthContext;
	source: ObservationSource;
	signal: AbortSignal;
}) => Promise<"approved" | "pending" | "denied">;

export type ObservationProjection = (request: {
	principal: AuthContext["principal"];
	grantVersion: string;
	tenant: string;
	subject: string;
	camp: string;
	cwd: string;
	after: number;
	limit: number;
	signal: AbortSignal;
}) => Promise<{ rows: readonly Observation[]; more: boolean }>;

export type ObservationProjections = Partial<
	Record<ObservationSource, ObservationProjection>
>;

export function createObservationReader(options: {
	projections?: ObservationProjections;
	approval?: ObservationApproval;
	clock: () => number;
	now: () => string;
	nextSeq: () => number;
	record: (event: AuthDecisionEvent) => void;
}) {
	const key = randomBytes(32);
	const audit = new WeakMap<object, Observation[]>();
	const limit = createRateLimiter({
		capacity: 10,
		refillTokens: 1,
		refillIntervalMs: 1000,
	});
	const sources = new Map<ObservationSource, ObservationProjection>();
	for (const [name, projection] of Object.entries(options.projections ?? {})) {
		const source = checkObservationSource(name);
		if (source.ok && projection) sources.set(source.value, projection);
	}
	function visible(auth: AuthContext, name: ObservationSource) {
		return (
			(name === "governance-audit" || sources.has(name)) &&
			auth.monitoring?.permits(auth, name) === true &&
			scopeAuthorizesCapability(auth.scope, capabilityForTool(name))
		);
	}
	function list(auth: AuthContext): ToolDescriptor[] {
		const names = new Set<ObservationSource>(sources.keys());
		names.add("governance-audit");
		return Array.from(names)
			.filter((name) => visible(auth, name))
			.map((name) => ({
				name,
				role: "observer",
				verb: name,
				capability: capabilityForTool(name),
				summary:
					"Read up to 25 scoped records. Pass no args initially, then just the returned cursor within one minute.",
				inputSchema: TOOL_INPUT_SCHEMA,
			}));
	}
	function remember(auth: AuthContext, event: AuthDecisionEvent) {
		if (!auth.monitoring || !visible(auth, "governance-audit")) return;
		const rows = audit.get(auth.monitoring) ?? [];
		rows.push({
			seq: rows.length + 1,
			observedAtMs: Date.parse(event.time),
			state: event.data.effect === "allow" ? "allowed" : "denied",
			evidence: createHash("sha256")
				.update(JSON.stringify(event))
				.digest("hex"),
		});
		audit.set(auth.monitoring, rows);
	}
	async function read(
		name: ObservationSource,
		input: ToolCallInput,
		auth: AuthContext,
		correlationId: string,
		cancel?: AbortSignal,
	): Promise<ToolCallResult> {
		const grant = auth.monitoring;
		const allowed = visible(auth, name);
		const decide = (allowed: boolean, reason: string) => {
			const decision = toolDecision({
				auth,
				name,
				correlationId,
				effect: allowed ? "allow" : "deny",
				reason,
				seq: options.nextSeq(),
				now: options.now(),
			});
			options.record(decision.event);
			return decision;
		};
		const refuse = (code: string): ToolCallResult => ({
			tool: name,
			decision: decide(false, code),
			ok: false,
			status: "denied",
			code,
			output: null,
			error: { code, message: "Observation unavailable" },
		});
		if (!allowed || !grant || !visible(auth, name))
			return refuse("MCP_SCOPE_DENIED");
		const now = options.clock();
		if (
			!limit.check({ tenant: auth.tenant, principal: auth.principal, now })
				.allowed
		)
			return refuse("MCP_RATE_LIMITED");
		const query = checkObservationQuery(input);
		if (!query.ok) return refuse("MCP_INPUT_INVALID");
		const { camp, cwd, version } = grant;
		function sign(seq: number, expires: number) {
			const mac = createHmac("sha256", key)
				.update(
					JSON.stringify([
						auth.tenant,
						auth.subject,
						auth.principal.kind,
						auth.principal.id,
						auth.principal.delegatedBy,
						name,
						camp,
						cwd,
						version,
						seq,
						expires,
					]),
				)
				.digest("base64url");
			return `${seq}.${expires}.${mac}`;
		}
		const cursor = query.value.args?.[0];
		let after = 0;
		if (cursor) {
			const [seq, expiry] = cursor.split(".").map(Number);
			const expected = sign(seq, expiry);
			if (
				!Number.isSafeInteger(seq) ||
				expiry <= now ||
				cursor.length !== expected.length ||
				!timingSafeEqual(Buffer.from(cursor), Buffer.from(expected))
			)
				return refuse("MCP_CURSOR_INVALID");
			after = seq;
		}
		const signal = AbortSignal.any([
			AbortSignal.timeout(3000),
			...(cancel ? [cancel] : []),
		]);
		let abort: () => void;
		try {
			signal.throwIfAborted();

			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			const stopped = new Promise<never>((_, reject) => {
				abort = () => reject(signal.reason);
				signal.addEventListener("abort", abort, { once: true });
			});
			if (options.approval) {
				const approval = await Promise.race([
					stopped,
					options.approval({ auth, source: name, signal }),
				]);
				if (signal.aborted || !visible(auth, name))
					return refuse("MCP_SCOPE_DENIED");
				if (approval === "pending") return refuse("MCP_OWNER_APPROVAL_PENDING");
				if (approval !== "approved") return refuse("MCP_SCOPE_DENIED");
				if (cursor && Number(cursor.split(".")[1]) <= options.clock())
					return refuse("MCP_CURSOR_INVALID");
			}
			const decision = decide(true, "scoped projection");
			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			const projection = sources.get(name);
			const records = audit.get(grant) ?? [];
			const batch = parseObservationBatch(
				projection
					? await Promise.race([
							stopped,
							projection({
								tenant: auth.tenant,
								subject: auth.subject,
								principal: auth.principal,
								grantVersion: version,
								camp,
								cwd,
								after,
								limit: 25,
								signal,
							}),
						])
					: {
							rows: records.slice(after, after + 25),
							more: records.length > after + 25,
						},
			);
			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			if (!batch.rows || (batch.more && !batch.rows.length))
				return refuse("MCP_INVALID_PROJECTION");
			for (const row of batch.rows) {
				if (row.seq <= after) return refuse("MCP_INVALID_PROJECTION");
				after = row.seq;
			}
			const page = {
				schemaVersion: "hobo.observations/v1",
				source: name,
				rows: batch.rows,
				complete: !batch.more,
			};
			const output = parseObservationPage(
				batch.more ? { ...page, cursor: sign(after, now + 60000) } : page,
			);
			return {
				tool: name,
				decision,
				status: "ok",
				code: "HOBO_OK",
				ok: true,
				output,
			};
		} catch {
			return refuse(
				signal.aborted ? "MCP_CANCELLED" : "MCP_INVALID_PROJECTION",
			);
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	}
	return { list, read, remember };
}
