import { request } from "node:https";
import { text } from "node:stream/consumers";

export function localWebFunctionRequest(endpoint: URL) {
	if (
		endpoint.protocol !== "https:" ||
		!endpoint.hostname.endsWith(".localhost") ||
		!endpoint.port
	)
		return undefined;
	const origin = endpoint.origin;
	let authority: Promise<string> | undefined;
	return async (target: URL, method: "GET" | "HEAD") => {
		if (target.origin !== origin || target.username || target.password)
			throw new Error(
				"The local invocation must address the deployed endpoint",
			);
		authority ??= fetch(`http://127.0.0.1:${endpoint.port}/_floci/tls/ca`, {
			redirect: "error",
			signal: AbortSignal.timeout(5000),
		}).then((response) => {
			if (!response.ok)
				throw new Error(
					"The local Lambda emulator did not publish its TLS certificate",
				);
			return response.text();
		});
		const ca = await authority;
		return new Promise<Response>((resolve, reject) => {
			const invocation = request(
				{
					hostname: "127.0.0.1",
					port: target.port,
					servername: target.hostname,
					ca,
					method,
					path: target.pathname + target.search,
					headers: { host: target.host },
					signal: AbortSignal.timeout(180_000),
				},
				(response) => {
					const status = response.statusCode ?? 502;
					text(response)
						.then(
							(body) =>
								new Response(
									method === "HEAD" || [204, 205, 304].includes(status)
										? null
										: body,
									{
										status,
										headers: {
											"content-type":
												response.headers["content-type"] ?? "text/plain",
										},
									},
								),
						)
						.then(resolve, reject);
				},
			);
			invocation.on("error", reject);
			invocation.end();
		});
	};
}
