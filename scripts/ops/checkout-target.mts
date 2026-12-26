import { createServer } from "node:http";
import process from "node:process";
import { guardLoopbackRequests } from "#hobo/core/loopback";
import { checkoutApplication } from "#hobo/example-try-site/checkout/application";

const checkout = checkoutApplication.entrypoint("web")?.();
const version = process.argv[2];
if (!checkout || !version || !process.send)
	throw new Error("Start a checkout target from the cutover rehearsal");

const notify = (message: Readonly<Record<string, number>>) =>
	new Promise<void>((resolve) => process.send?.(message, () => resolve()));

const server = createServer(
	guardLoopbackRequests(async (req, res) => {
		const method = req.method ?? "GET";
		if (method === "GET") await notify({ served: 1 });
		const response = checkout(
			new Request(new URL(req.url ?? "/", "http://checkout.invalid"), {
				method,
			}),
			version,
		);
		res.writeHead(response.status, Object.fromEntries(response.headers));
		res.end(await response.text());
	}),
);
process.once("disconnect", () => process.exit());
server.listen(0, "127.0.0.1", () => {
	const address = server.address();
	if (address instanceof Object) void notify({ port: address.port });
});
