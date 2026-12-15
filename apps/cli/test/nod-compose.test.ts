import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { nodCompose } from "../src/nod-compose.js";

const runtime = `node:24.21.0-bookworm-slim@sha256:${"0".repeat(64)}`;
const source = `name: nod-server
services:
  server:
    build:
      context: ../..
      dockerfile: deployment/self-host/Dockerfile
    image: nod-server:\${NOD_IMAGE_TAG:-local}
    env_file: \${NOD_ENV_FILE:-.env}
    environment:
      NODE_ENV: production
      NOD_ENVIRONMENT: production
      PORT: \${PORT:-4310}
      NOD_PUBLIC_URL: \${NOD_PUBLIC_URL:-http://localhost:\${PORT:-4310}}
      NOD_AUTH_TOKEN: \${NOD_AUTH_TOKEN:?Run sh setup.sh first}
      NOD_VAULT_KEY: \${NOD_VAULT_KEY:?Run sh setup.sh first}
      DATABASE_URL: \${DATABASE_URL:-postgresql://nod:\${NOD_POSTGRES_PASSWORD:?Run sh setup.sh first}@postgres:5432/nod}
      WORKSPACE_CONTAINER: nod-workspace-\${COMPOSE_PROJECT_NAME:-nod-server}
      BROWSER_CONTAINER: nod-browser-\${COMPOSE_PROJECT_NAME:-nod-server}
    ports:
      - '\${NOD_BIND_ADDRESS:-127.0.0.1}:\${PORT:-4310}:\${PORT:-4310}'
    volumes:
      - server-data:/var/lib/nod
    mem_limit: \${NOD_SERVER_MEMORY:-2g}
    networks: [backend, control, outbound]
    depends_on:
      postgres:
        condition: service_healthy
  postgres:
    environment:
      POSTGRES_PASSWORD: \${NOD_POSTGRES_PASSWORD:?Run sh setup.sh first}
  runtime:
    image: ${runtime}
    environment:
      WORKSPACE_CONTAINER: nod-workspace-\${COMPOSE_PROJECT_NAME:-nod-server}
      BROWSER_CONTAINER: nod-browser-\${COMPOSE_PROJECT_NAME:-nod-server}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
  browser:
    build:
      context: ../..
      dockerfile: Dockerfile.browser
    image: nod-browser:\${NOD_IMAGE_TAG:-local}
    container_name: nod-browser-\${COMPOSE_PROJECT_NAME:-nod-server}
    mem_limit: \${NOD_BROWSER_MEMORY:-3g}
  workspace:
    build:
      context: ../..
      dockerfile: Dockerfile.workspace
    image: nod-workspace:\${NOD_IMAGE_TAG:-local}
    container_name: nod-workspace-\${COMPOSE_PROJECT_NAME:-nod-server}
    mem_limit: \${NOD_WORKSPACE_MEMORY:-2g}
    network_mode: service:workspace-network
  workspace-network:
    image: nod-workspace:\${NOD_IMAGE_TAG:-local}
    pull_policy: never
    dns: [1.1.1.1, 8.8.8.8]
  https:
    ports:
      - '443:443'
networks:
  backend:
    internal: true
  control:
    internal: true
  outbound:
  browser:
  workspace:
volumes:
  server-data:
  https-data:
  https-config:
`;

const input = {
	source,
	project: "hobo-nod-0123456789abcdef",
	images: {
		server: `sha256:${"1".repeat(64)}`,
		browser: `sha256:${"2".repeat(64)}`,
		workspace: `sha256:${"3".repeat(64)}`,
	},
	secrets: {
		auth: "4".repeat(64),
		postgres: "5".repeat(64),
		vault: Buffer.alloc(32, 255).toString("base64"),
	},
	notice: '/home/test/trial "owner" #1.md',
};
const model = {
	path: "/models/test: 1.gguf",
	alias: "Qwen3.5-2B",
	image: `ghcr.io/ggml-org/llama.cpp@sha256:${"6".repeat(64)}`,
};

