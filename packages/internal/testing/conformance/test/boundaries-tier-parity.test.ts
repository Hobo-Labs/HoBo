import { describe, expect, it } from "vitest";
import { classifyPackage, validateBoundaryImports } from "../src/boundaries.js";

const PACKAGE_DIRECTORY_TIERS: readonly (readonly [
	from: string,
	to: string,
	tier: string,
])[] = [
	[
		"packages/adapters/adapter-1password",
		"packages/internal/providers/secrets/1password",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-better-auth",
		"packages/internal/providers/identity/better-auth",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-bitwarden",
		"packages/internal/providers/secrets/bitwarden",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-drizzle",
		"packages/internal/providers/data/drizzle",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-hono",
		"packages/internal/providers/bindles/hono",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-infisical",
		"packages/internal/providers/secrets/infisical",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-openbao",
		"packages/internal/providers/secrets/openbao",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-opensesame",
		"packages/internal/providers/secrets/opensesame",
		"adapter:2",
	],
	["packages/agent-skills", "tools/agent-skills", "tooling:5"],
	[
		"packages/auth-adapter-contract",
		"packages/internal/identity/auth-adapter-contract",
		"contract:1",
	],
	["packages/auth-md", "packages/internal/identity/auth-md", "package:3"],
	[
		"packages/backend-routing",
		"packages/internal/economics/backend-routing",
		"contract:1",
	],
	["packages/bindings", "packages/internal/manifest/bindings", "contract:1"],
	["packages/bindles", "packages/internal/core/bindles", "package:3"],
	["packages/broker", "packages/internal/economics/broker", "package:3"],
	["packages/camps", "packages/internal/core/camps", "package:3"],
	[
		"packages/capability-matrix",
		"packages/internal/manifest/matrix",
		"package:3",
	],
	[
		"packages/capability-profiles",
		"packages/internal/manifest/profiles",
		"contract:1",
	],
	["packages/internal/cd", "packages/internal/cd/core", "package:3"],
	["packages/cd-argocd", "packages/internal/providers/cd/argocd", "package:3"],
	["packages/cd-gitops", "packages/internal/providers/cd/gitops", "package:3"],
	[
		"packages/cd-kube-fleet",
		"packages/internal/providers/cd/kube-fleet",
		"package:3",
	],
	["packages/cd-vercel", "packages/internal/providers/cd/vercel", "package:3"],
	["packages/internal/ci", "packages/internal/ci/core", "package:3"],
	["packages/ci-ado", "packages/internal/providers/ci/ado", "package:3"],
	["packages/ci-agent", "packages/internal/ci/agent", "package:3"],
	["packages/ci-cf", "packages/internal/providers/ci/cf", "package:3"],
	["packages/ci-dagger", "packages/internal/providers/ci/dagger", "package:3"],
	[
		"packages/ci-gh-actions",
		"packages/internal/providers/ci/gh-actions",
		"package:3",
	],
	["packages/ci-guard", "tools/ci-guard", "tooling:5"],
	["packages/ci-vercel", "apps/relay", "package:3"],
	["packages/claims", "packages/internal/core/claims", "contract:1"],
	["packages/cli", "packages/internal/core/commands", "package:3"],
	["packages/cloud", "packages/internal/core/control-plane", "package:3"],
	[
		"packages/cloud-providers",
		"packages/internal/providers/cloud/defaults",
		"package:3",
	],
	[
		"packages/componentize",
		"packages/internal/runtime/componentize",
		"package:3",
	],
	[
		"packages/conformance",
		"packages/internal/testing/conformance",
		"package:3",
	],
	["packages/connect-ui", "packages/internal/ui/connect", "package:3"],
	[
		"packages/connectivity",
		"packages/internal/providers/runtime/connectivity",
		"package:3",
	],
	[
		"packages/connectors/connector-acp",
		"packages/internal/providers/agents/acp",
		"adapter:2",
	],
	[
		"packages/connectors/connector-firecrawl",
		"packages/internal/providers/agents/firecrawl",
		"adapter:2",
	],
	[
		"packages/connectors/swe-claude",
		"packages/internal/providers/agents/claude",
		"adapter:2",
	],
	[
		"packages/connectors/swe-codex",
		"packages/internal/providers/agents/codex",
		"adapter:2",
	],
	[
		"packages/connectors/swe-copilot",
		"packages/internal/providers/agents/copilot",
		"adapter:2",
	],
	[
		"packages/connectors/swe-cursor",
		"packages/internal/providers/agents/cursor",
		"adapter:2",
	],
	[
		"packages/connectors/swe-gemini",
		"packages/internal/providers/agents/gemini",
		"adapter:2",
	],
	[
		"packages/connectors/swe-grok",
		"packages/internal/providers/agents/grok",
		"adapter:2",
	],
	[
		"packages/connectors/swe-shared",
		"packages/internal/providers/agents/swe-shared",
		"adapter:2",
	],
	[
		"packages/contract-harness",
		"packages/internal/testing/contract-harness",
		"package:0",
	],
	["packages/contracts", "packages/internal/core/contracts", "package:3"],
	["packages/control-api", "packages/internal/ui/control-api", "package:3"],
	[
		"packages/convex",
		"packages/internal/providers/bindles/convex",
		"package:3",
	],
	["packages/internal/core", "packages/internal/core/kernel", "core:0"],
	["packages/internal/data", "packages/internal/data/cqrs", "package:3"],
	["packages/data-core", "packages/internal/data/core", "contract:1"],
	["packages/data-mongodb", "packages/internal/data/mongodb", "contract:1"],
	["packages/data-postgres", "packages/internal/data/postgres", "contract:1"],
	["packages/data-sqlite", "packages/internal/data/sqlite", "contract:1"],
	[
		"packages/dispatcher",
		"packages/internal/economics/dispatcher",
		"package:3",
	],
	["packages/evals", "packages/internal/training/evals", "package:3"],
	["packages/events", "packages/internal/data/events", "package:3"],
	[
		"packages/extension-alchemy-rivet",
		"packages/internal/providers/iac/alchemy-rivet",
		"package:3",
	],
	["packages/internal/fleet", "packages/internal/fleet/core", "contract:1"],
	["packages/fleet-agent", "packages/internal/fleet/agent", "package:3"],
	[
		"packages/fleet-authority",
		"packages/internal/fleet/authority",
		"package:3",
	],
	["packages/fleet-nats", "packages/internal/fleet/nats", "package:3"],
	["packages/fleet-p2p", "packages/internal/fleet/p2p", "package:3"],
	["packages/fuzz", "tools/fuzz", "tooling:5"],
	["packages/hobo", "apps/cli", "package:3"],
	["packages/hobo-cd", "apps/cd", "package:3"],
	["packages/hobo-ci", "apps/ci", "package:3"],
	[
		"packages/iac/iac-alchemy",
		"packages/internal/providers/iac/alchemy",
		"adapter:2",
	],
	[
		"packages/iac/iac-crossplane",
		"packages/internal/providers/iac/crossplane",
		"adapter:2",
	],
	[
		"packages/iac/iac-pulumi",
		"packages/internal/providers/iac/pulumi",
		"adapter:2",
	],
	[
		"packages/iac/iac-terraform",
		"packages/internal/providers/iac/terraform",
		"adapter:2",
	],
	[
		"packages/internal/identity",
		"packages/internal/identity/core",
		"package:3",
	],
	["packages/junctions", "packages/internal/core/junctions", "package:3"],
	["packages/kv-redis-compatible", "packages/internal/data/kv", "contract:1"],
	["packages/management", "packages/internal/core/management", "package:3"],
	[
		"packages/manifest-capability",
		"packages/internal/manifest/capability",
		"contract:1",
	],
	[
		"packages/manifest-declaration",
		"packages/internal/manifest/declaration",
		"contract:1",
	],
	["packages/manifest-plan", "packages/internal/manifest/plan", "contract:1"],
	[
		"packages/manifest-request",
		"packages/internal/manifest/request",
		"contract:1",
	],
	["packages/manifest-round-trip", "tools/manifest-round-trip", "tooling:5"],
	["packages/mcp", "apps/mcp", "package:3"],
	[
		"packages/packs/pack-better-auth",
		"packages/internal/providers/packs/better-auth",
		"adapter:2",
	],
	[
		"packages/packs/pack-framework",
		"packages/internal/providers/packs/framework",
		"adapter:2",
	],
	[
		"packages/packs/pack-postgres-oci",
		"packages/internal/providers/packs/postgres-oci",
		"adapter:2",
	],
	[
		"packages/packs/pack-valkey-oci",
		"packages/internal/providers/packs/valkey-oci",
		"adapter:2",
	],
	["packages/patterns", "packages/internal/core/patterns", "package:3"],
	["packages/policy", "packages/internal/core/policy", "package:3"],
	["packages/pricing", "packages/internal/economics/pricing", "package:3"],
	[
		"packages/provider-manifest",
		"packages/internal/manifest/provider",
		"package:3",
	],
	[
		"packages/provider-redaction",
		"packages/internal/core/redaction",
		"contract:1",
	],
	[
		"packages/internal/providers/provider-agent37",
		"packages/internal/providers/runners/agent37",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-agentv",
		"packages/internal/providers/training/agentv",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-aws",
		"packages/internal/providers/cloud/aws",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-ax",
		"packages/internal/providers/training/ax",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-azure",
		"packages/internal/providers/cloud/azure",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-browser-wasm",
		"packages/internal/providers/cloud/browser-wasm",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-cedar",
		"packages/internal/providers/policy/cedar",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-cloudflare",
		"packages/internal/providers/cloud/cloudflare",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-config",
		"packages/internal/providers/cloud/config",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-convex",
		"packages/internal/providers/data/convex",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-digitalocean",
		"packages/internal/providers/cloud/digitalocean",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-flux",
		"packages/internal/providers/cloud/flux",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-gcp",
		"packages/internal/providers/cloud/gcp",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-github",
		"packages/internal/providers/cloud/github",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-hetzner",
		"packages/internal/providers/cloud/hetzner",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-hostinger",
		"packages/internal/providers/cloud/hostinger",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-kafka",
		"packages/internal/providers/cloud/kafka",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-kubernetes",
		"packages/internal/providers/cloud/kubernetes",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-lakebed",
		"packages/internal/providers/cloud/lakebed",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-local",
		"packages/internal/providers/cloud/local",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-neon",
		"packages/internal/providers/data/neon",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-netlify",
		"packages/internal/providers/cloud/netlify",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-npm",
		"packages/internal/providers/cloud/npm",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-oci-registry",
		"packages/internal/providers/cloud/oci-registry",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-opa",
		"packages/internal/providers/policy/opa",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-prisma-postgres",
		"packages/internal/providers/data/prisma-postgres",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-railway",
		"packages/internal/providers/cloud/railway",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-ttl-sh",
		"packages/internal/providers/cloud/ttl-sh",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-turso",
		"packages/internal/providers/data/turso",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-upstash",
		"packages/internal/providers/data/upstash",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-vercel",
		"packages/internal/providers/cloud/vercel",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-vercel-blob",
		"packages/internal/providers/data/vercel-blob",
		"adapter:2",
	],
	[
		"packages/internal/providers/provider-webernetes",
		"packages/internal/providers/cloud/webernetes",
		"adapter:2",
	],
	[
		"packages/internal/providers/runner-blacksmith",
		"packages/internal/providers/runners/blacksmith",
		"adapter:2",
	],
	[
		"packages/internal/providers/runner-depot",
		"packages/internal/providers/runners/depot",
		"adapter:2",
	],
	[
		"packages/internal/providers/runner-github",
		"packages/internal/providers/runners/github",
		"adapter:2",
	],
	[
		"packages/r2-object",
		"packages/internal/providers/data/object-r2",
		"contract:1",
	],
	["packages/recipes", "packages/internal/manifest/recipes", "package:3"],
	[
		"packages/redaction-test-harness",
		"tools/redaction-test-harness",
		"tooling:5",
	],
	["packages/registry", "packages/internal/core/registry", "package:3"],
	["packages/replay", "packages/internal/observability/replay", "package:3"],
	[
		"packages/resolver-components",
		"packages/internal/cd/resolver-components",
		"package:3",
	],
	["packages/internal/runtime", "packages/internal/runtime/core", "package:3"],
	[
		"packages/runtimes/runtime-browser",
		"packages/internal/runtime/browser",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-celld",
		"packages/internal/providers/runtime/celld",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-cloud-native",
		"packages/internal/runtime/cloud-native",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-dapr",
		"packages/internal/providers/runtime/dapr",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-local",
		"packages/internal/runtime/local",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-oci",
		"packages/internal/runtime/oci",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-rivet",
		"packages/internal/providers/runtime/rivet",
		"adapter:2",
	],
	[
		"packages/runtimes/runtime-wasm",
		"packages/internal/runtime/wasm",
		"adapter:2",
	],
	["packages/schema-tools", "tools/schema-tools", "tooling:5"],
	["packages/sdk", "packages/internal/core/sdk", "package:3"],
	[
		"packages/secret-store-claim",
		"packages/internal/identity/secret-store-claim",
		"package:3",
	],
	["packages/stage-gate", "tools/stage-gate", "tooling:5"],
	["packages/stations", "packages/internal/core/stations", "package:3"],
	[
		"packages/status-page",
		"packages/internal/observability/status-page",
		"package:3",
	],
	[
		"packages/storage-postgres",
		"packages/internal/data/eventstore-postgres",
		"package:3",
	],
	[
		"packages/storage-sqlite",
		"packages/internal/data/eventstore-sqlite",
		"package:3",
	],
	["packages/internal/testing", "packages/internal/testing/core", "package:3"],
	["packages/trails", "packages/internal/core/trails", "package:3"],
	[
		"packages/internal/training",
		"packages/internal/training/core",
		"package:3",
	],
	[
		"packages/training-pipeline",
		"packages/internal/training/pipeline",
		"package:3",
	],
	["packages/trust", "packages/internal/manifest/trust", "contract:1"],
	["packages/wasp", "packages/internal/providers/bindles/wasp", "package:3"],
	["packages/wit", "packages/internal/runtime/wit", "contract:1"],
	["packages/yards", "packages/internal/core/yards", "package:3"],
];

