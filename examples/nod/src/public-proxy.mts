import { execFile } from "node:child_process";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

import { nodPort } from "./ingress.mts";
import { type ServedAddress, servedAddress } from "./public-address.mts";
import { checkAddress, ownerHeader } from "./public-check.mts";

export const proxyImage =
	"caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f";
const proxyName = "nod-public-address";
const proxyLabel = "io.hobo.nod-public-address";
const settle = 90_000;
const pause = 3000;

type Docker = (...args: readonly string[]) => Promise<string>;

const localDocker: Docker = async (...args) => {
	const { stdout } = await promisify(execFile)("docker", [
		"--host",
		"unix:///var/run/docker.sock",
		...args,
	]);
	return stdout.trim();
};

export function proxyConfiguration(address: ServedAddress, port = nodPort) {
	const authority = address.certificateAuthority;
	return [
		"{",
		"\tadmin off",
		"\tpersist_config off",
		...(authority ? [`\tacme_ca ${authority.directory}`] : []),
		...(authority?.root ? ["\tacme_ca_root /etc/caddy/root.pem"] : []),
		"\tlog default {",
		"\t\texclude http.log http.handlers",
		"\t}",
		"}",
		"",
		`https://${address.host} {`,
		`\theader ${ownerHeader} ${address.proof}`,
		`\treverse_proxy 127.0.0.1:${port} {`,
		"\t\thealth_uri /api/session",
		"\t\thealth_status 401",
		'\t\thealth_body "Enter your server authentication token"',
		"\t\thealth_interval 5s",
		"\t\thealth_timeout 10s",
		"\t\thealth_fails 2",
		"\t\thealth_headers {",
		`\t\t\tHost ${address.host}`,
		"\t\t}",
		"\t}",
		"}",
		"",
	].join("\n");
}

async function removeProxy(docker: Docker, name = proxyName) {
	const [id, label] = (
		await docker(
			"ps",
			"--all",
			"--no-trunc",
			"--filter",
			`name=^/${name}$`,
			"--format",
			`{{.ID}} {{.Label "${proxyLabel}"}}`,
		)
	).split(" ");
	if (!id) return false;
	if (!label)
		throw new Error(
			`A container named ${name} exists that HoBo did not create. Rename or remove it, then retry.`,
		);
	await docker("rm", "--force", id);
	return true;
}

export async function startProxy(
	home: string,
	address: ServedAddress,
	docker: Docker = localDocker,
) {
	await docker("image", "inspect", "--format", "{{.Id}}", proxyImage).catch(
		() => docker("pull", "--quiet", proxyImage),
	);
	const directory = join(home, "local-containers", "nod-public-address");
	await mkdir(directory, { recursive: true });
	await chmod(directory, 0o755);
	const root = address.certificateAuthority?.root;
	for (const [name, text] of [
		["Caddyfile", proxyConfiguration(address)],
		["root.pem", root],
	] as const) {
		const path = join(directory, name);
		await rm(path, { force: true });
		if (text === undefined) continue;
		await writeFile(path, text);
		await chmod(path, 0o644);
	}
	const next = `${proxyName}-next`;
	await removeProxy(docker, next);
	const created = await docker(
		"create",
		"--name",
		next,
		"--label",
		`${proxyLabel}=${address.host}`,
		"--restart",
		"unless-stopped",
		"--network",
		"host",
		"--read-only",
		"--cap-drop",
		"ALL",
		"--cap-add",
		"NET_BIND_SERVICE",
		"--security-opt",
		"no-new-privileges:true",
		"--memory",
		"256m",
		"--pids-limit",
		"128",
		"--log-driver",
		"local",
		"--mount",
		`type=volume,source=${proxyName},target=/data`,
		"--mount",
		`type=bind,source=${directory},target=/etc/caddy,readonly`,
		proxyImage,
	);
	await removeProxy(docker);
	await docker("rename", created, proxyName);
	await docker("start", created);
}

async function untilReady(address: ServedAddress) {
	const giveUpAt = Date.now() + settle;
	for (;;) {
		const seen = await checkAddress(address);
		if (seen.ready || Date.now() > giveUpAt) return seen;
		await sleep(pause);
	}
}

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: { home: { type: "string" } },
	});
	const [command, ...extra] = positionals;
	const home = resolve(
		values.home ?? process.env.HOBO_HOME ?? join(homedir(), ".hobo"),
	);
	if (
		extra.length ||
		!["start", "check", "stop"].includes(command ?? "") ||
		(values.home && !isAbsolute(values.home))
	)
		throw new Error(
			"Use start, check or stop, with --home <absolute HoBo home>.",
		);
	if (command === "stop") {
		console.log(
			(await removeProxy(localDocker))
				? "The public address is closed. Its certificate and Nod's data are kept."
				: "No public address was open.",
		);
		return;
	}
	const address = await servedAddress(home);
	if (!address)
		throw new Error(
			"Nod has no public address. Run prepare.mts with --base-domain first.",
		);
	if (command === "start") await startProxy(home, address);
	const seen =
		command === "start"
			? await untilReady(address)
			: await checkAddress(address);
	if (seen.ready) {
		console.log(`Ready: https://${address.host}`);
		return;
	}
	console.log(`Not ready: https://${address.host}`);
	console.log(seen.reason);
	process.exitCode = 1;
}

if (import.meta.main)
	try {
		await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