it("keeps only the local Nod web port and leaves provider setup to the owner", () => {
	const compose = nodCompose(input);
	expect(compose).not.toMatch(
		/\$|build:|env_file:|https|443:443|inference|ingress|LLM_PROVIDER/u,
	);
	expect(compose).toContain("networks: [backend, control, outbound]");
	expect(compose).toContain("dns: [1.1.1.1, 8.8.8.8]");
	expect(compose).toContain("NOD_PUBLIC_URL: http://127.0.0.1:4310");
	expect(compose).toContain("'127.0.0.1:4310:4310'");
	expect(compose).toContain(`NOD_AUTH_TOKEN: "${input.secrets.auth}"`);
	expect(compose).toContain(`NOD_VAULT_KEY: "${input.secrets.vault}"`);
	expect(compose).toContain(`POSTGRES_PASSWORD: "${input.secrets.postgres}"`);
	expect(compose).toContain(
		`postgresql://nod:${input.secrets.postgres}@postgres:5432/nod`,
	);
	expect(compose).toContain(`image: ${input.images.server}`);
	expect(compose).toContain(`image: ${input.images.browser}`);
	expect(compose.split(`image: ${input.images.workspace}`)).toHaveLength(3);
	expect(compose.split(input.project)).toHaveLength(8);
	expect(compose).toContain(JSON.stringify(input.notice));
	expect(compose).toContain('NOD_ANALYTICS_ENABLED: "false"');
	expect(compose).toContain('NOD_FEEDBACK_ENABLED: "false"');
	expect(compose).toContain('NOD_ONBOARDING_EMAIL_URL: ""');
	expect(compose).toContain('NOD_TRACES_URL: ""');
	expect(compose).toContain('NOD_TRACES_TOKEN: ""');
	expect(compose).toContain('OTEL_EXPORTER_OTLP_ENDPOINT: ""');
});

it("isolates local inference and publishes only the unprivileged TCP relay", () => {
	const compose = nodCompose({ ...input, model });
	const ingress = compose.slice(
		compose.indexOf("\n  ingress:\n"),
		compose.indexOf("\n  inference:\n"),
	);
	expect(compose.match(/ports:/gu)).toHaveLength(1);
	expect(compose).not.toContain("dns:");
	expect(ingress).toContain("'127.0.0.1:4310:4310'");
	expect(ingress).toContain(`image: ${runtime}`);
	expect(ingress).toContain("server:\n        condition: service_healthy");
	expect(ingress).not.toMatch(
		/environment:|volumes:|docker.sock|backend|control|local-model/u,
	);
	expect(ingress).toContain("networks: [entry, outbound]");
	expect(compose.match(/outbound/gu)).toHaveLength(2);
	expect(compose).toContain("networks: [backend, control, local-model, entry]");
	expect(compose).toContain("networks: [local-model]");
	for (const network of ["entry", "local-model", "browser", "workspace"]) {
		expect(compose).toContain(`  ${network}:\n    internal: true`);
	}
	expect(compose).toContain("inference:\n        condition: service_healthy");
	expect(compose).toContain(
		"OPENAI_COMPATIBLE_BASE_URL: http://model-api:18114/v1",
	);
	expect(compose).toContain(`LLM_MODEL: "${model.alias}"`);
	expect(compose).toContain(`image: ${model.image}`);
	expect(compose).toContain(
		JSON.stringify({
			type: "bind",
			source: model.path,
			target: "/model.gguf",
			read_only: true,
			bind: { create_host_path: false },
		}),
	);
});

it("rejects interpolation, unsafe mounts, mutable images and template drift without printing credentials", () => {
	for (const path of [
		"relative.gguf",
		"/tmp/../sock",
		"/tmp/${UNTRUSTED}",
		"/tmp/\n  volumes:",
	]) {
		expect(() => nodCompose({ ...input, model: { ...model, path } })).toThrow(
			/local file path/u,
		);
		expect(() => nodCompose({ ...input, notice: path })).toThrow(
			/local file path/u,
		);
	}
	expect(() =>
		nodCompose({
			...input,
			images: { ...input.images, workspace: "nod:latest" },
		}),
	).toThrow(/immutable/u);
	expect(() =>
		nodCompose({
			...input,
			model: { ...model, image: "ghcr.io/ggml-org/llama.cpp:latest" },
		}),
	).toThrow(/pinned/u);
	expect(() =>
		nodCompose({ ...input, model: { ...model, alias: "--host" } }),
	).toThrow(/alias/u);
	expect(() =>
		nodCompose({ ...input, secrets: { ...input.secrets, vault: "value" } }),
	).toThrow(/^Nod needs a valid project and owner credentials\.$/u);
	for (const drift of [
		source.replace("NOD_ENV_FILE", "OTHER_FILE"),
		`${source}  https:\n`,
		`${source}  \${OTHER}:\n`,
	]) {
		expect(() => nodCompose({ ...input, source: drift })).toThrow(
			/^The Nod Compose template does not match the verified release\.$/u,
		);
	}
});

it("uses the compact firewall only for the network service and rejects mutable references", () => {
	const firewall = `sha256:${"f".repeat(64)}`;
	const compact = nodCompose({ ...input, firewall });
	expect(compact).toContain(`  workspace-network:\n    image: ${firewall}`);
	expect(compact.split(input.images.workspace)).toHaveLength(2);
	expect(() =>
		nodCompose({ ...input, firewall: "workspace:latest" }),
	).toThrow();
});
