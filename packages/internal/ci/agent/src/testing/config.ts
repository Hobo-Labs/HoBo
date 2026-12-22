import type { z } from "zod";
import {
	type AgentMode,
	agentConfigBoundary,
	agentPolicies,
	DEFAULT_COMMIT_IDENTITY,
} from "../config.js";

const { schema: AgentConfigDocumentSchema, parse: parseAgentConfig } =
	agentConfigBoundary({
		engineKinds: ["test"],
		credentialRef: /^owner:\/\/[A-Z][A-Z0-9_]*$/,
		protectedPaths: [".github/**"],
		identity: DEFAULT_COMMIT_IDENTITY,
		checkEngine() {},
	});
type Document = z.input<typeof AgentConfigDocumentSchema>;
export type PolicyOverrides = Pick<Document, "queue" | "resolution" | "budget">;

export function testConfig(mode: AgentMode, overrides: PolicyOverrides = {}) {
	return parseAgentConfig(
		JSON.stringify({
			mode,
			engines: [{ id: "m", kind: "test", model: "test-model" }],
			...overrides,
		}),
	);
}

export const testPolicies = (overrides: PolicyOverrides = {}) =>
	agentPolicies(testConfig("observe", overrides));
