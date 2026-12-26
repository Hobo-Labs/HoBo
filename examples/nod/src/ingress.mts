import { request } from "node:http";
import { connect, createServer } from "node:net";

export const nodPort = 4312;

export function createIngress(host = "server", port = nodPort) {
	const relay = createServer({ allowHalfOpen: true }, (client) => {
		const upstream = connect({ host, port, allowHalfOpen: true });
		const close = () => {
			client.destroy();
			upstream.destroy();
		};
		for (const socket of [client, upstream]) {
			socket.on("error", close);
			socket.on("close", close);
			socket.setTimeout(1_800_000, close);
		}
		client.pipe(upstream).pipe(client);
	});
	relay.maxConnections = 256;
	return relay;
}

export function askNod(
	path: string,
	{
		port = nodPort,
		origin = `http://127.0.0.1:${port}`,
		headers = {},
		waitMs = 4000,
	}: {
		readonly port?: number | undefined;
		readonly origin?: string | undefined;
		readonly headers?: Readonly<Record<string, string>>;
		readonly waitMs?: number;
	} = {},
) {
	return new Promise<{ status: number; type: string | undefined }>(
		(resolve, reject) => {
			const sent = request(
				{
					host: "127.0.0.1",
					port,
					path,
					agent: false,
					headers: { ...headers, host: new URL(origin).host },
					signal: AbortSignal.timeout(waitMs),
				},
				(response) => {
					response.on("error", () => undefined);
					response.destroy();
					resolve({
						status: response.statusCode ?? 0,
						type: response.headers["content-type"]?.split(";")[0],
					});
				},
			);
			sent.on("error", reject);
			sent.end();
		},
	);
}

export async function ready(port = nodPort, origin?: string) {
	const { status, type } = await askNod("/api/session", {
		port,
		origin,
		headers: { accept: "application/json" },
	});
	return status === 401 && type === "application/json";
}

if (import.meta.main) {
	if (process.argv[2] === "--check")
		process.exitCode = (await ready(nodPort, process.env.NOD_PUBLIC_URL))
			? 0
			: 1;
	else createIngress().listen(nodPort, "0.0.0.0");
}
