import { isAbsolute } from "node:path";
import {
	type AuthContext,
	scopeAuthorizesCapability,
	type ToolCallInput,
} from "./auth.js";
import { capabilityForTool } from "./tool-surface.js";

export type MonitoringProfile =
	| "governance-observer"
	| "delivery-advisor"
	| "sre"
	| "ci-reader"
	| "ci-publisher";

export function restrictMonitoring(
	auth: AuthContext,
	options: {
		profile: MonitoringProfile;
		cwd: string;
		camp: string;
		isCurrent: () => boolean;
	},
): AuthContext {
	const { cwd, camp, profile, isCurrent } = options;
	const {
		tenant,
		subject,
		principal: { id, kind },
	} = auth;
	if (
		auth.monitoring ||
		!isAbsolute(cwd) ||
		!camp ||
		camp.trim() !== camp ||
		camp.includes(",") ||
		camp.startsWith("-") ||
		!tenant ||
		!subject ||
		!id
	)
		throw new Error(
			"A monitoring grant requires one verified workspace, identity and Camp",
		);
	const ci = profile === "ci-reader" || profile === "ci-publisher";
	const tool = ci ? "ci" : "deploy";
	const capability = capabilityForTool(tool);
	const validProfile =
		ci ||
		profile === "sre" ||
		profile === "delivery-advisor" ||
		profile === "governance-observer";
	const scope =
		validProfile && scopeAuthorizesCapability(auth.scope, capability)
			? [
					{
						port: capability.port,
						resource: capability.resource,
						verbs: [capability.verb],
					},
				]
			: [];
	const actions = Object.freeze(
		profile === "sre" ? ["status", "logs"] : ["status"],
	);
	function current() {
		try {
			return isCurrent() === true;
		} catch {
			return false;
		}
	}
	function permits(caller: AuthContext, name: string) {
		return (
			name === tool &&
			scope.length === 1 &&
			caller.tenant === tenant &&
			caller.subject === subject &&
			caller.principal.id === id &&
			caller.principal.kind === kind &&
			current()
		);
	}
	return Object.freeze({
		...auth,
		principal: Object.freeze({ id, kind }),
		scope,
		monitoring: Object.freeze({
			actions,
			permits,
			resolve(
				caller: AuthContext,
				name: string,
				input: ToolCallInput,
			): ToolCallInput | undefined {
				if (
					!permits(caller, name) ||
					Object.keys(input).some(
						(key) => !["cwd", "camp", "args"].includes(key),
					) ||
					(input.cwd !== undefined && input.cwd !== cwd) ||
					(input.camp !== undefined && (ci || input.camp !== camp)) ||
					!Array.isArray(input.args) ||
					input.args.length !== 1
				)
					return;
				const action = input.args[0];
				if (!actions.includes(action)) return;
				return ci ? { cwd, args: [action] } : { cwd, camp, args: [action] };
			},
		}),
	});
}
