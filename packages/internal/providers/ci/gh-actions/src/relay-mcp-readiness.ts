import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const Status = z.object({
	ready: z.literal(true),
	subscriptions: z.boolean(),
	engines: z.array(z.object({ id: z.string(), ready: z.boolean() })),
});
const Events = z.object({
	events: z.array(z.unknown()).max(1),
	cursor: z.string().min(1),
});

export async function checkRelayMcp(input: {
	origin: string;
	accountBearer?: string;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}) {
	const signal = input.signal
		? AbortSignal.any([input.signal, AbortSignal.timeout(15000)])
		: AbortSignal.timeout(15000);
	const client = new Client({ name: "hobo-ci-readiness", version: "1" });
	let http = 0;
	let session: StreamableHTTPClientTransport | undefined;
	try {
		const url = new URL("/mcp", input.origin);
		if (
			input.origin !== url.origin ||
			(url.protocol !== "https:" && url.hostname !== "127.0.0.1")
		)
			return "invalid-origin";
		const transport = new StreamableHTTPClientTransport(url, {
			fetch: async (target, init) => {
				if (String(target) !== url.href)
					throw new Error("Unexpected relay endpoint");
				const headers = new Headers(init?.headers);
				if (input.accountBearer)
					headers.set("authorization", `Bearer ${input.accountBearer}`);
				const response = await (input.fetch ?? fetch)(target, {
					...init,
					headers,
					redirect: "error",
					signal: init?.signal
						? AbortSignal.any([signal, init.signal])
						: signal,
				});
				if (!response.ok && init?.method === "POST") http = response.status;
				return response;
			},
		});
		signal.throwIfAborted();
		session = transport;
		const connection: Omit<StreamableHTTPClientTransport, "sessionId"> =
			transport;
		await client.connect(connection, { signal });
		const server = client.getServerVersion()?.name;
		if (server === "hobo-ci-relay-setup") return "setup";
		if (server !== "hobo-ci-relay") return "unexpected-server";
		if (!input.accountBearer) return "authentication-required";
		const { tools } = await client.listTools({}, { signal });
		for (const name of ["get_relay_status", "list_events"]) {
			if (
				!tools.some(
					(tool) =>
						tool.name === name && tool.annotations?.readOnlyHint === true,
				)
			)
				return "missing-read-tools";
		}
		const read = async (
			name: string,
			args: Record<string, string | number>,
		) => {
			const result = await client.callTool(
				{ name, arguments: args },
				undefined,
				{ signal },
			);
			return result.isError ? undefined : result.structuredContent;
		};
		const status = Status.safeParse(await read("get_relay_status", {}));
		if (
			!status.success ||
			!status.data.engines.some(
				(engine) => engine.ready && engine.id === "gh-actions",
			)
		)
			return "not-ready";
		const first = Events.safeParse(await read("list_events", { limit: 1 }));
		if (
			!first.success ||
			!Events.safeParse(
				await read("list_events", { limit: 1, cursor: first.data.cursor }),
			).success
		)
			return "events-unavailable";

		return status.data.subscriptions ? "ready-streaming" : "ready-stateless";
	} catch {
		if (signal.aborted) return input.signal?.aborted ? "cancelled" : "timeout";
		if (http === 401)
			return input.accountBearer
				? "invalid-credentials"
				: "authentication-required";
		if (http === 403) return "forbidden";
		if (http === 404) return "missing-mount";
		if (http === 503) return "unconfigured";
		return "unavailable";
	} finally {
		if (session?.sessionId)
			await session.terminateSession().catch(() => undefined);
		await client.close().catch(() => undefined);
	}
}
