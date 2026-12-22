import { parseJsonTree } from "../../../json-inspect.js";
import type { Deployment } from "../actions.js";
import { parseDeployment } from "../record.js";

const encode = new TextEncoder();
const binary = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function custody(secret: string, scope: string) {
	if (!secret || secret.length < 40)
		throw Error("Receipt encryption is unavailable.");
	const key = await crypto.subtle.importKey(
		"raw",
		await crypto.subtle.digest("SHA-256", encode.encode(secret)),
		"AES-GCM",
		false,
		["encrypt", "decrypt"],
	);
	const params = (iv: Uint8Array<ArrayBuffer>) => ({
		name: "AES-GCM",
		iv,
		additionalData: encode.encode(scope),
	});
	return {
		async seal(record: Deployment) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const data = await crypto.subtle.encrypt(
				params(iv),
				key,
				encode.encode(JSON.stringify(record)),
			);
			return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
		},
		async open(ticket: string): Promise<Deployment | undefined> {
			if (ticket.length > 12288) return;
			try {
				const data = binary(ticket);
				const text = await crypto.subtle.decrypt(
					params(data.slice(0, 12)),
					key,
					data.slice(12),
				);
				return parseDeployment(parseJsonTree(new TextDecoder().decode(text)));
			} catch {
				return;
			}
		},
	};
}
