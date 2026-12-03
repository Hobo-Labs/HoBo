import { describe, expect, it } from "vitest";
import { classifyPackage, validateBoundaryImports } from "../src/boundaries.js";

const PACKAGE_DIRECTORY_TIERS: readonly (readonly [
	from: string,
	to: string,
	tier: string,
])[] = [
	[
		"packages/adapters/adapter-1password",
		"packages/providers/secrets/1password",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-better-auth",
		"packages/providers/identity/better-auth",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-bitwarden",
		"packages/providers/secrets/bitwarden",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-drizzle",
		"packages/providers/data/drizzle",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-hono",
		"packages/providers/bindles/hono",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-infisical",
		"packages/providers/secrets/infisical",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-openbao",
		"packages/providers/secrets/openbao",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-opensesame",
		"packages/providers/secrets/opensesame",
		"adapter:2",
	],
	["packages/agent-skills", "tools/agent-skills", "tooling:5"],
	[
		"packages/auth-adapter-contract",
		"packages/identity/auth-adapter-contract",
		"contract:1",
	],
	["packages/auth-md", "packages/identity/auth-md", "package:3"],
	[
		"packages/backend-routing",
		"packages/economics/backend-routing",
		"contract:1",
	],
	["packages/bindings", "packages/manifest/bindings", "contract:1"],
	["packages/bindles", "packages/core/bindles", "package:3"],
	["packages/broker", "packages/economics/broker", "package:3"],
	["packages/camps", "packages/core/camps", "package:3"],
	["packages/capability-matrix", "packages/manifest/matrix", "package:3"],
	["packages/capability-profiles", "packages/manifest/profiles", "contract:1"],
	["packages/cd", "packages/cd/core", "package:3"],
	["packages/cd-argocd", "packages/providers/cd/argocd", "package:3"],
	["packages/cd-gitops", "packages/cd/gitops", "package:3"],
	["packages/cd-kube-fleet", "packages/cd/kube-fleet", "package:3"],
	["packages/cd-vercel", "packages/providers/cd/vercel", "package:3"],
	["packages/ci", "packages/ci/core", "package:3"],
	["packages/ci-ado", "packages/providers/ci/ado", "package:3"],
	["packages/ci-agent", "packages/ci/agent", "package:3"],
	["packages/ci-cf", "packages/providers/ci/cf", "package:3"],
	["packages/ci-dagger", "packages/providers/ci/dagger", "package:3"],
	["packages/ci-dashboard", "apps/ci-dashboard", "package:3"],
	["packages/ci-gh-actions", "packages/providers/ci/gh-actions", "package:3"],
	["packages/ci-guard", "tools/ci-guard", "tooling:5"],
	["packages/ci-vercel", "packages/providers/ci/vercel", "package:3"],
	["packages/claims", "packages/core/claims", "contract:1"],
	["packages/cli", "packages/surfaces/commands", "package:3"],
	["packages/cloud", "packages/primitives/control-plane", "package:3"],
	[
		"packages/cloud-providers",
		"packages/providers/cloud/defaults",
		"package:3",
	],
	["packages/componentize", "packages/runtime/componentize", "package:3"],
	["packages/conformance", "packages/testing/conformance", "package:3"],
	["packages/connect-ui", "packages/ui/connect", "package:3"],
	["packages/connectivity", "packages/fleet/connectivity", "package:3"],
	[
		"packages/connectors/connector-acp",
		"packages/providers/agents/acp",
		"adapter:2",
	],
	[
		"packages/connectors/connector-firecrawl",
		"packages/providers/agents/firecrawl",
		"adapter:2",
	],
	[
		"packages/connectors/swe-claude",
		"packages/providers/agents/claude",
		"adapter:2",
	],
	[
		"packages/connectors/swe-codex",
		"packages/providers/agents/codex",
		"adapter:2",
	],
	[
		"packages/connectors/swe-copilot",
		"packages/providers/agents/copilot",
		"adapter:2",
	],
	[
		"packages/connectors/swe-cursor",
		"packages/providers/agents/cursor",
		"adapter:2",
	],
	[
		"packages/connectors/swe-gemini",
		"packages/providers/agents/gemini",
		"adapter:2",
	],
	[
		"packages/connectors/swe-grok",
		"packages/providers/agents/grok",
		"adapter:2",
	],
	[
		"packages/connectors/swe-shared",
		"packages/providers/agents/swe-shared",
		"adapter:2",
	],
	[
		"packages/contract-harness",
		"packages/testing/contract-harness",
		"package:0",
	],
	["packages/contracts", "packages/core/contracts", "package:3"],
	["packages/control-api", "packages/ui/control-api", "package:3"],
	["packages/convex", "packages/providers/bindles/convex", "package:3"],
	["packages/core", "packages/core/kernel", "core:0"],
	["packages/data", "packages/data/cqrs", "package:3"],
	["packages/data-core", "packages/data/core", "contract:1"],
	["packages/data-mongodb", "packages/data/mongodb", "contract:1"],
	["packages/data-postgres", "packages/data/postgres", "contract:1"],
	["packages/data-sqlite", "packages/data/sqlite", "contract:1"],
	["packages/dispatcher", "packages/economics/dispatcher", "package:3"],
	["packages/evals", "packages/training/evals", "package:3"],
	["packages/events", "packages/data/events", "package:3"],
	[
		"packages/extension-alchemy-rivet",
		"packages/providers/iac/alchemy-rivet",
		"package:3",
	],
	["packages/fleet", "packages/fleet/core", "contract:1"],
	["packages/fleet-agent", "packages/fleet/agent", "package:3"],
	["packages/fleet-authority", "packages/fleet/authority", "package:3"],
	["packages/fleet-nats", "packages/fleet/nats", "package:3"],
	["packages/fleet-p2p", "packages/fleet/p2p", "package:3"],
	["packages/fuzz", "tools/fuzz", "tooling:5"],
	["packages/hobo", "apps/cli", "package:3"],
	["packages/hobo-cd", "apps/cd", "package:3"],
	["packages/hobo-ci", "apps/ci", "package:3"],
	["packages/iac/iac-alchemy", "packages/providers/iac/alchemy", "adapter:2"],
	[
		"packages/iac/iac-crossplane",
		"packages/providers/iac/crossplane",
		"adapter:2",
	],
	["packages/iac/iac-pulumi", "packages/providers/iac/pulumi", "adapter:2"],
	[
		"packages/iac/iac-terraform",
		"packages/providers/iac/terraform",
		"adapter:2",
	],
	["packages/identity", "packages/identity/core", "package:3"],
	["packages/junctions", "packages/primitives/junctions", "package:3"],
	["packages/kv-redis-compatible", "packages/data/kv", "contract:1"],
	["packages/management", "packages/surfaces/management", "package:3"],
	[
		"packages/manifest-capability",
		"packages/manifest/capability",
		"contract:1",
	],
	[
		"packages/manifest-declaration",
		"packages/manifest/declaration",
		"contract:1",
	],
	["packages/manifest-plan", "packages/manifest/plan", "contract:1"],
	["packages/manifest-request", "packages/manifest/request", "contract:1"],
	["packages/manifest-round-trip", "tools/manifest-round-trip", "tooling:5"],
	["packages/mcp", "packages/surfaces/mcp", "package:3"],
	[
		"packages/packs/pack-better-auth",
		"packages/providers/packs/better-auth",
		"adapter:2",
	],
	[
		"packages/packs/pack-framework",
		"packages/providers/packs/framework",
		"adapter:2",
	],
	[
		"packages/packs/pack-postgres-oci",
		"packages/providers/packs/postgres-oci",
		"adapter:2",
	],
	[
		"packages/packs/pack-valkey-oci",
		"packages/providers/packs/valkey-oci",
		"adapter:2",
	],
	["packages/patterns", "packages/primitives/patterns", "package:3"],
	["packages/policy", "packages/core/policy", "package:3"],
	["packages/pricing", "packages/economics/pricing", "package:3"],
	["packages/provider-manifest", "packages/manifest/provider", "package:3"],
	["packages/provider-redaction", "packages/core/redaction", "contract:1"],
	[
		"packages/providers/provider-agent37",
		"packages/providers/runners/agent37",
		"adapter:2",
	],
	[
		"packages/providers/provider-agentv",
		"packages/providers/training/agentv",
		"adapter:2",
	],
	[
		"packages/providers/provider-aws",
		"packages/providers/cloud/aws",
		"adapter:2",
	],
	[
		"packages/providers/provider-ax",
		"packages/providers/training/ax",
		"adapter:2",
	],
	[
		"packages/providers/provider-azure",
		"packages/providers/cloud/azure",
		"adapter:2",
	],
	[
		"packages/providers/provider-browser-wasm",
		"packages/providers/cloud/browser-wasm",
		"adapter:2",
	],
	[
		"packages/providers/provider-cedar",
		"packages/providers/policy/cedar",
		"adapter:2",
	],
	[
		"packages/providers/provider-cloudflare",
		"packages/providers/cloud/cloudflare",
		"adapter:2",
	],
	[
		"packages/providers/provider-config",
		"packages/providers/cloud/config",
		"adapter:2",
	],
	[
		"packages/providers/provider-convex",
		"packages/providers/data/convex",
		"adapter:2",
	],
	[
		"packages/providers/provider-digitalocean",
		"packages/providers/cloud/digitalocean",
		"adapter:2",
	],
	[
		"packages/providers/provider-flux",
		"packages/providers/cloud/flux",
		"adapter:2",
	],
	[
		"packages/providers/provider-gcp",
		"packages/providers/cloud/gcp",
		"adapter:2",
	],
	[
		"packages/providers/provider-github",
		"packages/providers/cloud/github",
		"adapter:2",
	],
	[
		"packages/providers/provider-hetzner",
		"packages/providers/cloud/hetzner",
		"adapter:2",
	],
	[
		"packages/providers/provider-hostinger",
		"packages/providers/cloud/hostinger",
		"adapter:2",
	],
	[
		"packages/providers/provider-kafka",
		"packages/providers/cloud/kafka",
		"adapter:2",
	],
	[
		"packages/providers/provider-kubernetes",
		"packages/providers/cloud/kubernetes",
		"adapter:2",
	],
	[
		"packages/providers/provider-lakebed",
		"packages/providers/cloud/lakebed",
		"adapter:2",
	],
	[
		"packages/providers/provider-local",
		"packages/providers/cloud/local",
		"adapter:2",
	],
	[
		"packages/providers/provider-neon",
		"packages/providers/data/neon",
		"adapter:2",
	],
	[
		"packages/providers/provider-netlify",
		"packages/providers/cloud/netlify",
		"adapter:2",
	],
	[
		"packages/providers/provider-npm",
		"packages/providers/cloud/npm",
		"adapter:2",
	],
	[
		"packages/providers/provider-oci-registry",
		"packages/providers/cloud/oci-registry",
		"adapter:2",
	],
	[
		"packages/providers/provider-opa",
		"packages/providers/policy/opa",
		"adapter:2",
	],
	[
		"packages/providers/provider-prisma-postgres",
		"packages/providers/data/prisma-postgres",
		"adapter:2",
	],
	[
		"packages/providers/provider-railway",
		"packages/providers/cloud/railway",
		"adapter:2",
	],
	[
		"packages/providers/provider-ttl-sh",
		"packages/providers/cloud/ttl-sh",
		"adapter:2",
	],
	[
		"packages/providers/provider-turso",
		"packages/providers/data/turso",
		"adapter:2",
	],
	[
		"packages/providers/provider-upstash",
		"packages/providers/data/upstash",
		"adapter:2",
	],
	[
		"packages/providers/provider-vercel",
		"packages/providers/cloud/vercel",
		"adapter:2",
	],
	[
		"packages/providers/provider-vercel-blob",
		"packages/providers/data/vercel-blob",
		"adapter:2",
	],
	[
		"packages/providers/provider-webernetes",
		"packages/providers/cloud/webernetes",
		"adapter:2",
	],
	[
		"packages/providers/runner-blacksmith",
		"packages/providers/runners/blacksmith",
		"adapter:2",
	],
	[
		"packages/providers/runner-depot",
		"packages/providers/runners/depot",
		"adapter:2",
	],
	[
		"packages/providers/runner-github",
		"packages/providers/runners/github",
		"adapter:2",
	],
	["packages/r2-object", "packages/data/object-r2", "contract:1"],
	["packages/recipes", "packages/manifest/recipes", "package:3"],
	[
		"packages/redaction-test-harness",
		"tools/redaction-test-harness",
		"tooling:5",
	],
	["packages/registry", "packages/primitives/registry", "package:3"],
	["packages/replay", "packages/observability/replay", "package:3"],
	[
		"packages/resolver-components",
		"packages/cd/resolver-components",
		"package:3",
	],
	["packages/rift", "apps/rift", "package:3"],
	["packages/runtime", "packages/runtime/core", "package:3"],
	[
		"packages/runtimes/runtime-browser",
		"packages/runtime/browser",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-celld",
		"packages/providers/runtime/celld",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-cloud-native",
		"packages/runtime/cloud-native",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-dapr",
		"packages/providers/runtime/dapr",
		"adapter:2",
	],
	["packages/runtimes/runtime-local", "packages/runtime/local", "adapter:2"],
	["packages/runtimes/runtime-oci", "packages/runtime/oci", "adapter:2"],
	[
		"packages/runtimes/runtime-rivet",
		"packages/providers/runtime/rivet",
		"adapter:2",
	],
	["packages/runtimes/runtime-wasm", "packages/runtime/wasm", "adapter:2"],
	["packages/schema-tools", "tools/schema-tools", "tooling:5"],
	["packages/sdk", "packages/surfaces/sdk", "package:3"],
	[
		"packages/secret-store-claim",
		"packages/identity/secret-store-claim",
		"package:3",
	],
	["packages/stage-gate", "tools/stage-gate", "tooling:5"],
	["packages/stations", "packages/primitives/stations", "package:3"],
	["packages/status-page", "packages/observability/status-page", "package:3"],
	[
		"packages/storage-postgres",
		"packages/data/eventstore-postgres",
		"package:3",
	],
	["packages/storage-sqlite", "packages/data/eventstore-sqlite", "package:3"],
	["packages/testing", "packages/testing/core", "package:3"],
	["packages/trails", "packages/primitives/trails", "package:3"],
	["packages/training", "packages/training/core", "package:3"],
	["packages/training-pipeline", "packages/training/pipeline", "package:3"],
	["packages/trust", "packages/manifest/trust", "contract:1"],
	["packages/wasp", "packages/providers/bindles/wasp", "package:3"],
	["packages/wit", "packages/runtime/wit", "contract:1"],
	["packages/yard-world", "packages/ui/yard-world", "package:3"],
	["packages/yards", "packages/core/yards", "package:3"],
];

