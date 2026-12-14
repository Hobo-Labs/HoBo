const platforms = Object.freeze({
	amd64: "linux/amd64",
	arm64: "linux/arm64",
} as const);

export type NodBundleArchitecture = keyof typeof platforms;

const requiredCapabilities = Object.freeze([
	"single-owner-host",
	"docker-engine-25+",
	"docker-api-1.44+",
	"compose-v2",
	"openssl",
	"private-network",
	"restricted-runtime",
	"durable-storage",
	"workspace-firewall",
] as const);

const checksumTools = Object.freeze(["sha256sum", "shasum"] as const);

export function nodServerRequirements() {
	return {
		sourceRevision: "3ff582d06657b438ef8c2ad2f496290e8f0e4fc5",
		composePath: "deployment/self-host/compose.yaml",
		platforms,
		requiredCapabilities,
		checksumTools,
		suggestedCapacity: { cpuCores: 2, memoryGB: 8, diskGB: 50 },
		internalNetworks: ["backend", "control"],
		services: {
			postgres: {
				image:
					"postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
				networks: ["backend"],
				volumes: { "postgres-data": "/var/lib/postgresql/data" },
				healthcheck: "pg_isready -U nod -d nod",
			},
			runtime: {
				image:
					"node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20",
				networks: ["control"],
				socketProxy: "docker-proxy.mjs",
			},
			browser: {
				bundleImage: "nod-browser",
				networks: ["browser"],
				volumes: { "browser-data": "/data" },
				healthcheck: "connect /data/control.sock",
			},
			"workspace-network": {
				bundleImage: "nod-workspace",
				networks: ["workspace"],
				capabilities: ["NET_ADMIN"],
				healthcheck: "test -f /tmp/network-ready",
			},
			workspace: {
				bundleImage: "nod-workspace",
				networkMode: "service:workspace-network",
				dependsOn: { "workspace-network": "healthy" },
				volumes: {
					"workspace-data": "/workspace",
					"workspace-tools": "/home/node",
				},
			},
			server: {
				bundleImage: "nod-server",
				networks: ["backend", "control", "outbound"],
				dependsOn: {
					postgres: "healthy",
					browser: "healthy",
					runtime: "started",
					workspace: "started",
				},
				volumes: {
					"server-data": "/var/lib/nod",
					"workspace-data": "/var/lib/nod/workspaces",
				},
				healthcheck: "node /app/healthcheck.mjs",
			},
			https: {
				profile: "https",
				image:
					"caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f",
				networks: ["outbound"],
				dependsOn: { server: "healthy" },
				volumes: { "https-data": "/data", "https-config": "/config" },
				healthcheck: "GET http://127.0.0.1:2019/config/",
			},
		},
	} as const;
}

export type MissingNodHostCapability =
	| (typeof requiredCapabilities)[number]
	| (typeof platforms)[NodBundleArchitecture]
	| "single-native-platform"
	| "sha256sum-or-shasum";

export function missingNodHostCapabilities(
	available: ReadonlySet<string>,
	bundleArchitecture: NodBundleArchitecture,
): readonly MissingNodHostCapability[] {
	const missing: MissingNodHostCapability[] = requiredCapabilities.filter(
		(capability) => !available.has(capability),
	);
	const nativePlatform = platforms[bundleArchitecture];
	if (!available.has(nativePlatform)) {
		missing.push(nativePlatform);
	} else if (
		Object.values(platforms).some(
			(platform) => platform !== nativePlatform && available.has(platform),
		)
	) {
		missing.push("single-native-platform");
	}
	if (!checksumTools.some((tool) => available.has(tool))) {
		missing.push("sha256sum-or-shasum");
	}
	return missing;
}
