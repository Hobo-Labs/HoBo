import { createRoot } from "react-dom/client";
import { ConnectHint, HoboApp } from "./app.js";
import { type ObservationWatcher, SERVERS } from "./connector.js";

type ListedServers = Readonly<{
	servers: readonly Readonly<{
		server: string;
		tools: readonly Readonly<{ name: string }>[];
	}>[];
}>;

type McpNamespace = ObservationWatcher &
	Readonly<{ listTools(): Promise<ListedServers> }>;

declare global {
	interface Window {
		claude?: Readonly<{ use(name: "mcp"): Promise<McpNamespace | null> }>;
	}
}

const host = document.getElementById("root");
if (host) {
	const root = createRoot(host);
	root.render(<p data-slot="source-line">Looking for a HoBo server</p>);
	const mcp = (await window.claude?.use("mcp")) ?? null;
	if (mcp === null) root.render(<ConnectHint />);
	else {
		const listed = await mcp
			.listTools()
			.catch((): ListedServers => ({ servers: [] }));
		const servedTools = listed.servers
			.filter((entry) => SERVERS.some((server) => server === entry.server))
			.flatMap((entry) => entry.tools.map((tool) => tool.name));
		root.render(<HoboApp mcp={mcp} servedTools={servedTools} />);
	}
}
