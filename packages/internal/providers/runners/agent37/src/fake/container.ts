import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GenericContainer, Wait } from "testcontainers";
import {
	createAgent37FakeServer,
	generateAgent37TestApiKey,
} from "./server.js";

const containerPort = 4180;
const containerRoot = "/opt/agent37-fake";
export const PINNED_FAKE_AGENT37_IMAGE =
	"node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";
const containerEntry = `const modulePath = "./server.mts";
const { createAgent37FakeServer } = await import(modulePath);
const apiKey = process.env.AGENT37_FAKE_API_KEY;
if (!apiKey) throw new Error("AGENT37_FAKE_API_KEY is required");
const port = Number(process.env.AGENT37_FAKE_PORT ?? "4180");
const fake = await createAgent37FakeServer({ apiKey, host: "0.0.0.0", port });
console.log("agent37 fake listening");
`;

export type FakeAgent37StartOptions = {
	readonly requireContainer?: boolean;
	readonly allowInProcessFallback?: boolean;
	readonly apiKey?: string;
};

export type StartedFakeAgent37 = {
	readonly mode: "container" | "in-process";
	readonly baseUrl: string;
	readonly apiKey: string;
	close(): Promise<void>;
};

export function dockerAvailable(): boolean {
	if (process.env.HOBO_FUZZ_DOCKER === "0") return false;
	if (!existsSync("/var/run/docker.sock")) return false;
	return spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
}

export function fakeAgent37ContainerFiles(): readonly {
	readonly content: string;
	readonly path: string;
}[] {
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
	const serverSource = readFileSync(
		new URL(`./server.${extension}`, import.meta.url),
		"utf8",
	);
	const { resolve } = createRequire(import.meta.url);
	const coreModules = [
		...serverSource.matchAll(/from "@hobo\/core\/([a-z-]+)"/gu),
	].flatMap(([, name]) => (name === undefined ? [] : [name]));
	return [
		{ content: serverSource, path: "server.mts" },
		{ content: containerEntry, path: "entry.mjs" },
		{
			content: JSON.stringify({
				name: "@hobo/core",
				type: "module",
				exports: { "./*": "./*.js" },
			}),
			path: "node_modules/@hobo/core/package.json",
		},
		...coreModules.map((name) => ({
			content: readFileSync(resolve(`@hobo/core/${name}`), "utf8"),
			path: `node_modules/@hobo/core/${name}.js`,
		})),
	];
}

async function startContainer(apiKey: string): Promise<StartedFakeAgent37> {
	const container = await new GenericContainer(PINNED_FAKE_AGENT37_IMAGE)
		.withEnvironment({
			AGENT37_FAKE_PORT: String(containerPort),
			AGENT37_FAKE_API_KEY: apiKey,
		})
		.withCopyContentToContainer(
			fakeAgent37ContainerFiles().map(({ content, path }) => ({
				content,
				target: `${containerRoot}/${path}`,
			})),
		)
		.withCommand(["node", `${containerRoot}/entry.mjs`])
		.withExposedPorts(containerPort)
		.withWaitStrategy(Wait.forLogMessage("agent37 fake listening", 1))
		.start();
	return {
		mode: "container",
		baseUrl: `http://${container.getHost()}:${container.getMappedPort(containerPort)}`,
		apiKey,
		async close() {
			await container.stop();
		},
	};
}

export async function startFakeAgent37Server(
	options: FakeAgent37StartOptions = {},
): Promise<StartedFakeAgent37> {
	const apiKey = options.apiKey ?? generateAgent37TestApiKey();
	if (dockerAvailable()) return startContainer(apiKey);
	if (options.requireContainer === true) {
		throw new Error(
			"startFakeAgent37Server: this docker-required test needs a Docker engine",
		);
	}
	if (options.allowInProcessFallback !== true) {
		throw new Error(
			"startFakeAgent37Server: Docker is unavailable; set allowInProcessFallback: true explicitly",
		);
	}
	const fake = await createAgent37FakeServer({ apiKey });
	return {
		mode: "in-process",
		baseUrl: fake.baseUrl,
		apiKey,
		close: fake.close,
	};
}
