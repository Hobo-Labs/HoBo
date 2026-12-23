import type { Browser, BrowserContext, Page } from "playwright";

import {
	type NodClient,
	type NodConversation,
	type NodModels,
	type NodWindow,
	RunRejected,
} from "./acceptance-run.ts";

const editor = "form.composer [contenteditable=true]";

const loopbackHosts = ["127.0.0.1", "[::1]", "localhost"];

const setupActions = {
	welcome: ["Get started"],
	email: ["Continue without email"],
	about: ["Not now", "Continue"],
	brain: ["Continue"],
	notifications: ["Not now", "Continue"],
	privacy: ["Not now", "Continue"],
	join: ["Start chatting"],
};

export function nodOrigin(address: string) {
	const url = new URL(address);
	const loopback = loopbackHosts.includes(url.hostname);
	if (
		!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
		url.href !== `${url.origin}/`
	)
		throw new TypeError(
			"Use the root address of Nod over HTTPS or a loopback tunnel",
		);
	return url.origin;
}

function isPost(
	path: string,
	response: { url(): string; request(): { method(): string } },
) {
	return (
		response.request().method() === "POST" &&
		new URL(response.url()).pathname === path
	);
}

function nodWindow(
	browser: Browser,
	context: BrowserContext,
	page: Page,
	origin: string,
): NodWindow {
	const read = async (path: string) => {
		const response = await page.request.get(origin + path, { maxRedirects: 0 });
		if (!response.ok())
			throw new Error(`Nod answered ${path} with ${response.status()}`);
		return response.json();
	};
	const settled = () =>
		page.locator(`form.server-access, .ob-step, ${editor}`).first().waitFor();
	return {
		async anonymousAccess() {
			await page.locator("form.server-access").waitFor();
			const statuses = await Promise.all(
				["/api/session", "/api/state", "/api/messages"].map(async (path) =>
					(await page.request.get(origin + path, { maxRedirects: 0 })).status(),
				),
			);
			return {
				statuses,
				visibleMessages: await page.locator("article.message").count(),
			};
		},
		async nextSignIn(limitMs) {
			const attempt = await page
				.waitForResponse((response) => isPost("/api/access", response), {
					timeout: limitMs,
				})
				.catch((error: Error) => {
					if (error.name === "TimeoutError") return undefined;
					throw error;
				});
			if (!attempt) return "missing";
			if (attempt.status() === 401) return "refused";
			if (attempt.status() !== 204)
				throw new Error(`Nod answered sign-in with ${attempt.status()}`);
			await page.locator(`.ob-step, ${editor}`).first().waitFor();
			return "accepted";
		},
		async advanceSetup(modelConnected) {
			if (await page.locator(editor).isVisible()) return "complete";
			for (const [step, labels] of Object.entries(setupActions)) {
				if (step === "brain" && !modelConnected) continue;
				const current = page.locator(`.ob-step.ob-${step}:visible`);
				for (const name of labels) {
					const button = current.getByRole("button", { name, exact: true });
					if (!(await button.isVisible())) continue;
					return button.click({ timeout: 2000 }).then(
						() => "clicked",
						(error: Error) => {
							if (error.name === "TimeoutError") return "waiting";
							throw error;
						},
					);
				}
			}
			return "waiting";
		},
		models: (): Promise<NodModels> => read("/api/models"),
		async connectedApps() {
			const apps: { status: string }[] = await read("/api/apps");
			return apps.filter(({ status }) => status === "connected").length;
		},
		conversation: (): Promise<NodConversation> => read("/api/state"),
		async send(prompt) {
			await page.locator(editor).fill(prompt);
			const [response] = await Promise.all([
				page.waitForResponse((sent) => isPost("/api/messages", sent)),
				page.locator("form.composer button.send-button").click(),
			]);
			if (!response.ok()) throw new RunRejected("message-refused");
			return response.json();
		},
		async visibleText(id, role) {
			const message = page.locator(
				`article.message-${role}[data-message-id=${JSON.stringify(id)}]`,
			);
			if (!(await message.isVisible())) return "";
			const failures = message.locator(
				".model-failure-card, .model-failure-inline, .bug-report-notice",
			);
			if (await failures.count()) throw new RunRejected("model-failed");
			const [text = ""] = await message
				.locator(".message-body:visible")
				.allInnerTexts();
			return text.trim();
		},
		async reload() {
			await page.reload({ waitUntil: "domcontentloaded" });
			await settled();
		},
		async reopen() {
			const storageState = await context.storageState();
			await context.close();
			return openWindow(browser, origin, storageState);
		},
		close: () => context.close(),
	};
}

async function openWindow(
	browser: Browser,
	origin: string,
	storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>,
) {
	const settings = { locale: "en-US", serviceWorkers: "block" } as const;
	const context = await browser.newContext(
		storageState ? { ...settings, storageState } : settings,
	);
	const page = await context.newPage();
	await page.goto(origin, { waitUntil: "domcontentloaded" });
	return nodWindow(browser, context, page, origin);
}

async function probeServer(origin: string) {
	try {
		const response = await fetch(`${origin}/api/session`, {
			headers: { accept: "application/json" },
			redirect: "manual",
			signal: AbortSignal.timeout(4000),
		});
		await response.body?.cancel();
		return response.status === 401 &&
			response.headers.get("content-type")?.split(";")[0] === "application/json"
			? "ready"
			: "starting";
	} catch (error) {
		const cause = error instanceof Error ? error.cause : undefined;
		const code = cause instanceof Error && "code" in cause ? cause.code : "";
		const closedByServer = code === "ECONNRESET" || code === "UND_ERR_SOCKET";
		const refusedByHost =
			code === "ECONNREFUSED" &&
			!loopbackHosts.includes(new URL(origin).hostname);
		return closedByServer || refusedByHost ? "starting" : "unreachable";
	}
}

export function browserClient(
	browser: Browser,
	address: string,
	onWindow: (owner: "first" | "second") => void,
): NodClient {
	const origin = nodOrigin(address);
	return {
		mode: "browser",
		serverState: () => probeServer(origin),
		async openFreshWindow(owner) {
			const window = await openWindow(browser, origin);
			onWindow(owner);
			return window;
		},
	};
}
