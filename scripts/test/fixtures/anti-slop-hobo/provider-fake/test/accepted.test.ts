type GadgetTransport = (
	url: string,
) => Promise<{ status: number; body: string }>;

export const gadgets: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/gadgets")
		? new Response("[]")
		: new Response("", { status: 404 });

export const hostile: GadgetTransport = async () => ({
	status: 200,
	body: "x".repeat(4096),
});

export const versionOnly: typeof fetch = async (input) =>
	String(input).startsWith("/api/v1")
		? new Response("[]")
		: new Response("", { status: 404 });

export const sprockets: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/sprockets/s1")
		? new Response("{}")
		: new Response("", { status: 404 });

export function widgetsUrl(): string {
	return "/api/v1/widgets";
}

export async function verifyProvider(request: Request): Promise<PactResponse> {
	return new URL(request.url).pathname === "/api/v1/widgets"
		? { status: 200, body: "[]" }
		: { status: 404, body: "" };
}

interface PactResponse {
	readonly status: number;
	readonly body: string;
}
