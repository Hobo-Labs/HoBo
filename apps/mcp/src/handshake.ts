export const HOBO_MCP_PROTOCOL_VERSION = "2025-11-25";
export const HOBO_MCP_SERVER_NAME = "hobo-mcp";
export const HOBO_MCP_SERVER_VERSION = "0.0.1";
export const HOBO_MCP_HANDSHAKE = "HOBO_MCP_HANDSHAKE";
export const OPENSESAME_CREDENTIALS = "opensesame";

export function initializeResult(
	requested: string | undefined,
	withSession: boolean,
) {
	const result = {
		protocolVersion:
			requested === "2025-06-18" ? requested : HOBO_MCP_PROTOCOL_VERSION,
		capabilities: withSession
			? { tools: { listChanged: true }, resources: {} }
			: { tools: {} },
		serverInfo: {
			name: HOBO_MCP_SERVER_NAME,
			version: HOBO_MCP_SERVER_VERSION,
		},
	};
	if (!withSession) return result;
	return {
		...result,
		instructions:
			"On initial connection, identify the requested operation and its target. Tool discovery needs no store or provider sign-in. Use only capabilities offered by the host for this task. Get the owner's permission to inspect a connection, verify the account and target, then confirm the intended use. Respect a refusal. When the owner requests store setup or an operation needs the owner store, begin HoBo's private owner setup with choose_secret_store using the project directory as cwd. It reuses a valid session or asks the owner privately to sign in. Continue store operations only on established. Keep store settings, connection references and credentials out of chat and agent-visible tool arguments.",
	};
}
