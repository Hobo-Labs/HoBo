import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parseDocument } from "yaml";
import { checkDeployment } from "../scripts/check-deployment.js";

async function shipped() {
	const root = new URL("../deploy/", import.meta.url);
	const [compose, kubernetes, dockerfile] = await Promise.all(
		["compose.yml", "kubernetes.yaml", "Dockerfile"].map((name) =>
			readFile(new URL(name, root), "utf8"),
		),
	);
	if (
		compose === undefined ||
		kubernetes === undefined ||
		dockerfile === undefined
	)
		throw new Error("missing deployment fixture");
	return { compose, kubernetes, dockerfile };
}

describe("deployable relay partition", () => {
	it("parses the shipped manifests and checks storage, secrets, probes and process ownership together", async () => {
		const files = await shipped();
		expect(() => checkDeployment(files)).not.toThrow();
	});

	it.each([
		{
			name: "multiple SQLite writers",
			path: ["services", "relay", "deploy", "replicas"],
			value: 2,
			error: /one SQLite writer/,
		},
		{
			name: "root relay",
			path: ["services", "relay", "user"],
			value: "0:0",
			error: /nonroot readonly/,
		},
		{
			name: "public plaintext listener",
			path: ["services", "relay", "ports"],
			value: ["0.0.0.0:8787:8787"],
			error: /loopback proxy/,
		},
		{
			name: "ephemeral ledger",
			path: ["services", "relay", "command", 7],
			value: "/tmp/relay.sqlite",
			error: /persistent SQLite/,
		},
		{
			name: "ephemeral HoBo home",
			path: ["services", "relay", "command", 9],
			value: "/tmp/hobo",
			error: /persistent HoBo home/,
		},
		{
			name: "relay started without the owner store host",
			path: ["services", "relay", "entrypoint"],
			value: ["node", "dist/main.js"],
			error: /hobo ci serve/,
		},
		{
			name: "mounted App key file",
			path: ["services", "relay", "environment", "HOBO_CI_GITHUB_APP_KEY_FILE"],
			value: "/run/secrets/github-app-key.pem",
			error: /no credential setting HOBO_CI_GITHUB_APP_KEY_FILE/,
		},
		{
			name: "mounted webhook secret file",
			path: ["services", "relay", "environment", "HOBO_CI_WEBHOOK_SECRET_FILE"],
			value: "/run/secrets/webhook-secret",
			error: /no credential setting HOBO_CI_WEBHOOK_SECRET_FILE/,
		},
		{
			name: "plaintext webhook secret",
			path: ["services", "relay", "environment", "HOBO_CI_WEBHOOK_SECRET"],
			value: "local-negative-control",
			error: /no credential setting HOBO_CI_WEBHOOK_SECRET/,
		},
		{
			name: "App id that bypasses the owner store",
			path: ["services", "relay", "environment", "HOBO_CI_GITHUB_APP_ID"],
			value: "12345",
			error: /no credential setting HOBO_CI_GITHUB_APP_ID/,
		},
		{
			name: "secret file mount",
			path: ["secrets"],
			value: { "github-app-key": { file: "/srv/hobo-ci/private-key.pem" } },
			error: /no mounted credential files/,
		},
	])(
		"refuses compose $name before deployment",
		async ({ path, value, error }) => {
			const files = await shipped();
			const document = parseDocument(files.compose);
			document.setIn(path, value);
			expect(() =>
				checkDeployment({ ...files, compose: document.toString() }),
			).toThrow(error);
		},
	);

	it.each([
		{
			name: "overlapping rolling update",
			path: ["spec", "strategy", "type"],
			value: "RollingUpdate",
			error: /Recreate/,
		},
		{
			name: "ephemeral ledger path",
			path: ["spec", "template", "spec", "containers", 0, "args", 7],
			value: "/tmp/relay.sqlite",
			error: /pod ledger/,
		},
		{
			name: "relay started without the owner store host",
			path: ["spec", "template", "spec", "containers", 0, "command"],
			value: ["node", "dist/main.js"],
			error: /hobo ci serve/,
		},
		{
			name: "ephemeral HoBo home",
			path: [
				"spec",
				"template",
				"spec",
				"containers",
				0,
				"volumeMounts",
				1,
				"mountPath",
			],
			value: "/tmp/hobo",
			error: /HoBo home on the persistent claim/,
		},
		{
			name: "projected App key secret",
			path: ["spec", "template", "spec", "volumes", 1],
			value: {
				name: "config",
				secret: {
					secretName: "hobo-ci-secrets",
					defaultMode: 288,
					items: [{ key: "private-key.pem", path: "github-app-key.pem" }],
				},
			},
			error: /no credential reaches the pod/,
		},
		{
			name: "App key file setting",
			path: ["spec", "template", "spec", "containers", 0, "env", 0],
			value: {
				name: "HOBO_CI_GITHUB_APP_KEY_FILE",
				value: "/run/secrets/github-app-key.pem",
			},
			error: /no credential reaches the pod/,
		},
		{
			name: "cluster token exposure",
			path: ["spec", "template", "spec", "automountServiceAccountToken"],
			value: true,
			error: /no cluster token/,
		},
		{
			name: "unwritable PVC ownership",
			path: ["spec", "template", "spec", "securityContext", "fsGroup"],
			value: 0,
			error: /volume ownership/,
		},
		{
			name: "readiness that ignores draining",
			path: [
				"spec",
				"template",
				"spec",
				"containers",
				0,
				"readinessProbe",
				"httpGet",
				"path",
			],
			value: "/healthz",
			error: /separate readiness/,
		},
		{
			name: "writable root filesystem",
			path: [
				"spec",
				"template",
				"spec",
				"containers",
				0,
				"securityContext",
				"readOnlyRootFilesystem",
			],
			value: false,
			error: /capability confinement/,
		},
	])(
		"refuses Kubernetes $name before deployment",
		async ({ path, value, error }) => {
			const files = await shipped();
			const documents = parseAllDocuments(files.kubernetes);
			const deployment = documents.find(
				(document) => document.get("kind") === "Deployment",
			);
			if (!deployment) throw new Error("missing deployment fixture");
			deployment.setIn(path, value);
			expect(() =>
				checkDeployment({
					...files,
					kubernetes: documents
						.map((document) => document.toString())
						.join("\n---\n"),
				}),
			).toThrow(error);
		},
	);

	it.each([
		'ENTRYPOINT ["node", "--use-env-proxy", "dist/main.js"]',
		'ENTRYPOINT ["sh", "-c", "node dist/ops.js"]',
	])(
		"rejects a package image entrypoint other than relay operations: %s",
		async (entrypoint) => {
			const files = await shipped();
			const dockerfile = files.dockerfile.replace(
				/^ENTRYPOINT .+$/m,
				entrypoint,
			);
			expect(() => checkDeployment({ ...files, dockerfile })).toThrow(
				/relay itself runs under hobo ci serve/,
			);
		},
	);

	it("rejects a Docker socket hidden in a long-form bind mount", async () => {
		const files = await shipped();
		const document = parseDocument(files.compose);
		document.addIn(["services", "relay", "volumes"], {
			type: "bind",
			source: "/var/run/docker.sock",
			target: "/run/docker.sock",
			read_only: true,
		});
		expect(() =>
			checkDeployment({ ...files, compose: document.toString() }),
		).toThrow(/no host Docker socket/);
	});
});
