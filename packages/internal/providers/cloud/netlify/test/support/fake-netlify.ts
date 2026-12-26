import { createHash } from "node:crypto";
import type { HttpTransport } from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";

export function createFakeNetlify(
	options: {
		lostDeployAck?: boolean;
		owner?: string;
		deletionPending?: boolean;
	} = {},
) {
	const sites = new Map<string, JsonObject>();
	const deploys = new Map<string, JsonObject>();
	const uploaded = new Map<string, Map<string, string>>();
	const calls: { method: string; path: string }[] = [];
	let lost = false;
	const transport: HttpTransport = async (call) => {
		const url = new URL(call.url),
			path = url.pathname.replace("/api/v1", "");
		calls.push({ method: call.method, path });
		if (url.hostname.endsWith(".netlify.app")) {
			const deployId = url.hostname.split(".")[0] ?? "";
			const content = uploaded.get(deployId)?.get(path);
			return {
				status: content === undefined ? 404 : 200,
				headers: {},
				body: content ?? "",
			};
		}
		const body: JsonObject =
			call.headers["content-type"] === "application/octet-stream"
				? {}
				: parseJsonObject(call.body ?? "{}");
		const answer = (
			status: number,
			record: JsonObject | JsonObject[] | null,
		) => ({ status, headers: {}, body: JSON.stringify(record) });
		if (path === "/accounts" && call.method === "GET")
			return answer(200, [{ id: "account", slug: "team" }]);
		if (path === "/team/sites" && call.method === "GET")
			return answer(
				200,
				[...sites.values()].filter(
					(site) => site.name === url.searchParams.get("name"),
				),
			);
		if (path === "/team/sites" && call.method === "POST") {
			const site = {
				id: `site-${sites.size + 1}`,
				name: body.name ?? "",
				account_id: options.owner ?? "account",
			};
			sites.set(site.id, site);
			return answer(201, site);
		}
		const parts = path.split("/").filter(Boolean);
		if (parts[0] === "sites" && parts[2] === "deploys" && call.method === "GET")
			return answer(
				200,
				[...deploys.values()].filter((deploy) => deploy.site_id === parts[1]),
			);
		if (
			parts[0] === "sites" &&
			parts[2] === "deploys" &&
			call.method === "POST"
		) {
			if (!parts[1] || !isJsonObject(body.files)) return answer(400, {});
			const deploy = {
				id: `deploy-${deploys.size + 1}`,
				site_id: parts[1],
				title: url.searchParams.get("title"),
				state: "uploading",
				required: Object.values(body.files),
				manifest: body.files,
				deploy_ssl_url: `https://deploy-${deploys.size + 1}.netlify.app`,
			};
			deploys.set(deploy.id, deploy);
			if (options.lostDeployAck && !lost) {
				lost = true;
				throw new Error("response lost after mutation");
			}
			return answer(200, deploy);
		}
		if (parts[0] === "sites" && parts.length === 2) {
			const site = sites.get(parts[1] ?? "");
			if (!site) return answer(404, {});
			if (call.method === "DELETE") {
				if (!options.deletionPending) {
					sites.delete(parts[1] ?? "");
					for (const [id, deploy] of deploys)
						if (deploy.site_id === parts[1]) deploys.delete(id);
				}
				return answer(204, null);
			}
			return answer(200, site);
		}
		if (parts[0] === "deploys") {
			const deploy = deploys.get(parts[1] ?? "");
			if (!deploy) return answer(404, {});
			if (call.method === "GET") return answer(200, deploy);
			if (call.method === "DELETE") {
				if (!options.deletionPending) deploys.delete(parts[1] ?? "");
				return answer(204, null);
			}
			if (call.method === "PUT" && parts[2] === "files") {
				const path = `/${parts.slice(3).map(decodeURIComponent).join("/")}`,
					hash = createHash("sha1")
						.update(call.body ?? "")
						.digest("hex");
				if (!isJsonObject(deploy.manifest) || deploy.manifest[path] !== hash)
					return answer(400, {});
				const id = String(deploy.id),
					files = uploaded.get(id) ?? new Map<string, string>();
				files.set(path, call.body ?? "");
				uploaded.set(id, files);
				if (!Array.isArray(deploy.required)) throw new Error("invalid fixture");
				const required = deploy.required.filter((value) => value !== hash),
					updated = {
						...deploy,
						required,
						state: required.length ? "uploading" : "ready",
					};
				deploys.set(String(deploy.id), updated);
				return answer(200, { path });
			}
		}
		throw new Error(`unmatched ${call.method} ${path}`);
	};
	return { sites, deploys, calls, transport };
}
