import { isJsonString, type JsonObject } from "../../json-inspect.js";
import { memory } from "../browser/memory.js";
import { openPreview } from "../browser/preview.js";
import type { Task } from "../browser/tasks.js";
import { seal } from "../browser/transfer.js";
import { parseExamplesCatalog } from "../catalog-contract.js";
import {
	createBrowserWitStationHost,
	waitForStation,
} from "../runtime/browser-station.js";
import { formatCopy, post, type Request } from "./client.js";
import { directRecords } from "./direct-records.js";
import {
	type App,
	type Copy,
	expired,
	type Provider,
	type Workload,
} from "./types.js";

type PublishRequest = {
	kind: Workload;
	provider: Provider;
	consent: true;
	seed?: number[];
	snapshot?: string;
	inference?: string;
};

async function loadApp(base: string, binding: "todo" | "hello") {
	const response = await fetch(base + "index.json");
	if (!response.ok) throw new Error("Catalog unavailable.");
	const example = parseExamplesCatalog(await response.json()).find(
		(item) => item.id === (binding === "todo" ? "todo-api" : "hello-world"),
	);
	if (example?.deployKind !== "browser-wit")
		throw new Error("This Bindle is unavailable.");
	return example;
}

export interface OpenedApp {
	detail: string;
	close: () => void;
}

export async function openApp(
	base: string,
	kind: App,
	panel: HTMLElement,
	list: {
		storage: boolean;
		tasks: Task[];
		changed: (tasks: Task[]) => void;
	},
	save: (data: number[]) => void,
): Promise<OpenedApp> {
	panel.hidden = false;
	panel.setAttribute("aria-busy", "true");
	if (kind !== "todo" && kind !== "hello")
		return { detail: "", close: openPreview(panel, base, save) };
	const session = await launchApp(
		base,
		panel,
		await loadApp(base, kind),
		list.storage,
		list.tasks,
		list.changed,
	);
	panel.setAttribute("aria-busy", "false");
	return {
		detail:
			kind === "hello"
				? "Enter a name to try your greeting."
				: session.durable
					? "Your tasks stay here after you close the app."
					: "Temporary list. Deploy it to a cloud to keep it.",
		close: session.close,
	};
}

async function launchApp(
	base: string,
	preview: HTMLElement,
	example: Awaited<ReturnType<typeof loadApp>>,
	persistent: boolean,
	temporary: Task[],
	onChange: (value: Task[]) => void,
) {
	const stationId = crypto.randomUUID();
	const list = example.ui === "todos" ? memory(base) : undefined;
	if (list) {
		await list.open(persistent);
		if (!list.durable) await list.save(temporary);
	}
	const restored = list?.value ?? [];
	const host = await createBrowserWitStationHost(
		{
			assetBaseUrl: `${base}runtime`,
			restored,
			exampleId: example.id,
			title: example.title,
			ui: example.ui,
			stationId,
			targetLabel: "This browser",
			runtime: example.runtime,
		},
		"frame",
	);
	const frame = document.createElement("iframe");
	frame.title = example.title;
	frame.sandbox.add("allow-scripts");
	preview.append(frame);
	try {
		await waitForStation(frame, stationId, host);
		preview.hidden = false;
	} catch {
		host.revoke();
		frame.remove();
		throw new Error("Couldn’t start this app here. Reload to try again.");
	}
	function receive(e: MessageEvent) {
		if (
			!list ||
			e.source !== frame.contentWindow ||
			e.data?.source !== "hobo-tasks" ||
			e.data.stationId !== stationId
		)
			return;
		function reply(detail: string) {
			frame.contentWindow?.postMessage(
				{ stationId, status: "saved", detail },
				"*",
			);
		}
		reply("Saving…");
		void list.save(e.data.tasks).then(
			() => {
				if (!list.durable) onChange(list.value);
				reply(list.durable ? "Saved on this device" : "Temporary list");
			},
			(error) => reply("Not saved. " + error.message),
		);
	}
	window.addEventListener("message", receive);
	return {
		durable: list?.durable ?? false,
		close() {
			window.removeEventListener("message", receive);
			host.revoke();
		},
	};
}

type Direct = typeof import("./direct.js");

export function deployments(panel: HTMLElement, base: string) {
	const records = new Map<string, Copy>();
	const own = new Set<string>();
	let direct: Promise<Direct> | undefined;
	const loadDirect = () => {
		direct ??= import(/* @vite-ignore */ base + "deploy.mjs").catch((error) => {
			direct = undefined;
			throw error;
		});
		return direct;
	};
	async function local<T>(path: string, body: JsonObject = {}, token = "") {
		const client = await loadDirect().catch(() => {
			throw new Error("Couldn’t load the deployer. Check your connection.");
		});
		return (await client.direct(path, body, token)) as T;
	}
	const request: Request = (path, body = {}) =>
		isJsonString(body.id) && own.has(body.id)
			? local(path, body)
			: post(path, body);
	const active = () => Array.from(records.values()).filter((c) => !expired(c));
	function find(kind: string, provider: Provider) {
		return active().find((c) => c.kind === kind && c.provider === provider);
	}
	async function load() {
		const { copies } = await post<{ copies: Copy[] }>("list");
		for (const copy of copies) records.set(copy.id, copy);
	}
	async function restore() {
		try {
			if (!sessionStorage.getItem(directRecords)) return;
		} catch {
			return;
		}
		const { copies } = await local<{ copies: Copy[] }>("list");
		for (const copy of copies) {
			own.add(copy.id);
			records.set(copy.id, copy);
		}
	}
	async function verify(id: string) {
		const result = await request<Copy>("verify", { id });
		records.set(id, result);
		return result;
	}
	async function publish(
		kind: Workload,
		provider: Provider,
		options: {
			tasks?: Task[] | undefined;
			seed?: number[] | undefined;
			token?: string | undefined;
			inference?: string | undefined;
			server: boolean;
		},
	) {
		if (find(kind, provider))
			throw new Error("Check your existing deployment first.");
		const sealed = options.tasks ? await seal(options.tasks) : undefined;
		if (sealed) {
			sessionStorage.setItem("hobo-check", "1");
			sessionStorage.removeItem("hobo-check");
		}
		const body: PublishRequest = {
			kind,
			provider,
			consent: true,
		};
		if (options.seed) body.seed = options.seed;
		if (options.inference) body.inference = options.inference;
		if (sealed) body.snapshot = sealed.snapshot;
		const copy = options.server
			? await post<Copy>("deploy", body)
			: await local<Copy>("deploy", body, options.token);
		if (!options.server) own.add(copy.id);
		if (sealed) sessionStorage.setItem("hobo-key-" + copy.id, sealed.key);
		records.set(copy.id, copy);
		return copy;
	}
	function show(kind: string, refresh: () => void) {
		const copies = active().filter((c) => c.kind === kind);
		panel.hidden = !copies.length;
		panel.replaceChildren(
			...copies.map((copy) =>
				formatCopy(
					copy,
					async () => {
						await verify(copy.id);
						refresh();
					},
					request,
				),
			),
		);
	}
	return { load, restore, find, publish, verify, show };
}
