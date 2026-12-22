import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	parseJsonObject,
} from "@hobo/core/json";
import { ingressPort, type NodMachine } from "./guest.js";

async function call(
	vm: Pick<NodMachine, "fetch">,
	method: string,
	path: string,
	body?: string,
) {
	const response = await vm.fetch(
		`http://127.0.0.1:${ingressPort}/api/models${path}`,
		{
			method,
			headers: {
				"content-type": "application/json",
				"x-hobo-same-origin": "1",
			},
			body: body ?? (method === "GET" ? undefined : "{}"),
		},
	);
	const text = await response.text();
	if (!response.ok) throw new Error("Nod could not switch models.");
	return parseJsonObject(text);
}

function endpoint(view: Awaited<ReturnType<typeof call>>) {
	const { connections } = view;
	const found = (isJsonArray(connections) ? connections : []).find(
		(item) => isJsonObject(item) && item.provider === "compatible",
	);
	if (!isJsonObject(found) || !isJsonString(found.id))
		throw new Error("Nod could not find its models.");
	return {
		id: found.id,
		models: isJsonArray(found.models) ? found.models : [],
	};
}

export async function selectModel(
	vm: Pick<NodMachine, "fetch">,
	modelId: string,
	refresh = true,
) {
	const view = await call(vm, "GET", "");
	const { id, models: listed } = endpoint(view);
	const { selection } = view;
	if (
		!refresh &&
		isJsonObject(selection) &&
		selection.modelId === modelId &&
		listed.some((item) => isJsonObject(item) && item.id === modelId)
	)
		return;
	const { models } = endpoint(
		await call(vm, "POST", `/connections/${id}/refresh`),
	);
	const model = models.find(
		(item) => isJsonObject(item) && item.id === modelId,
	);
	const efforts = isJsonObject(model) ? model.efforts : undefined;
	const effort = isJsonArray(efforts)
		? (efforts.find((item) => item === "off") ?? efforts[0])
		: undefined;
	if (!isJsonString(effort)) throw new Error("Nod does not list this model.");
	await call(
		vm,
		"PUT",
		"/selection",
		JSON.stringify({ connectionId: id, modelId, effort }),
	);
}
