import { Buffer } from "node:buffer";
import { posix } from "node:path";

import { nodInferenceService } from "./nod-inference.js";

const unexpectedTemplate =
	"The Nod Compose template does not match the verified release.";

function splitOnce(source: string, marker: string) {
	const index = source.indexOf(marker);
	if (index < 0 || index !== source.lastIndexOf(marker)) {
		throw new Error(unexpectedTemplate);
	}
	return [source.slice(0, index), source.slice(index + marker.length)] as const;
}

function readOnlyFile(source: string, target: string) {
	if (
		!posix.isAbsolute(source) ||
		source.endsWith("/") ||
		posix.normalize(source) !== source ||
		/[$\\\p{Cc}\p{Zl}\p{Zp}]/u.test(source)
	) {
		throw new Error("Nod needs an absolute, unambiguous local file path.");
	}
	return JSON.stringify({
		type: "bind",
		source,
		target,
		read_only: true,
		bind: { create_host_path: false },
	});
}

const loopback = "    ports:\n      - '127.0.0.1:4310:4310'\n";

function runtimeImage(services: string) {
	const image =
		/\n {2}runtime:\n {4}image: (node:24\.[0-9]+\.[0-9]+-bookworm-slim@sha256:[0-9a-f]{64})\n/u
			.exec(services)
			?.at(1);
	if (!image) throw new Error(unexpectedTemplate);
	return image;
}
function ingress(image: string) {
	return `  ingress:
    image: ${image}
    pull_policy: never
    command:
      - node
      - -e
      - |
        const net = require("node:net");
        const relay = net.createServer({allowHalfOpen:true}, client => {
          const upstream = net.connect({host:"server", port:4310, allowHalfOpen:true});
          const close = () => { client.destroy(); upstream.destroy(); };
          for (const socket of [client, upstream]) {
            socket.on("error", close);
            socket.on("close", close);
            socket.setTimeout(1800000, close);
          }
          client.pipe(upstream).pipe(client);
        });
        relay.maxConnections = 256;
        relay.listen(4310, "0.0.0.0");
${loopback}    user: "1000:1000"
    init: true
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    read_only: true
    pids_limit: 64
    mem_limit: 128m
    networks: [entry, outbound]
    depends_on:
      server:
        condition: service_healthy
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - |
          require("node:http").get("http://127.0.0.1:4310/api/session", response => {
            response.resume();
            process.exit(response.statusCode === 401 ? 0 : 1);
          }).on("error", () => process.exit(1));
      interval: 5s
      timeout: 4s
      retries: 6
`;
}

function inference(
	model: NonNullable<Parameters<typeof nodCompose>[0]["model"]>,
) {
	if (
		!/^ghcr\.io\/ggml-org\/llama\.cpp@sha256:[0-9a-f]{64}$/u.test(
			model.image,
		) ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(model.alias)
	) {
		throw new Error("Nod needs a pinned inference image and a model alias.");
	}
	const alias = JSON.stringify(model.alias);
	return `  inference:
    image: ${model.image}
    pull_policy: never
    command: [
      "--model", "/model.gguf", "--alias", ${alias},
      "--host", "0.0.0.0", "--port", "18114", "--no-ui", "--no-slots",
      "--cors-origins", "localhost", "--jinja", "--reasoning", "on",
      "--reasoning-format", "deepseek", "--reasoning-budget", "256",
      "--ctx-size", "64000", "--parallel", "1", "--threads", "3",
      "--threads-batch", "3", "--threads-http", "2", "--cache-ram", "1024",
      "--ctx-checkpoints", "6", "--flash-attn", "on", "--cache-type-k", "q8_0",
      "--cache-type-v", "q8_0", "--temp", "0.6", "--seed", "42",
      "--top-k", "20", "--top-p", "0.95", "--min-p", "0"
    ]
    volumes:
      - ${readOnlyFile(model.path, "/model.gguf")}
    init: true
    restart: unless-stopped
    user: "1000:1000"
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    pids_limit: 80
    mem_limit: 5g
    cpus: 3
    networks: [local-model]
    healthcheck:
      test: [CMD, curl, -fsS, --max-time, "5", http://127.0.0.1:18114/health]
      start_period: 60s
      interval: 15s
      timeout: 6s
      retries: 8
`;
}

