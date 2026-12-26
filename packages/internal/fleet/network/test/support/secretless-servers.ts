import { once } from "node:events";
import {
	type AddressInfo,
	connect,
	createServer,
	type Server,
	type Socket,
} from "node:net";

export async function listening(server: Server): Promise<number> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
}

export async function unusedPort(): Promise<number> {
	const server = createServer();
	const port = await listening(server);
	server.close();
	await once(server, "close");
	return port;
}

export async function dialEndpoint(endpoint: string): Promise<Socket> {
	const socket = connect({
		host: "127.0.0.1",
		port: Number(endpoint.split(":").at(-1)),
		allowHalfOpen: true,
	});
	await once(socket, "connect");
	return socket;
}
