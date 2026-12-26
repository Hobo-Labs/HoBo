import { supabaseTracker } from "./supabase-tracker.js";
import type { Account, Issue } from "./tracker.js";

function find<T extends Element>(
	selector: string,
	kind: abstract new () => T,
	root: ParentNode = document,
): T {
	const element = root.querySelector(selector);
	if (!(element instanceof kind)) throw new Error(`Missing ${selector}`);
	return element;
}

const tracker = supabaseTracker(
	await fetch("/backend.json").then((response) => response.json()),
	{ remember: true },
);
const problem = find("[data-problem]", HTMLElement);
const signIn = find("[data-sign-in]", HTMLFormElement);
const main = find("[data-tracker]", HTMLElement);
const create = find("[data-create]", HTMLFormElement);
const list = find("[data-issues]", HTMLElement);
const live = find("[data-live]", HTMLElement);
const row = find("template", HTMLTemplateElement);
const rows = new Map<number, (issue: Issue) => void>();
let latest = 0;
let shown: Account | null | undefined = null;
let showing = Promise.resolve();
let stopWatching: (() => Promise<void>) | undefined;

async function follow(action: () => Promise<void>) {
	try {
		await action();
	} catch (error) {
		problem.textContent ||= `That didn’t work. ${error instanceof Error ? error.message : "Try again."}`;
	}
}

function attempt(action: () => Promise<void>) {
	problem.textContent = "";
	return follow(action);
}

async function save(id: number, name: string) {
	const address = URL.createObjectURL(await tracker.readAttachment(id));
	const link = document.createElement("a");
	link.href = address;
	link.download = name;
	link.click();
	URL.revokeObjectURL(address);
}

function addRow(id: number) {
	const item = document.importNode(row.content, true);
	const name = find("[name=title]", HTMLInputElement, item);
	const file = find("[name=file]", HTMLInputElement, item);
	const toggle = find("[data-toggle]", HTMLButtonElement, item);
	const download = find("[data-download]", HTMLButtonElement, item);
	const shown = find("[data-status]", HTMLElement, item);
	find("[data-rename]", HTMLButtonElement, item).onclick = () =>
		attempt(async () => {
			await tracker.rename(id, name.value);
			name.value = name.value.trim();
			await refresh();
		});
	file.onchange = () =>
		attempt(async () => {
			const [chosen] = file.files ?? [];
			file.value = "";
			if (!chosen) return;
			await tracker.attach(id, chosen.name, chosen);
			await refresh();
		});
	list.append(item);
	return ({ title, status, attachment }: Issue) => {
		const editing = name.value !== name.defaultValue;
		name.defaultValue = title;
		if (!editing) name.value = title;
		shown.textContent = status;
		toggle.textContent = status === "open" ? "Mark done" : "Reopen";
		toggle.onclick = () =>
			attempt(async () => {
				await tracker.setStatus(id, status === "open" ? "done" : "open");
				await refresh();
			});
		download.hidden = attachment === null;
		if (attachment === null) return;
		download.textContent = `Download ${attachment}`;
		download.onclick = () => attempt(() => save(id, attachment));
	};
}

async function refresh() {
	latest += 1;
	const request = latest;
	const issues = await tracker.list();
	if (request !== latest) return;
	for (const issue of issues) {
		const update = rows.get(issue.id) ?? addRow(issue.id);
		rows.set(issue.id, update);
		update(issue);
	}
	find("[data-empty]", HTMLElement).hidden = issues.length > 0;
}

function show() {
	showing = showing.catch(() => undefined).then(render);
	return showing;
}

async function render() {
	const account = await tracker.account();
	if (shown !== null && account?.id === shown?.id) return;
	shown = account;
	await stopWatching?.();
	stopWatching = undefined;
	signIn.hidden = account !== undefined;
	main.hidden = account === undefined;
	latest += 1;
	rows.clear();
	list.replaceChildren();
	if (account === undefined) return;
	find("[data-account]", HTMLElement).textContent = account.email;
	stopWatching = tracker.watch(
		() => follow(refresh),
		(ready) => {
			live.textContent = "Live changes are off.";
			if (ready)
				void follow(async () => {
					await refresh();
					live.textContent = "Changes appear as they happen.";
				});
		},
	);
	await refresh();
}

signIn.onsubmit = (event) => {
	event.preventDefault();
	const fields = new FormData(signIn, event.submitter);
	const email = String(fields.get("email"));
	const password = String(fields.get("password"));
	void attempt(async () => {
		if (fields.get("action") === "sign-up")
			await tracker.signUp(email, password);
		else await tracker.signIn(email, password);
		signIn.reset();
		await show();
	});
};
create.onsubmit = (event) => {
	event.preventDefault();
	void attempt(async () => {
		await tracker.create(String(new FormData(create).get("title")));
		create.reset();
		await refresh();
	});
};
find("[data-sign-out]", HTMLButtonElement).onclick = () =>
	attempt(async () => {
		try {
			await tracker.signOut();
		} finally {
			await show();
		}
	});
tracker.watchAccount((id) => {
	if (shown !== null && id !== shown?.id) void follow(show);
});
addEventListener("storage", () => void follow(show));
await attempt(show);
