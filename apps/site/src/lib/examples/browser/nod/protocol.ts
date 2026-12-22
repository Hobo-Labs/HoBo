export type ProxyRequest = {
	method: string;
	path: string;
	headers: [string, string][];
	body: ArrayBuffer | null;
};

export type ProxyReply =
	| { type: "head"; status: number; headers: [string, string][] }
	| { type: "chunk"; bytes: Uint8Array }
	| { type: "end" }
	| { type: "error"; message: string };

export const portRequest = "hobo-nod-port";
export const portOffer = "hobo-nod-offer";

const forwarded = new Set([
	"accept",
	"accept-language",
	"cache-control",
	"content-type",
	"if-match",
	"if-modified-since",
	"if-none-match",
	"last-event-id",
	"range",
]);

export function forwardedHeaders(
	headers: Headers,
	sameOrigin: boolean,
	navigate: boolean,
): [string, string][] {
	const result: [string, string][] = [];
	headers.forEach((value, name) => {
		if (forwarded.has(name)) result.push([name, value]);
	});
	if (sameOrigin) result.push(["x-hobo-same-origin", "1"]);
	if (navigate) result.push(["x-hobo-navigate", "1"]);
	return result;
}
