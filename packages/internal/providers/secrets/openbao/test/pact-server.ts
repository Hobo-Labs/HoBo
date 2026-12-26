import type { FetchLike } from "@hobo/identity-core";
import pact from "../contracts/pacts/openbao-secrets-boundary.pact.json" with {
	type: "json",
};

export const [offlineAccess, ...serverExchanges] = pact.interactions;

export function recordedServer(origin: string) {
	const sent: (typeof pact.interactions)[number]["request"][] = [];
	const answerInOrder: FetchLike = async (url, init) => {
		const answer = serverExchanges[sent.length]?.response;
		if (answer === undefined) throw new Error(`unrecorded request: ${url}`);
		sent.push({
			method: init?.method ?? "GET",
			path: url.slice(origin.length),
			headers: Object.fromEntries(new Headers(init?.headers)),
			...(init?.body === undefined
				? undefined
				: { body: JSON.parse(init.body) }),
		});
		return new Response(JSON.stringify(answer.body), answer);
	};
	return { sent, answerInOrder };
}
