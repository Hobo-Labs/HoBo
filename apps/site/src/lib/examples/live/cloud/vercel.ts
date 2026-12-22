import {
	isJsonArray,
	isJsonString,
	type JsonObject,
} from "../../../json-inspect.js";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "./contract.js";
import { readReply, siteFiles } from "./netlify.js";

const api = "https://api.vercel.com/v13/deployments";
const failed = new Set(["ERROR", "BLOCKED", "CANCELED"]);

function dashboard({ inspectorUrl }: JsonObject) {
	try {
		if (isJsonString(inspectorUrl)) {
			const url = new URL(inspectorUrl);
			if (url.origin === "https://vercel.com") return url.href;
		}
	} catch {}
	return "https://vercel.com/dashboard";
}

export async function deployVercel(
	input: CloudSource,
	token: string,
	fetcher: typeof fetch = fetch,
): Promise<CloudReceipt> {
	requireConsent(input);
	const files = siteFiles(input, "Vercel").map(([file, data]) => ({
		file,
		data,
		encoding: "utf-8",
	}));
	const deadline = AbortSignal.timeout(120_000);
	const send = (url: string, init: RequestInit) =>
		fetcher(url, {
			...init,
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.any([deadline, AbortSignal.timeout(20_000)]),
		});
	const name = `hobo-${crypto.randomUUID().slice(0, 13)}`;
	const response = await send(`${api}?skipAutoDetectionConfirmation=1`, {
		method: "POST",
		body: JSON.stringify({
			name,
			files,
			projectSettings: { framework: null },
			target: "production",
		}),
	}).catch(() => {
		throw new Error(
			"Vercel did not confirm the deployment. Check your account before retrying.",
		);
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(
			response.status === 401 || response.status === 403
				? "Vercel did not accept this access token. Check it and try again."
				: response.status === 429
					? "Vercel’s deployment limit was reached. Try later."
					: `Vercel declined this deployment (HTTP ${response.status}).`,
		);
	}
	let receipt: CloudReceipt = {
		claimUrl: "https://vercel.com/dashboard",
		expirySource: "account",
	};
	try {
		let deployment = await readReply(response);
		const { id } = deployment;
		receipt = { ...receipt, claimUrl: dashboard(deployment) };
		if (!isJsonString(id) || !/^[a-z0-9_-]{1,128}$/iu.test(id))
			throw new Error("Invalid deployment.");
		receipt.deploymentId = id;
		const host = `${name}.vercel.app`;
		while (!deadline.aborted) {
			const { alias, readyState } = deployment;
			if (isJsonString(readyState) && failed.has(readyState)) break;
			if (readyState === "READY" && isJsonArray(alias) && alias.includes(host))
				return { ...receipt, url: `https://${host}` };
			await new Promise((resolve) => setTimeout(resolve, 1000));
			const poll = await send(`${api}/${id}`, { method: "GET" });
			if (!poll.ok) {
				await poll.body?.cancel();
				throw new Error("Status unavailable.");
			}
			deployment = await readReply(poll);
		}
	} catch {}
	return {
		...receipt,
		error:
			"Vercel received your app but didn’t confirm it is live. Open Vercel to inspect the deployment.",
	};
}
