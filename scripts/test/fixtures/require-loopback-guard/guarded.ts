import { createServer, type RequestListener } from "node:http";
import { createServer as createTcpServer } from "node:net";

function guardLoopbackRequests(handler: RequestListener): RequestListener {
	return handler;
}

function guardLoopbackProxyRequests(handler: RequestListener): RequestListener {
	return handler;
}

export const page = createServer(
	guardLoopbackRequests((_request, response) => {
		response.end("ok");
	}),
);
page.listen(0, "127.0.0.1");

export const proxy = createServer();
proxy.on(
	"request",
	guardLoopbackProxyRequests((_request, response) => {
		response.end("ok");
	}),
);
proxy.listen({ host: "localhost", port: 0 });

export const exposed = createServer((_request, response) => {
	response.end("ok");
});
exposed.listen(0, "0.0.0.0");

export const socket = createTcpServer((connection) => connection.end());
socket.listen(0, "127.0.0.1");
