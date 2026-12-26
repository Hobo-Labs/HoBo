import type { ProtocolPlugin } from "./plugins.js";
import { parseTargetUrl, type TargetAddress, urlHost } from "./session.js";

function parseTcpTarget(targetRef: string): TargetAddress {
	const url = parseTargetUrl(targetRef, ["tcp"]);
	if (
		url.port === "" ||
		url.username !== "" ||
		url.search !== "" ||
		!["", "/"].includes(url.pathname)
	)
		throw new Error("a tcp secretless target must be tcp://host:port");
	return { host: urlHost(url), port: Number(url.port) };
}

export const tcpPlugin: ProtocolPlugin = Object.freeze({
	id: "tcp",
	credential: "none",
	checkTarget: parseTcpTarget,
	openSession: ({ dial, targetRef }) => dial(parseTcpTarget(targetRef)),
});
