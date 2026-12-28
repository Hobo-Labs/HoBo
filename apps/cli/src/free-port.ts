import { createServer } from "node:net";
import { isJsonNumber, isJsonObject } from "./json.js";

export async function freePort(host: string): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, host, resolve);
	});
	const address = server.address();
	if (!address || !isJsonObject(address) || !isJsonNumber(address.port))
		throw new Error("failed to allocate port");
	const port = address.port;
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
	return port;
}
