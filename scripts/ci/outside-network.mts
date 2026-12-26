import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { BlockList, isIP, Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const LOG_PARAMETER = "log";
const LOCAL_HOST =
	/^(?:localhost|.+\.localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0|::|::ffff:127(?:\.\d{1,3}){3})$/iu;

const DOCKER_BRIDGE = /^(?:docker\d+|br-[\da-f]{12})$/u;

export type Dial = Readonly<{
	host?: string | null | undefined;
	path?: string | null | undefined;
}>;

export type OutsideCall = Readonly<{ host: string; source: string }>;

function onDockerBridge(
	host: string,
	interfaces: ReturnType<typeof networkInterfaces>,
): boolean {
	const family = isIP(host);
	if (family === 0) return false;
	const bridges = new BlockList();
	for (const [name, addresses] of Object.entries(interfaces)) {
		if (!DOCKER_BRIDGE.test(name)) continue;
		for (const { address, cidr, family: kind } of addresses ?? [])
			if (cidr)
				bridges.addSubnet(
					address,
					Number(cidr.split("/")[1]),
					kind === "IPv6" ? "ipv6" : "ipv4",
				);
	}
	return bridges.check(host, family === 6 ? "ipv6" : "ipv4");
}

export function outsideHost(
	dial: Dial,
	interfaces = networkInterfaces(),
): string | undefined {
	if (dial.path) return undefined;
	const host = (dial.host || "localhost")
		.replace(/^\[|\]$/gu, "")
		.replace(/\.$/u, "")
		.toLowerCase();
	return LOCAL_HOST.test(host) || onDockerBridge(host, interfaces)
		? undefined
		: host;
}

export function watchedProcess(
	entry: string | undefined,
	inVitest: boolean,
	root: string,
): boolean {
	if (!entry) return false;
	const path = relative(root, entry);
	if (isAbsolute(path) || path.split(sep)[0] === "..") return false;
	return inVitest || !path.split(sep).includes("node_modules");
}

export function networkProbeOption(log: string): string {
	const probe = new URL(import.meta.url);
	probe.search = "";
	probe.searchParams.set(LOG_PARAMETER, log);
	return `--import=${probe.href}`;
}

export function undeclaredCalls(
	log: string,
	declared: readonly string[],
): OutsideCall[] {
	if (!existsSync(log)) return [];
	const lines = new Set(readFileSync(log, "utf8").split("\n").filter(Boolean));
	return [...lines]
		.sort()
		.map((line) => {
			const [host = "", source = ""] = line.split("\t");
			return { host, source };
		})
		.filter(({ host }) => !declared.includes(host));
}

function dialOf(args: Parameters<Socket["connect"]>): Dial {
	const [target, host] = [args].flat(2) as readonly (Dial | string | number)[];
	if (Object(target) === target) return target as Dial;
	return Number.isNaN(Number(target))
		? { path: String(target) }
		: { host: Object(host) === host ? undefined : (host as string) };
}

declare global {
	var __vitest_worker__: Readonly<{ filepath?: string }> | undefined;
}

function observe(log: string): void {
	const root = fileURLToPath(new URL("../../", import.meta.url));
	Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
		apply(target, socket, args) {
			const host = outsideHost(dialOf(args as Parameters<Socket["connect"]>));
			const entry = process.argv[1];
			if (host && watchedProcess(entry, Boolean(process.env.VITEST), root))
				appendFileSync(
					log,
					`${host}\t${relative(root, globalThis.__vitest_worker__?.filepath ?? entry ?? "")}\n`,
				);
			return target.apply(socket, args as Parameters<Socket["connect"]>);
		},
	});
}

const probeLog = new URL(import.meta.url).searchParams.get(LOG_PARAMETER);
if (probeLog) observe(probeLog);
