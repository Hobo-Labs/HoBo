import {
	isJsonArray,
	isJsonObject,
	type JsonObject,
	parseJsonTree,
} from "../../json-inspect.js";
import { type Deployment, deploymentActions } from "./actions.js";
import type { CloudReceipt, CloudSource } from "./cloud/contract.js";
import { deployNetlify } from "./cloud/netlify.js";
import { deployVercel } from "./cloud/vercel.js";
import { directRecords } from "./direct-records.js";
import { parseDeployment } from "./record.js";
import type { Provider } from "./types.js";

const records = new Map<string, Deployment>();

function restore() {
	const saved = parseJsonTree(sessionStorage.getItem(directRecords) ?? "[]");
	if (!isJsonArray(saved)) return;
	for (const item of saved) {
		const record = parseDeployment(item);
		if (record) records.set(record.copy.id, record);
	}
}
try {
	restore();
} catch {}

function save() {
	try {
		sessionStorage.setItem(
			directRecords,
			JSON.stringify(
				Array.from(records.values(), ({ copy, claim }) => ({
					copy,
					claim,
					token: "",
				})),
			),
		);
	} catch {}
}

function publish(
	input: CloudSource & { provider: Provider },
	token: string,
): Promise<CloudReceipt> {
	if (input.provider === "netlify")
		return deployNetlify(input, fetch, token || undefined);
	if (input.provider === "vercel" && token) return deployVercel(input, token);
	throw new Error("Set up this provider before deploying.");
}

export async function direct(
	path: string,
	body: JsonObject,
	token = "",
): Promise<JsonObject> {
	const act = deploymentActions(
		records,
		(input) => publish(input, token),
		fetch,
		async ({ copy }) => copy.url !== undefined,
	);
	const response = await act(path, body);
	save();
	const value = parseJsonTree(await response.text());
	if (!isJsonObject(value)) throw new Error("Invalid deployment record.");
	return value;
}
