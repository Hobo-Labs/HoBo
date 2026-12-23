import {
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "../../../json-inspect.js";
import { returnChannel } from "../return-channel.js";

const site = "https://openrouter.ai";
const waitMs = 600_000;

function text(bytes: Uint8Array) {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
}
const random = () => text(crypto.getRandomValues(new Uint8Array(32)));

function returned(state: string, signal: AbortSignal) {
	return new Promise<string>((resolve, reject) => {
		const channel = new BroadcastChannel(returnChannel(state));
		const stop = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
		stop.addEventListener(
			"abort",
			() => {
				channel.close();
				reject(new Error("Sign-in expired. Try again."));
			},
			{ once: true },
		);
		channel.onmessage = ({ data }: MessageEvent<JsonValue>) => {
			if (!isJsonObject(data) || !isJsonString(data.code)) return;
			channel.postMessage({ done: true });
			channel.close();
			resolve(data.code);
		};
	});
}

export async function signIn(base: string, signal: AbortSignal) {
	const tab = window.open("about:blank", "_blank");
	if (!tab) throw new Error("Allow a new OpenRouter tab, then try again.");
	tab.opener = null;
	const verifier = random();
	const state = random();
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(verifier),
	);
	const url = new URL("/auth", site);
	url.search = new URLSearchParams({
		callback_url: new URL(`${base}openrouter/`, location.href).href,
		code_challenge: text(new Uint8Array(digest)),
		code_challenge_method: "S256",
		key_label: "HoBo examples",
		expiration: "1-day",
		state,
	}).toString();
	const code = returned(state, signal);
	tab.location.replace(url);
	const response = await fetch(new URL("/api/v1/auth/keys", site), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			code: await code,
			code_verifier: verifier,
			code_challenge_method: "S256",
		}),
		credentials: "omit",
		referrerPolicy: "no-referrer",
		redirect: "error",
		signal,
	});
	const body: JsonValue = await response.json().catch(() => null);
	if (!response.ok || !isJsonObject(body) || !isJsonString(body.key))
		throw new Error("OpenRouter didn’t confirm the sign-in. Try again.");
	return body.key;
}
