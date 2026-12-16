import { connect, createServer } from "node:net";

const relay = createServer({ allowHalfOpen: true }, (client) => {
	const upstream = connect({ host: "server", port: 4311, allowHalfOpen: true });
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
relay.listen(4311, "0.0.0.0");
