import http from "node:http";

import type { Run } from "./host.mts";

const names = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"] as const;

export type ProxyVariables = Readonly<Record<string, string>>;

function proxyUrl(name: string, value: string) {
	const url = URL.parse(value);
	if (!url?.hostname || !/^https?:$/u.test(url.protocol))
		throw new Error(
			`Set ${name} to an http:// or https:// proxy address, or unset it.`,
		);
	return url;
}

export function proxySettings(
	environment: Readonly<Record<string, string | undefined>>,
) {
	const variables: Record<string, string> = {};
	let loopback = false;
	let proxied = false;
	for (const name of names) {
		const value = environment[name.toLowerCase()] || environment[name];
		if (!value) continue;
		if (name !== "NO_PROXY") {
			const { hostname } = proxyUrl(name, value);
			proxied = true;
			loopback ||= /^(?:localhost|127\.[\d.]+|\[::1\])$/u.test(hostname);
		}
		variables[name] = value;
		variables[name.toLowerCase()] = value;
	}
	const buildOptions = proxied
		? [
				...Object.keys(variables).flatMap((name) => ["--build-arg", name]),
				...(loopback ? ["--network=host"] : []),
			]
		: [];
	return { variables, proxied, buildOptions };
}

export function useProxy(variables: ProxyVariables) {
	if (!("setGlobalProxyFromEnv" in http))
		throw new Error(
			"Downloading through a proxy needs Node 24.14 or newer. Update Node and retry.",
		);
	http.setGlobalProxyFromEnv(variables);
}

export async function warnWithoutDaemonProxy(run: Run) {
	const configured = await run(
		"docker",
		"info",
		"--format",
		"{{.HTTPProxy}}{{.HTTPSProxy}}",
	);
	if (!configured)
		console.log(
			"Your shell uses a proxy and the Docker daemon does not. Docker downloads base images with the daemon’s settings. If a download fails, set the proxy for the daemon and restart it.",
		);
}
