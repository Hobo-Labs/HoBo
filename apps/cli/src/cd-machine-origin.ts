import { once } from "node:events";
import { createServer } from "node:http";
import { basename, extname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { readEnvironment } from "@hobo/core/input";
import { checkPortNumber } from "@hobo/core/input-schemas";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import { applicationFileName } from "./cd-application.js";
import {
	approvedInstallation,
	type Enrollment,
	verifyMachineBinding,
} from "./cd-machine-enrollment.js";
import {
	checkMachineRoot,
	intact,
	machineOwner,
	type Pointer,
	readInstalledFile,
	readState,
} from "./cd-machine-files.js";
import { BUILD_HEADER } from "./cd-machine-service.js";
import { readProductionFile } from "./cd-production-authority.js";
import { isJsonString } from "./json.js";
import { assetType } from "./static-site.js";

export function machineOriginPort(
	env: Readonly<Record<string, string | undefined>>,
) {
	const name = "HOBO_CD_MACHINE_ORIGIN_PORT";
	const port = readEnvironment(env, name, checkPortNumber, "number");
	if (port.kind === "missing") return;
	if (
		port.kind !== "present" ||
		port.value <= 0 ||
		String(port.value) !== env[name]
	)
		throw new Error("Invalid machine origin port.");
	return port.value;
}

function requestedPath(url: string) {
	const path = url.split("?", 1)[0];
	if (!path?.startsWith("/") || /%2f/iu.test(path)) return;
	if (path === "/") return "index.html";
	try {
		return applicationFileName.safeParse(decodeURIComponent(path.slice(1)))
			.data;
	} catch {
		return;
	}
}

function publicType(path: string, grant: string) {
	const name = basename(path).toLowerCase();
	if (name === "active.json" || name === basename(grant).toLowerCase()) return;
	switch (extname(name)) {
		case ".json":
			return "application/json";
		case ".bin":
			return "application/octet-stream";
		default:
			return assetType(path);
	}
}

async function verifyOrigin(
	member: Enrollment,
	active: Pointer,
	installation: ReturnType<typeof approvedInstallation>,
	now: () => number,
) {
	const files = new Map<string, Uint8Array>();
	await intact(member.root, active, files);
	const { spec } = installation;
	const entry = files.get(spec.entry);
	if (!entry) throw new Error("Missing static entry.");
	await verifyMachineBinding(
		member,
		installation,
		{ spec, entry, files },
		now(),
	);
}

function reader(member: Enrollment, now: () => number) {
	const { root, tenant, camp, bindle, file } = member;
	const owner = machineOwner(tenant, camp.campId, bindle);
	const statePath = join(root, "active.json");
	let verified: string | undefined;
	let checking: Promise<void> | undefined;
	return async (path: string) => {
		await checkMachineRoot(root);
		const state = await readState(statePath, owner);
		const { active } = state;
		if (
			!active?.files ||
			!state.installed?.includes(active.build) ||
			!/^[1-9]/u.test(state.fence) ||
			state.recovery !== undefined
		)
			throw new Error("Unavailable static installation.");
		const content = await readProductionFile(file);
		const approved = approvedInstallation(
			member,
			content.toString("utf8"),
			active.build,
		);
		const directory = join(root, active.build.slice(7));
		if (
			approved.spec.kind !== "static" ||
			active.entry !== join(directory, approved.spec.entry) ||
			!isDeepStrictEqual(
				active.files,
				approved.files.map((f) => ({ ...f, executable: false })),
			) ||
			active.files.some((f) => !publicType(f.path, file))
		)
			throw new Error("Invalid static installation.");
		const health = path === "healthz";
		const requested = active.files.find((f) => f.path === path);
		if (!health && !requested) return;
		const key = `${active.build}:${sha256Digest(content)}`;
		if (verified !== key || health) {
			verified = undefined;
			checking ??= verifyOrigin(member, active, approved, now)
				.then(() => {
					verified = key;
				})
				.finally(() => {
					checking = undefined;
				});
			await checking;
			if (verified !== key) throw new Error("Installation changed.");
		}
		const bytes = requested
			? await readInstalledFile(directory, requested, requested.size)
			: Buffer.alloc(0);
		if (
			!(await readProductionFile(file)).equals(content) ||
			!isDeepStrictEqual(state, await readState(statePath, owner))
		)
			throw new Error("Installation changed.");
		return { build: active.build, bytes };
	};
}

export async function startMachineOrigin(
	member: Enrollment,
	port: number,
	signal: AbortSignal,
	now: () => number,
) {
	signal.throwIfAborted();
	const read = reader(member, now);
	const host = "127.0.0.1";
	const server = createServer(
		{ headersTimeout: 5000, requestTimeout: 10000 },
		guardLoopbackRequests(async (req, res) => {
			res.setHeader("cache-control", "no-store");
			res.setHeader("x-content-type-options", "nosniff");
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405, { allow: "GET, HEAD" }).end();
				return;
			}
			const path = requestedPath(req.url ?? "");
			if (!path) {
				res.writeHead(404).end();
				return;
			}
			try {
				const result = await read(path);
				if (!result) {
					res.writeHead(404).end();
					return;
				}
				signal.throwIfAborted();
				res.writeHead(200, {
					[BUILD_HEADER]: result.build,
					"content-type": publicType(path, member.file) ?? "text/plain",
					"content-length": result.bytes.length,
				});
				res.end(req.method === "HEAD" ? undefined : result.bytes);
			} catch {
				res.writeHead(503).end();
			}
		}),
	);
	server.maxConnections = 16;
	server.maxRequestsPerSocket = 1;
	server.setTimeout(15000);
	server.listen({ host, port, exclusive: true });
	await once(server, "listening");
	let closing: Promise<void> | undefined;
	const close = () => {
		signal.removeEventListener("abort", close);
		closing ??= new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
		return closing;
	};
	signal.addEventListener("abort", close, { once: true });
	const address = server.address();
	if (signal.aborted || !address || isJsonString(address)) {
		await close();
		throw new Error("Machine origin unavailable.");
	}
	return { origin: `http://${host}:${address.port}`, close };
}
