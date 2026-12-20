import { createClient, respond } from "provider-sdk";

export const scripted = {
	fetch: async () => respond("{}"),
};
export const named = {
	fetch: async () => {
		createClient({ endpoint: "http://127.0.0.1:6420" });
		return new Response("{}");
	},
};
