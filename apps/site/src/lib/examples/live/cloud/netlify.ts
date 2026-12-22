import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "./contract.js";

const api = "https://api.netlify.com/api/v1";
const identifier = /^[a-z0-9_-]{1,128}$/iu;
const siteName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export async function readReply(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing response.");
	let bytes = 0;
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const part = await reader.read();
		if (part.done) break;
		bytes += part.value.byteLength;
		if (bytes > 256 * 1024) {
			await reader.cancel();
			throw new Error("Response too large.");
		}
		text += decoder.decode(part.value, { stream: true });
	}
	const json = parseJsonTree(text + decoder.decode());
	if (!isJsonObject(json)) throw new Error("Invalid response.");
	return json;
}

export function siteFiles(input: CloudSource, provider: string) {
	if (!/^\s*(?:<!doctype html>|<html[\s>])/iu.test(input.source))
		throw new Error(
			`${provider} accepts only a standalone HTML page for this demo.`,
		);
	const files = Object.entries({ ...input.files, "index.html": input.source });
	const size = files.reduce(
		(total, [, text]) => total + new TextEncoder().encode(text).length,
		0,
	);
	if (size > 2_097_152)
		throw new Error("This page exceeds the demo’s 2 MB limit.");
	return files;
}

async function sha1(bytes: Uint8Array<ArrayBuffer>) {
	const digest = await crypto.subtle.digest("SHA-1", bytes);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export async function deployNetlify(
	input: CloudSource,
	fetcher: typeof fetch = fetch,
	account?: string,
): Promise<CloudReceipt> {
	requireConsent(input);
	const files = await Promise.all(
		siteFiles(input, "Netlify").map(async ([path, text]) => {
			const bytes = new TextEncoder().encode(text);
			return { path, bytes, hash: await sha1(bytes) };
		}),
	);
	const deadline = AbortSignal.timeout(90_000);
	let status = 0;
	async function send(path: string, init: RequestInit) {
		const requestHeaders = new Headers(init.headers);
		if (account) requestHeaders.set("authorization", `Bearer ${account}`);
		else {
			requestHeaders.set("Referer", "https://app.netlify.com");
			requestHeaders.set("User-Agent", "HoBo Examples");
		}
		const response = await fetcher(api + path, {
			...init,
			headers: requestHeaders,
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			referrerPolicy: "strict-origin",
			signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
		});
		if (response.status === 404 && init.method === "GET") return response;
		if (!response.ok) {
			status = response.status;
			await response.body?.cancel();
			throw new Error("Request declined.");
		}
		return response;
	}
	const headers = { "content-type": "application/json" };
	let receipt: CloudReceipt | undefined;
	let creating = false;
	try {
		const digests = Object.fromEntries(
			files.map((file) => [file.path, file.hash]),
		);
		const post = async (path: string, body?: JsonObject) =>
			readReply(
				await send(path, {
					method: "POST",
					headers,
					body: body ? JSON.stringify(body) : null,
				}),
			);
		let token = account ?? "";
		if (!account) {
			const drop = await post("/drop/token");
			if (
				!isJsonString(drop.token) ||
				!/^[\x21-\x7e]{1,4096}$/u.test(drop.token)
			)
				throw new Error("Missing authorization.");
			token = drop.token;
		}
		creating = true;
		const started = Date.now();
		let site: JsonObject;
		if (account) {
			const created = await post("/sites", {});
			if (
				!isJsonString(created.id) ||
				!identifier.test(created.id) ||
				!isJsonString(created.name) ||
				!siteName.test(created.name)
			)
				throw new Error("Invalid site.");
			receipt = {
				claimUrl: `https://app.netlify.com/projects/${created.name}`,
				expirySource: "account",
			};
			const deploy = await post(`/sites/${created.id}/deploys`, {
				files: digests,
			});
			site = {
				id: created.id,
				subdomain: created.name,
				deploy_id: deploy.id ?? null,
				required: deploy.required ?? null,
			};
		} else
			site = await post("/drop", {
				files: digests,
				token,
				created_via: "hobo",
			});
		const { subdomain, id, deploy_id: deploymentId, required } = site;
		if (!isJsonString(subdomain) || !siteName.test(subdomain)) {
			throw new Error("Invalid site name.");
		}
		receipt ??= {
			claimUrl: `https://app.netlify.com/drop/${subdomain}#drop_token=${encodeURIComponent(token)}`,
			expiresAt: new Date(started + 3_600_000).toISOString(),
			expirySource: "estimate",
		};
		if (
			!isJsonString(id) ||
			!identifier.test(id) ||
			!isJsonString(deploymentId) ||
			!identifier.test(deploymentId) ||
			!isJsonArray(required) ||
			required.some((hash) => !files.some((file) => file.hash === hash))
		) {
			throw new Error("Unexpected upload request.");
		}
		receipt.deploymentId = deploymentId;
		for (const { path, bytes, hash } of files) {
			if (!required.includes(hash)) continue;
			const upload = await send(`/deploys/${deploymentId}/files/${path}`, {
				method: "PUT",
				headers: {
					"content-type": "application/octet-stream",
					authorization: `Bearer ${token}`,
				},
				body: bytes,
			});
			await upload.body?.cancel();
		}
		const url = `https://${subdomain}.netlify.app`;
		for (let poll = 0; !deadline.aborted; poll++) {
			if (poll) await new Promise((resolve) => setTimeout(resolve, 1000));
			const response = await send(`/sites/${id}/deploys/${deploymentId}`, {
				method: "GET",
			});
			if (response.status === 404) {
				await response.body?.cancel();
				if (poll < 5) continue;
				break;
			}
			const deploy = await readReply(response);
			if (
				deploy.id !== deploymentId ||
				deploy.site_id !== id ||
				deploy.state === "error"
			)
				break;
			if (deploy.state === "ready") {
				const reported = deploy.ssl_url ?? deploy.url;
				if (
					reported != null &&
					(!isJsonString(reported) ||
						reported.replace(/^http:/u, "https:").replace(/\/$/u, "") !== url)
				)
					break;
				return { ...receipt, url };
			}
		}
		throw new Error("Readiness unconfirmed.");
	} catch {
		if (receipt)
			return {
				...receipt,
				error:
					"Netlify created your site, but the upload is unconfirmed. Open it on Netlify to inspect the deployment.",
			};
		if (status === 429)
			throw new Error("Netlify’s deployment limit was reached. Try later.");
		if (account)
			throw new Error(
				status === 401 || status === 403
					? "Netlify did not accept this access token. Check it and try again."
					: "Netlify did not confirm a new site. Check your account before retrying.",
			);
		throw new Error(
			creating
				? "Netlify did not return a usable claim link. A site may have been created."
				: "Netlify did not authorize an anonymous deployment. Check your connection or add an access token.",
		);
	}
}
