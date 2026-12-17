import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { service } from "../scripts/serve.mts";
import { production } from "../scripts/observe.mts";
import { fixture, origin, revision, repo } from "./github-fixture.mts";

await using work = await mkdtempDisposable(join(tmpdir(), "github-browser-"));
const record = join(work.path, "receipt");
const host = new URL(origin).host;
const { state, flow, meta } = fixture(record);
await using server = service({
	cwd: work.path,
	host,
	revision,
	record,
	github: flow,
	inspect: async () => ({
		commit: "b".repeat(40),
		ready: false,
		writer: false,
		missing: ["HOBO_CI_GITHUB_APP_CLIENT_ID"],
		invalid: [],
		verifiedAt: Date.now(),
	}),
	adapter: async () => ({
		code: "HOBO_OWNER_REUSE_UNAVAILABLE",
		session: false,
		status: "blocked",
		invalid: [],
		missing: [],
	}),
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
const base = "http://127.0.0.1:" + address.port;
const browser = await chromium.launch({
	executablePath: "/usr/bin/chromium",
	args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
	const context = await browser.newContext({
		viewport: { width: 360, height: 800 },
		colorScheme: "light",
	});
	const page = await context.newPage();
	page.setDefaultTimeout(7000);
	const errors: string[] = [];
	page.on("pageerror", (e) => errors.push(e.name));
	const counters = { create: 0, install: 0, authorize: 0 };
	await context.route("**/*", async (route) => {
		const req = route.request(),
			url = new URL(req.url());
		const method = req.method();
		if (
			url.origin === "https://github.com" &&
			url.pathname === "/organizations/widget/settings/apps/new" &&
			method === "POST"
		) {
			counters.create++;
			const body = new URLSearchParams(req.postData() ?? "");
			assert.deepEqual([...body.keys()], ["manifest"]);
			const manifest = JSON.parse(body.get("manifest") ?? "");
			assert.equal(manifest.redirect_url, origin + "/github/callback");
			meta.permissions = manifest.default_permissions;
			meta.events = manifest.default_events;
			const query = new URLSearchParams({
				state: url.searchParams.get("state") ?? "",
				code: "example",
			});
			return route.fulfill({
				contentType: "text/html",
				body:
					'<a href="' +
					origin +
					"/github/callback?" +
					query +
					'">Create App</a>',
			});
		}
		if (
			url.href === "https://github.com/apps/fixture/installations/new" &&
			method === "GET"
		) {
			counters.install++;
			state.installed = true;
			await flow.inspect();
			return route.fulfill({
				contentType: "text/html",
				body: '<a href="' + origin + '/open">Back to preview</a>',
			});
		}
		if (
			url.origin === production &&
			url.pathname === "/ci/app-registration/existing" &&
			url.searchParams.get("repository") === repo &&
			method === "GET"
		) {
			counters.authorize++;
			state.linked = true;
			await flow.inspect();
			return route.fulfill({
				contentType: "text/html",
				body: '<a href="' + origin + '/open">Continue</a>',
			});
		}
		if (url.origin !== origin) {
			errors.push("unapproved navigation");
			return route.abort();
		}
		const h = await req.allHeaders();
		const headers = new Headers({
			"x-forwarded-host": host,
			"x-forwarded-proto": "https",
		});
		for (const key of [
			"origin",
			"x-relay-request",
			"content-type",
			"cookie",
			"sec-fetch-site",
			"sec-fetch-dest",
		])
			if (h[key]) headers.set(key, h[key]);
		const r = await fetch(base + url.pathname + url.search, {
			method,
			headers,
			redirect: "manual",
			body: req.postData(),
		});
		const response = Object.fromEntries(r.headers);
		for (const name of [
			"transfer-encoding",
			"content-length",
			"connection",
			"date",
			"keep-alive",
		])
			delete response[name];
		const body = Buffer.from(await r.arrayBuffer());
		if (url.pathname === "/github" || url.pathname === "/state") {
			assert(!body.includes("PRIVATE KEY"));
			assert(!body.includes("fixture-secret"));
			assert(!body.includes("Iv1.test"));
		}
		if (url.pathname === "/github/callback") {
			assert.equal(r.status, 303);
			assert.equal(response.location, "/open");
			assert.match(response["set-cookie"], /Max-Age=0/);
			return route.fulfill({
				status: 200,
				headers: {
					"set-cookie": response["set-cookie"],
					"content-type": "text/html",
					"referrer-policy": "no-referrer",
				},
				body: '<meta http-equiv="refresh" content="0;url=/open">',
			});
		}
		await route
			.fulfill({ status: r.status, headers: response, body })
			.catch(() => {});
	});
	const choose = async (name: string) =>
		page.getByRole("button", { name, exact: true }).click();
	const follow = async (name: string) =>
		page.getByRole("link", { name, exact: true }).click();
	await page.goto(origin + "/open");
	await page.getByText("Is there already an App?").waitFor();
	assert.equal(await page.locator("input").count(), 0);
	assert.equal(
		await page.getByRole("button", { name: /create on github/i }).count(),
		0,
	);
	await choose("I need a new App");
	await choose("Cancel");
	await choose("I need a new App");
	await choose("No existing App · Create on GitHub");
	await follow("Create App");
	await choose("Install GitHub App");
	await follow("Back to preview");
	await choose("Link existing installation");
	await follow("Continue");
	await page.getByRole("heading", { name: "Connected", exact: true }).waitFor();
	await page.reload();
	await page.getByRole("heading", { name: "Connected", exact: true }).waitFor();
	assert.equal(await page.locator("input").count(), 0);
	assert.equal(
		await page
			.getByRole("button", { name: /create|install|authorize|link existing/i })
			.count(),
		0,
	);
	assert.deepEqual(counters, { create: 1, install: 1, authorize: 1 });
	assert.equal(state.conversions, 1);
	assert.deepEqual(errors, []);
	console.log({ counters, conversions: state.conversions, errors });
} finally {
	await browser.close();
}
