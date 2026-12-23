import type { HttpResponse } from "@hobo-labs/core";

const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

export function componentResponse(
	{ status, headers }: HttpResponse,
	body: BodyInit,
): Response {
	return new Response(NULL_BODY_STATUSES.has(status) ? null : body, {
		status,
		headers: headers.map(([name, value]): [string, string] => [name, value]),
	});
}
