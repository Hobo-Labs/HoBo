import type { HttpTransport } from "./support/transport.ts";
import { fetch as stubbed } from "./support/worker.ts";

const fetch = (url: string) => Promise.resolve(new Response(url));

export const local = {
	fetch: (input: string) => fetch(input),
};
export const renamed: HttpTransport = (call) => stubbed(call.url);
export const parameter = {
	transport: (fetch: (url: string) => Promise<Response>) => fetch("/"),
};
