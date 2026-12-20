function pactBackedTransport(): string {
	return "pact";
}

export const world = pactBackedTransport;

export const oversized: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/widgets")
		? new Response("x".repeat(4096))
		: new Response("", { status: 404 });
