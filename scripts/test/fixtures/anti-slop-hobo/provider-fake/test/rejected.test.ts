import { vi } from "vitest";

interface WidgetAnswer {
	readonly status: number;
	readonly body: string;
}

type WidgetTransport = (url: string) => Promise<WidgetAnswer>;

export const listing: typeof fetch = async (input) =>
	String(input).endsWith("/api/v1/widgets")
		? new Response('{"widgets":[]}', { status: 200 })
		: new Response("", { status: 404 });

export const reading: WidgetTransport = async (url) => ({
	status: url.includes(`/api/v1/widgets/${"41"}`) ? 200 : 404,
	body: "{}",
});

vi.stubGlobal("fetch", async (input: string) =>
	input === "https://widgets.example/api/v1/widgets"
		? new Response("[]")
		: new Response("", { status: 404 }),
);

export class FakeWidgets {
	readonly http: WidgetTransport = async (url) => this.answer(url);

	private answer(url: string): WidgetAnswer {
		return { status: url.startsWith("/api/v1/widgets") ? 200 : 404, body: "" };
	}
}

export async function serve(request: Request): Promise<Response> {
	return new URL(request.url).pathname === "/api/v1/widgets"
		? new Response("[]")
		: new Response("", { status: 404 });
}
