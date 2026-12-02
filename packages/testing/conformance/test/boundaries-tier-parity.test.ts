import { describe, expect, it } from "vitest";
import { classifyPackage, validateBoundaryImports } from "../src/boundaries.js";

const PACKAGE_DIRECTORY_TIERS: readonly (readonly [
	from: string,
	to: string,
	tier: string,
])[] = [
	[
		"packages/adapters/adapter-1password",
		"packages/secrets/1password",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-better-auth",
		"packages/identity/better-auth",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-bitwarden",
		"packages/secrets/bitwarden",
		"adapter:2",
	],
	["packages/adapters/adapter-drizzle", "packages/data/drizzle", "adapter:2"],
	["packages/adapters/adapter-hono", "packages/bindles/hono", "adapter:2"],
	[
		"packages/adapters/adapter-infisical",
		"packages/secrets/infisical",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-openbao",
		"packages/secrets/openbao",
		"adapter:2",
	],
	[
		"packages/adapters/adapter-opensesame",
		"packages/secrets/opensesame",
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
	["packages/bindings", "packages/capability/bindings", "contract:1"],
	["packages/bindles", "packages/bindles/core", "package:3"],
	["packages/broker", "packages/economics/broker", "package:3"],
	["packages/camps", "packages/topology/camps", "package:3"],
	["packages/capability-matrix", "packages/capability/matrix", "package:3"],
	[
		"packages/capability-profiles",
		"packages/capability/profiles",
		"contract:1",
	],
	["packages/cd", "packages/cd/core", "package:3"],
	["packages/cd-argocd", "packages/cd/argocd", "package:3"],
	["packages/cd-gitops", "packages/cd/gitops", "package:3"],
	["packages/cd-kube-fleet", "packages/cd/kube-fleet", "package:3"],
	["packages/cd-vercel", "packages/cd/vercel", "package:3"],
	["packages/ci", "packages/ci/core", "package:3"],
	["packages/ci-ado", "packages/ci/ado", "package:3"],
	["packages/ci-agent", "packages/ci/agent", "package:3"],
	["packages/ci-cf", "packages/ci/cf", "package:3"],
	["packages/ci-dagger", "packages/ci/dagger", "package:3"],
	["packages/ci-dashboard", "packages/ci/dashboard", "package:3"],
	["packages/ci-gh-actions", "packages/ci/gh-actions", "package:3"],
	["packages/ci-guard", "tools/ci-guard", "tooling:5"],
	["packages/ci-vercel", "packages/ci/vercel", "package:3"],
	["packages/claims", "packages/cloud/claims", "contract:1"],
	["packages/cli", "packages/surfaces/cli", "package:3"],
	["packages/cloud", "packages/cloud/core", "package:3"],
	[
		"packages/cloud-providers",
		"packages/topology/cloud-providers",
		"package:3",
	],
	["packages/componentize", "packages/wasm/componentize", "package:3"],
	["packages/conformance", "packages/testing/conformance", "package:3"],
	["packages/connect-ui", "packages/surfaces/connect-ui", "package:3"],
	["packages/connectivity", "packages/fleet/connectivity", "package:3"],
	["packages/connectors/connector-acp", "packages/connectors/acp", "adapter:2"],
	[
		"packages/connectors/connector-firecrawl",
		"packages/connectors/firecrawl",
		"adapter:2",
	],
	["packages/connectors/swe-claude", "packages/swe/claude", "adapter:2"],
	["packages/connectors/swe-codex", "packages/swe/codex", "adapter:2"],
	["packages/connectors/swe-copilot", "packages/swe/copilot", "adapter:2"],
	["packages/connectors/swe-cursor", "packages/swe/cursor", "adapter:2"],
	["packages/connectors/swe-gemini", "packages/swe/gemini", "adapter:2"],
	["packages/connectors/swe-grok", "packages/swe/grok", "adapter:2"],
	["packages/connectors/swe-shared", "packages/swe/shared", "adapter:2"],
	[
		"packages/contract-harness",
		"packages/testing/contract-harness",
		"package:0",
	],
	["packages/contracts", "packages/governance/contracts", "package:3"],
	["packages/control-api", "packages/surfaces/control-api", "package:3"],
	["packages/convex", "packages/bindles/convex", "package:3"],
	["packages/core", "packages/foundation/core", "core:0"],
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
		"packages/iac/alchemy-rivet",
		"package:3",
	],
	["packages/fleet", "packages/fleet/core", "contract:1"],
	["packages/fleet-agent", "packages/fleet/agent", "package:3"],
	["packages/fleet-authority", "packages/fleet/authority", "package:3"],
	["packages/fleet-nats", "packages/fleet/nats", "package:3"],
	["packages/fleet-p2p", "packages/fleet/p2p", "package:3"],
	["packages/fuzz", "tools/fuzz", "tooling:5"],
	["packages/hobo", "apps/hobo", "package:3"],
	["packages/hobo-cd", "packages/cd/project", "package:3"],
	["packages/hobo-ci", "packages/ci/project", "package:3"],
	["packages/iac/iac-alchemy", "packages/iac/alchemy", "adapter:2"],
	["packages/iac/iac-crossplane", "packages/iac/crossplane", "adapter:2"],
	["packages/iac/iac-pulumi", "packages/iac/pulumi", "adapter:2"],
	["packages/iac/iac-terraform", "packages/iac/terraform", "adapter:2"],
	["packages/identity", "packages/identity/core", "package:3"],
	["packages/junctions", "packages/topology/junctions", "package:3"],
	[
		"packages/kv-redis-compatible",
		"packages/storage/kv-redis-compatible",
		"contract:1",
	],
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
		"packages/packs/better-auth",
		"adapter:2",
	],
	["packages/packs/pack-framework", "packages/packs/framework", "adapter:2"],
	[
		"packages/packs/pack-postgres-oci",
		"packages/packs/postgres-oci",
		"adapter:2",
	],
	["packages/packs/pack-valkey-oci", "packages/packs/valkey-oci", "adapter:2"],
	["packages/patterns", "packages/bindles/patterns", "package:3"],
	["packages/policy", "packages/governance/policy", "package:3"],
	["packages/pricing", "packages/economics/pricing", "package:3"],
	["packages/provider-manifest", "packages/manifest/provider", "package:3"],
	[
		"packages/provider-redaction",
		"packages/foundation/redaction",
		"contract:1",
	],
	[
		"packages/providers/provider-agent37",
		"packages/runners/agent37",
		"adapter:2",
	],
	[
		"packages/providers/provider-agentv",
		"packages/training/agentv",
		"adapter:2",
	],
	["packages/providers/provider-aws", "packages/providers/aws", "adapter:2"],
	["packages/providers/provider-ax", "packages/training/ax", "adapter:2"],
	[
		"packages/providers/provider-azure",
		"packages/providers/azure",
		"adapter:2",
	],
	[
		"packages/providers/provider-browser-wasm",
		"packages/providers/browser-wasm",
		"adapter:2",
	],
	[
		"packages/providers/provider-cedar",
		"packages/governance/cedar",
		"adapter:2",
	],
	[
		"packages/providers/provider-cloudflare",
		"packages/providers/cloudflare",
		"adapter:2",
	],
	[
		"packages/providers/provider-config",
		"packages/providers/config",
		"adapter:2",
	],
	[
		"packages/providers/provider-convex",
		"packages/providers/convex",
		"adapter:2",
	],
	[
		"packages/providers/provider-digitalocean",
		"packages/providers/digitalocean",
		"adapter:2",
	],
	["packages/providers/provider-flux", "packages/providers/flux", "adapter:2"],
	["packages/providers/provider-gcp", "packages/providers/gcp", "adapter:2"],
	[
		"packages/providers/provider-github",
		"packages/providers/github",
		"adapter:2",
	],
	[
		"packages/providers/provider-hetzner",
		"packages/providers/hetzner",
		"adapter:2",
	],
	[
		"packages/providers/provider-hostinger",
		"packages/providers/hostinger",
		"adapter:2",
	],
	[
		"packages/providers/provider-kafka",
		"packages/providers/kafka",
		"adapter:2",
	],
	[
		"packages/providers/provider-kubernetes",
		"packages/providers/kubernetes",
		"adapter:2",
	],
	[
		"packages/providers/provider-lakebed",
		"packages/providers/lakebed",
		"adapter:2",
	],
	[
		"packages/providers/provider-local",
		"packages/providers/local",
		"adapter:2",
	],
	["packages/providers/provider-neon", "packages/providers/neon", "adapter:2"],
	[
		"packages/providers/provider-netlify",
		"packages/providers/netlify",
		"adapter:2",
	],
	["packages/providers/provider-npm", "packages/providers/npm", "adapter:2"],
	[
		"packages/providers/provider-oci-registry",
		"packages/providers/oci-registry",
		"adapter:2",
	],
	["packages/providers/provider-opa", "packages/governance/opa", "adapter:2"],
	[
		"packages/providers/provider-prisma-postgres",
		"packages/providers/prisma-postgres",
		"adapter:2",
	],
	[
		"packages/providers/provider-railway",
		"packages/providers/railway",
		"adapter:2",
	],
	[
		"packages/providers/provider-ttl-sh",
		"packages/providers/ttl-sh",
		"adapter:2",
	],
	[
		"packages/providers/provider-turso",
		"packages/providers/turso",
		"adapter:2",
	],
	[
		"packages/providers/provider-upstash",
		"packages/providers/upstash",
		"adapter:2",
	],
	[
		"packages/providers/provider-vercel",
		"packages/providers/vercel",
		"adapter:2",
	],
	[
		"packages/providers/provider-vercel-blob",
		"packages/providers/vercel-blob",
		"adapter:2",
	],
	[
		"packages/providers/provider-webernetes",
		"packages/providers/webernetes",
		"adapter:2",
	],
	[
		"packages/providers/runner-blacksmith",
		"packages/runners/blacksmith",
		"adapter:2",
	],
	["packages/providers/runner-depot", "packages/runners/depot", "adapter:2"],
	["packages/providers/runner-github", "packages/runners/github", "adapter:2"],
	["packages/r2-object", "packages/storage/r2-object", "contract:1"],
	["packages/recipes", "packages/capability/recipes", "package:3"],
	[
		"packages/redaction-test-harness",
		"tools/redaction-test-harness",
		"tooling:5",
	],
	["packages/registry", "packages/cloud/registry", "package:3"],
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
	["packages/runtimes/runtime-celld", "packages/runtime/celld", "adapter:2"],
	[
		"packages/runtimes/runtime-cloud-native",
		"packages/runtime/cloud-native",
		"adapter:2",
	],
	["packages/runtimes/runtime-dapr", "packages/runtime/dapr", "adapter:2"],
	["packages/runtimes/runtime-local", "packages/runtime/local", "adapter:2"],
	["packages/runtimes/runtime-oci", "packages/runtime/oci", "adapter:2"],
	["packages/runtimes/runtime-rivet", "packages/runtime/rivet", "adapter:2"],
	["packages/runtimes/runtime-wasm", "packages/runtime/wasm", "adapter:2"],
	["packages/schema-tools", "tools/schema-tools", "tooling:5"],
	["packages/sdk", "packages/surfaces/sdk", "package:3"],
	["packages/secret-store-claim", "packages/secrets/store-claim", "package:3"],
	["packages/stage-gate", "tools/stage-gate", "tooling:5"],
	["packages/stations", "packages/cloud/stations", "package:3"],
	["packages/status-page", "packages/observability/status-page", "package:3"],
	["packages/storage-postgres", "packages/storage/postgres", "package:3"],
	["packages/storage-sqlite", "packages/storage/sqlite", "package:3"],
	["packages/testing", "packages/testing/core", "package:3"],
	["packages/trails", "packages/data/trails", "package:3"],
	["packages/training", "packages/training/core", "package:3"],
	["packages/training-pipeline", "packages/training/pipeline", "package:3"],
	["packages/trust", "packages/capability/trust", "contract:1"],
	["packages/wasp", "packages/bindles/wasp", "package:3"],
	["packages/wit", "packages/wasm/wit", "contract:1"],
	["packages/yard-world", "packages/observability/yard-world", "package:3"],
	["packages/yards", "packages/topology/yards", "package:3"],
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
		expect(classifyPackage("apps/hobo")).toEqual({ kind: "package", layer: 3 });
		expect(classifyPackage("apps/rift")).toEqual({ kind: "package", layer: 3 });
		expect(classifyPackage("apps/hobo/src").kind).toBe("unknown");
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
			{ from: "packages/foundation/core", to: "tools/fuzz", dev: true },
			{ from: "packages/providers/aws", to: "tools/fuzz", dev: true },
			{ from: "packages/surfaces/cli", to: "tools/schema-tools", dev: true },
			{ from: "apps/hobo", to: "tools/stage-gate", dev: true },
		]);
		expect(dev.errors).toEqual([]);

		const runtime = validateBoundaryImports([
			{ from: "packages/surfaces/cli", to: "tools/schema-tools" },
			{ from: "tools/fuzz", to: "tools/schema-tools" },
		]);
		expect(runtime.errors).toEqual([
			"tooling may be only a devDependency target: packages/surfaces/cli -> tools/schema-tools",
			"tooling may be only a devDependency target: tools/fuzz -> tools/schema-tools",
		]);
		expect(runtime.violations.map((violation) => violation.rule)).toEqual([
			"outward-dependency",
			"outward-dependency",
		]);
	});

	it("lets tooling and apps depend inward at runtime", () => {
		const issues = validateBoundaryImports([
			{ from: "tools/schema-tools", to: "packages/foundation/core" },
			{ from: "tools/stage-gate", to: "packages/wasm/componentize" },
			{ from: "apps/hobo", to: "packages/surfaces/cli" },
			{ from: "apps/hobo", to: "packages/providers/cloudflare" },
		]);
		expect(issues.errors).toEqual([]);
	});
});