describe("package directory tier parity", () => {
	it.each(PACKAGE_DIRECTORY_TIERS)(
		"classifies %s (moved to %s) as %s",
		(_from, to, tier) => {
			const { kind, layer } = classifyPackage(to);
			expect(`${kind}:${layer}`).toBe(tier);
		},
	);
});

describe("apps and tools", () => {
	it("places an app on the same layer as the composition roots it replaces", () => {
		expect(classifyPackage("apps/cli")).toEqual({ kind: "package", layer: 3 });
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
			{ from: "packages/internal/core/kernel", to: "tools/fuzz", dev: true },
			{
				from: "packages/internal/providers/cloud/aws",
				to: "tools/fuzz",
				dev: true,
			},
			{
				from: "packages/internal/core/commands",
				to: "tools/schema-tools",
				dev: true,
			},
			{ from: "apps/cli", to: "tools/stage-gate", dev: true },
		]);
		expect(dev.errors).toEqual([]);

		const runtime = validateBoundaryImports([
			{ from: "packages/internal/core/commands", to: "tools/schema-tools" },
			{ from: "tools/fuzz", to: "tools/schema-tools" },
		]);
		expect(runtime.errors).toEqual([
			"tooling may be only a devDependency target: packages/internal/core/commands -> tools/schema-tools",
			"tooling may be only a devDependency target: tools/fuzz -> tools/schema-tools",
		]);
		expect(runtime.violations.map((violation) => violation.rule)).toEqual([
			"outward-dependency",
			"outward-dependency",
		]);
	});

	it("lets tooling and apps depend inward at runtime", () => {
		const issues = validateBoundaryImports([
			{ from: "tools/schema-tools", to: "packages/internal/core/kernel" },
			{
				from: "tools/stage-gate",
				to: "packages/internal/runtime/componentize",
			},
			{ from: "apps/cli", to: "packages/internal/core/commands" },
			{ from: "apps/cli", to: "packages/internal/providers/cloud/cloudflare" },
		]);
		expect(issues.errors).toEqual([]);
	});
});
