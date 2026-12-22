import {
	definePolicyRule,
	evaluatePolicyPack,
	type PolicyPack,
} from "@hobo/contracts";
import { type Provider, staticSite, type Workload } from "./types.js";

const policy: PolicyPack = {
	id: "examples",
	version: "1.0.0",
	rules: [
		definePolicyRule({
			id: "require-provider-consent",
			when: ({ context }) => context?.consent !== true,
			decide: () => ({ effect: "deny", reason: "Provider terms required" }),
		}),
		definePolicyRule({
			id: "static-only",
			when: ({ context }) =>
				context?.serverRuntime !== true && context?.staticSite !== true,
			decide: () => ({ effect: "deny", reason: "No server runtime" }),
		}),
	],
};

export function authorize(
	workload: Workload,
	provider: Provider,
	consent: boolean,
) {
	const result = evaluatePolicyPack({
		pack: policy,
		request: {
			subject: { kind: "user", id: "visitor" },
			resource: { kind: "resource", id: workload },
			action: "resource.deploy",
			phase: "apply",
			context: {
				provider,
				serverRuntime: provider === "cloudflare",
				workload,
				staticSite: staticSite(workload),
				consent,
			},
		},
	});
	if (result.decision.effect !== "allow")
		throw new Error("Deployment requires consent and a compatible host.");
}