describe("package directory tier parity", () => {
	it.each(
		PACKAGE_DIRECTORY_TIERS,
	)("classifies %s (moved to %s) as %s", (_from, to, tier) => {
		const { kind, layer } = classifyPackage(to);
		expect(`${kind}:${layer}`).toBe(tier);
	});
});

describe("apps and tools", () => {
	it("places an app on the same layer as the composition roots it replaces", () => {
		expect(classifyPackage("apps/cli")).toEqual({ kind: "package", layer: 3 });
		expect(classifyPackage("apps/rift")).toEqual({ kind: "package", layer: 3 });
		expect(classifyPackage("apps/cli/src").kind).toBe("unknown");
	});

	it("classifies a tools/<name> package as tooling", () => {
		expect(classifyPackage("tools/schema-tools")).toEqual({
			kind: "tooling",
			layer: 5,
		});
		expect(classifyPackage("tools/schema-tools/src").kind).toBe("unknown");
	});

	it("admits tooling only as a devDependency target", () => {
		const dev = validateBoundaryImports([
			{ from: "packages/core/kernel", to: "tools/fuzz", dev: true },
			{ from: "packages/providers/cloud/aws", to: "tools/fuzz", dev: true },
			{
				from: "packages/surfaces/commands",
				to: "tools/schema-tools",
				dev: true,
			},
			{ from: "apps/cli", to: "tools/stage-gate", dev: true },
		]);
		expect(dev.errors).toEqual([]);

		const runtime = validateBoundaryImports([
			{ from: "packages/surfaces/commands", to: "tools/schema-tools" },
			{ from: "tools/fuzz", to: "tools/schema-tools" },
		]);
		expect(runtime.errors).toEqual([
			"tooling may be only a devDependency target: packages/surfaces/commands -> tools/schema-tools",
			"tooling may be only a devDependency target: tools/fuzz -> tools/schema-tools",
		]);
		expect(runtime.violations.map((violation) => violation.rule)).toEqual([
			"outward-dependency",
			"outward-dependency",
		]);
	});

	it("lets tooling and apps depend inward at runtime", () => {
		const issues = validateBoundaryImports([
			{ from: "tools/schema-tools", to: "packages/core/kernel" },
			{ from: "tools/stage-gate", to: "packages/runtime/componentize" },
			{ from: "apps/cli", to: "packages/surfaces/commands" },
			{ from: "apps/cli", to: "packages/providers/cloud/cloudflare" },
		]);
		expect(issues.errors).toEqual([]);
	});
});
