import { createServer } from "node:http";

export const page = createServer((_request, response) => {
	response.end("ok");
});
page.listen(0, "127.0.0.1");

export const relay = createServer();
relay.on("request", (_request, response) => {
	response.end("ok");
});
relay.listen({ host: "localhost", port: 0 });
