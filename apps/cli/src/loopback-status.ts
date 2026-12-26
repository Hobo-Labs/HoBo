import { request } from "node:http";

export function loopbackStatus(url: string, host = new URL(url).host) {
	return new Promise<number>((resolve, reject) => {
		const sent = request(
			url,
			{
				agent: false,
				headers: { host },
				signal: AbortSignal.timeout(3000),
			},
			(response) => {
				response.on("error", () => undefined);
				response.destroy();
				resolve(response.statusCode ?? 0);
			},
		);
		sent.on("error", reject);
		sent.end();
	});
}