export function nodCompose(input: {
	source: string;
	project: string;
	firewall?: string;
	images: Record<"server" | "browser" | "workspace", string>;
	secrets: { auth: string; vault: string; postgres: string };
	model?: { path: string; image: string; alias: string };
	notice: string;
}): string {
	const { source, project, images, secrets, model, notice } = input;
	const { auth, vault, postgres } = secrets;
	const key = Buffer.from(vault, "base64");
	if (
		!/^hobo-nod-[0-9a-f]{16}$/u.test(project) ||
		!/^[0-9a-f]{64}$/u.test(auth) ||
		!/^[0-9a-f]{64}$/u.test(postgres) ||
		key.length !== 32 ||
		key.toString("base64") !== vault
	) {
		throw new Error("Nod needs a valid project and owner credentials.");
	}

	const [services, https] = splitOnce(source, "\n  https:\n");
	const [, resources] = splitOnce(https, "\nnetworks:\n");
	let yaml = `${services}\nnetworks:\n${resources}`;
	function substitute(marker: string, value: string, expected = 1) {
		const parts = yaml.split(marker);
		if (parts.length !== expected + 1) throw new Error(unexpectedTemplate);
		yaml = parts.join(value);
	}

	substitute("name: nod-server\n", `name: ${project}\n`);
	substitute("  https-data:\n  https-config:\n", "");
	substitute("    env_file: ${NOD_ENV_FILE:-.env}\n", "");
	substitute("${COMPOSE_PROJECT_NAME:-nod-server}", project, 6);
	for (const service of ["server", "browser", "workspace"] as const) {
		const id = images[service];
		if (!/^sha256:[0-9a-f]{64}$/u.test(id)) {
			throw new Error("Nod needs immutable local image IDs.");
		}
		const file =
			service === "server"
				? "deployment/self-host/Dockerfile"
				: `Dockerfile.${service}`;
		substitute(
			`    build:\n      context: ../..\n      dockerfile: ${file}\n`,
			"    pull_policy: never\n",
		);
		substitute(
			`image: nod-${service}:\${NOD_IMAGE_TAG:-local}`,
			`image: ${id}`,
			service === "workspace" ? 2 : 1,
		);
	}
	if (input.firewall !== undefined) {
		if (!/^sha256:[a-f0-9]{64}$/u.test(input.firewall))
			throw new Error(unexpectedTemplate);
		substitute(
			`  workspace-network:\n    image: ${images.workspace}`,
			`  workspace-network:\n    image: ${input.firewall}`,
		);
	}
	substitute("${NOD_SERVER_MEMORY:-2g}", "2g");
	substitute("${NOD_BROWSER_MEMORY:-3g}", "3g");
	substitute("${NOD_WORKSPACE_MEMORY:-2g}", "2g");
	substitute(
		"${NOD_PUBLIC_URL:-http://localhost:${PORT:-4310}}",
		"http://127.0.0.1:4310",
	);
	substitute(
		"    ports:\n      - '${NOD_BIND_ADDRESS:-127.0.0.1}:${PORT:-4310}:${PORT:-4310}'\n",
		model ? "" : loopback,
	);
	substitute("${PORT:-4310}", '"4310"');
	substitute("${NOD_AUTH_TOKEN:?Run sh setup.sh first}", JSON.stringify(auth));
	substitute("${NOD_VAULT_KEY:?Run sh setup.sh first}", JSON.stringify(vault));
	substitute(
		"${DATABASE_URL:-postgresql://nod:${NOD_POSTGRES_PASSWORD:?Run sh setup.sh first}@postgres:5432/nod}",
		`postgresql://nod:${postgres}@postgres:5432/nod`,
	);
	substitute(
		"${NOD_POSTGRES_PASSWORD:?Run sh setup.sh first}",
		JSON.stringify(postgres),
	);
	substitute(
		"      - server-data:/var/lib/nod",
		`      - ${readOnlyFile(notice, "/app/owner.md")}
      - server-data:/var/lib/nod`,
	);
	substitute(
		"      NODE_ENV: production",
		`      NODE_ENV: production
      NOD_PRIVACY_NOTICE_FILE: /app/owner.md
      NOD_ANALYTICS_ENABLED: "false"
      NOD_FEEDBACK_ENABLED: "false"
      NOD_ONBOARDING_EMAIL_URL: ""
      NOD_TRACES_URL: ""
      NOD_TRACES_TOKEN: ""
      OTEL_EXPORTER_OTLP_ENDPOINT: ""`,
	);
	if (model) {
		substitute("    dns: [1.1.1.1, 8.8.8.8]\n", "");
		substitute(
			"      NOD_ENVIRONMENT: production",
			`      NOD_ENVIRONMENT: production
      LLM_PROVIDER: compatible
      LLM_MODEL: ${JSON.stringify(model.alias)}
      OPENAI_COMPATIBLE_BASE_URL: http://model-api:18114/v1
      OPENAI_COMPATIBLE_API_KEY: ""`,
		);
		substitute(
			"networks: [backend, control, outbound]",
			"networks: [backend, control, local-model, entry]",
		);
		substitute(
			"    depends_on:\n      postgres:",
			`    depends_on:
      model-api:
        condition: service_healthy
      postgres:`,
		);
		substitute(
			"  outbound:\n  browser:\n  workspace:\n",
			`  outbound:
  entry:
    internal: true
  local-model:
    internal: true
  browser:
    internal: true
  workspace:
    internal: true
`,
		);
		substitute(
			"\nnetworks:\n",
			`\n${ingress(runtimeImage(services))}\n${inference(model)}\n${nodInferenceService(runtimeImage(services))}\nnetworks:\n`,
		);
	}
	if (yaml.includes("$")) throw new Error(unexpectedTemplate);
	return yaml;
}
