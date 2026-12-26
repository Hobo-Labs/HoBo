import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBackedRegistry, matchResource } from "@hobo/control-plane";
import {
	capabilityRegistryStream,
	openCapabilityReviews,
} from "@hobo/control-plane/capability-review";
import { openOrganizations } from "@hobo/control-plane/organizations";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { capabilityPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/capabilities";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const REASON = "Terms and price are fine";

const manifest = (features: string, provider = "acme-cloud") => `
schema: hobo.provider-manifest/v1
provider: { id: ${provider}, displayName: Acme }
terms: { url: "https://acme.example/terms", reviewedOn: "2026-11-10" }
capabilities:
  regions: [eu-west]
  mappings:
    - { id: compute, port: compute, features: [${features}], providerService: vm }
`;

const BILLING = `billing:
  currency: EUR
  version: "1"
  effectiveFrom: 2026-11-01T00:00:00Z
  source: { url: "https://acme.example/pricing", checkedAt: 2026-11-10 }
  billables: [{ id: seats, category: license, unit: seat }]
  products:
    - id: vm
      kind: compute
      billables: [seats]
      plans:
        - id: monthly
          charges: [{ id: seat, recurring: { amount: 5, interval: monthly } }]
`;

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
let organization: string;

const organizationsOf = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});
const open = (member: ConsoleSession) => {
	const organizations = organizationsOf(member);
	return {
		organizations,
		reviews: openCapabilityReviews({
			store,
			member,
			organizations,
			builtIn: ["cloudflare"],
		}),
	};
};

async function matched(feature: string) {
	const registry = createEventBackedRegistry({
		store,
		streamId: capabilityRegistryStream(ADA.tenant, organization),
	});
	await registry.refresh();
	const outcome = matchResource(
		{
			name: "worker",
			port: "compute",
			require: [feature],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
		registry,
	);
	return outcome.ok ? outcome.decision.providerId : outcome.remediation.code;
}

const versionIn = (page: string) =>
	/name="version" value="([^"]+)"/u.exec(page)?.[1] ?? "";
const alertIn = (page: string) => /class="alert"[^>]*>([^<]+)/u.exec(page)?.[1];

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-capabilities-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	const ada = organizationsOf(ADA);
	organization = (await ada.create("Acme <Shipping>")).id;
	await ada.setMember(organization, "idp.example/bo", "owner");
	await ada.setMember(organization, "idp.example/cy", "operator");
	await ada.setMember(organization, "idp.example/dee", "viewer");
	world = await openConsoleWorld(capabilityPages(open), {
		ada: ["acme"],
		bo: ["acme"],
		cy: ["acme"],
		dee: ["acme"],
		eve: ["globex"],
	});
});
afterEach(async () => {
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

async function requestedBy(person: string, features = "gpu") {
	const visitor = await world.signIn(person);
	const queue = `${LIST}/${organization}`;
	const _csrf = await visitor.csrf(queue);
	const answer = await visitor.post(queue, {
		_csrf,
		manifest: manifest(features),
	});
	return { queue, path: answer.headers.get("location") ?? "" };
}

it("sends a visitor without a session to sign in", async () => {
	const { queue, path } = await requestedBy("cy");
	for (const shown of [LIST, queue, path]) {
		const answer = await world.visit(shown);
		expect(answer.headers.get("location")).toBe("/console/sign-in");
	}
	const change = await world.visit(`${path}/approve`, {
		method: "POST",
		headers: { origin: world.origin },
		body: new URLSearchParams({ reason: REASON }),
	});
	expect(change.status).toBe(401);
});

it.each([
	["viewer", "dee", 403],
	["person of another tenant", "eve", 404],
] as const)("refuses a %s", async (_who, person, status) => {
	const { queue, path } = await requestedBy("cy");
	const shown = versionIn(
		await (await (await world.signIn("bo")).get(path)).text(),
	);
	const visitor = await world.signIn(person);
	const list = await (await visitor.get(LIST)).text();
	expect(list).not.toContain("Shipping");
	const _csrf = /name="_csrf" value="([^"]+)"/u.exec(list)?.[1] ?? "";
	const decision = { _csrf, version: shown, reason: REASON };
	const answers = await Promise.all([
		visitor.get(queue),
		visitor.get(path),
		visitor.post(queue, { _csrf, manifest: manifest("tpu") }),
		visitor.post(`${path}/approve`, decision),
		visitor.post(`${path}/reject`, decision),
	]);
	expect(answers.map((answer) => answer.status)).toEqual(Array(5).fill(status));
	for (const answer of answers) {
		const page = await answer.text();
		expect(page).not.toContain("Shipping");
		expect(page).not.toContain("What approval allows");
		expect(page).not.toContain("Requests</h2>");
	}
	expect(await matched("gpu")).toBe("capability.provider-not-approved");
});

it("shows an operator the review and leaves the decision to an owner", async () => {
	const { path } = await requestedBy("bo");
	const cy = await world.signIn("cy");
	const page = await (await cy.get(path)).text();
	expect(page).toContain("Only an owner of Acme &lt;Shipping&gt; can decide.");
	expect(versionIn(page)).toBe("");
	const held = await open(ADA).reviews.get(organization, "acme-cloud");
	const answer = await cy.post(`${path}/approve`, {
		_csrf: await cy.csrf(path),
		version: held.latest.version,
		reason: REASON,
	});
	expect(answer.status).toBe(403);
});

it("keeps owners from approving their own request", async () => {
	const { path } = await requestedBy("bo");
	const bo = await world.signIn("bo");
	const page = await (await bo.get(path)).text();
	expect(page).toContain("another owner must approve it");
	expect(page).not.toContain("Approve this version");
	const answer = await bo.post(`${path}/approve`, {
		_csrf: await bo.csrf(path),
		version: versionIn(page),
		reason: REASON,
	});
	expect([answer.status, alertIn(await answer.text())]).toEqual([
		403,
		expect.stringContaining("another owner must approve"),
	]);
	expect(await matched("gpu")).toBe("capability.provider-not-approved");
});

it("approves only the version the reviewer saw", async () => {
	const { path } = await requestedBy("cy");
	const bo = await world.signIn("bo");
	const seen = versionIn(await (await bo.get(path)).text());
	await requestedBy("cy", "gpu, tpu");
	const answer = await bo.post(`${path}/approve`, {
		_csrf: await bo.csrf(path),
		version: seen,
		reason: REASON,
	});
	expect([answer.status, alertIn(await answer.text())]).toEqual([
		409,
		expect.stringContaining("newer version"),
	]);
	expect(await matched("gpu")).toBe("capability.provider-not-approved");
});

it("marks changed terms and charges it cannot show as one price", async () => {
	const { path } = await requestedBy("cy");
	const bo = await world.signIn("bo");
	await bo.post(`${path}/approve`, {
		_csrf: await bo.csrf(path),
		version: versionIn(await (await bo.get(path)).text()),
		reason: REASON,
	});
	const cy = await world.signIn("cy");
	const queue = `${LIST}/${organization}`;
	const next =
		`${manifest("gpu").replace("/terms", "/new-terms")}${BILLING}`.replace(
			"providerService: vm",
			"providerService: vm, products: [vm]",
		);
	await cy.post(queue, { _csrf: await cy.csrf(queue), manifest: next });
	const page = await (await cy.get(path)).text();
	expect(page).toContain(
		"Approved now: https://acme.example/terms, last reviewed 2026-11-10",
	);
	expect(page).toContain("Approved now: not stated in the manifest");
	expect(page).toContain("no single unit price");
});

it("says that a decision does not change deployments yet", async () => {
	const { path } = await requestedBy("cy");
	const notice = "A decision here does not change what gets deployed yet.";
	const bo = await world.signIn("bo");
	const waiting = await (await bo.get(path)).text();
	expect(waiting).toContain(notice);
	await bo.post(`${path}/approve`, {
		_csrf: await bo.csrf(path),
		version: versionIn(waiting),
		reason: REASON,
	});
	const approved = await (await bo.get(path)).text();
	expect(approved).toContain(notice);
	expect(approved).toContain("It does not stop plans, deployments");
});

it("opens a provider named like an action and takes a large manifest", async () => {
	const cy = await world.signIn("cy");
	const queue = `${LIST}/${organization}`;
	const answer = await cy.post(queue, {
		_csrf: await cy.csrf(queue),
		manifest: `${manifest("gpu", "request")}# ${"x".repeat(100_000)}\n`,
	});
	expect(answer.headers.get("location")).toBe(`${queue}/request`);
	expect((await cy.get(`${queue}/request`)).status).toBe(200);
});

it("lists the other organizations when one cannot be read", async () => {
	const other = await organizationsOf(ADA).create("Rail");
	await store.append(
		capabilityRegistryStream(ADA.tenant, other.id),
		[{ type: "provider.Approved", data: { providerId: "x" } }],
		{
			tenant: "globex",
			expectedSeq: 0,
			actor: { kind: "user", id: "x" },
		},
	);
	await requestedBy("cy");
	const list = await (await (await world.signIn("ada")).get(LIST)).text();
	expect(list).toContain("The requests could not be read.");
	expect(list).toContain("1 waiting for review");
});

it("explains a manifest or a reason it refuses", async () => {
	const { queue, path } = await requestedBy("cy");
	const bo = await world.signIn("bo");
	const _csrf = await bo.csrf(path);
	const refused = async (to: string, fields: Record<string, string>) => {
		const answer = await bo.post(to, { _csrf, ...fields });
		return [answer.status, alertIn(await answer.text())];
	};
	expect(await refused(queue, { manifest: "schema: x" })).toEqual([
		400,
		expect.stringContaining("not a valid provider manifest"),
	]);
	expect(
		await refused(queue, {
			manifest: manifest("gpu", "cloudflare"),
		}),
	).toEqual([409, expect.stringContaining("built into HoBo")]);
	const second =
		"    - { id: more, port: compute, features: [tpu], providerService: vm }\n";
	expect(await refused(queue, { manifest: manifest("gpu") + second })).toEqual([
		400,
		expect.stringContaining("would ignore them: more"),
	]);
	expect(
		await refused(queue, { manifest: manifest("gpu", "a".repeat(201)) }),
	).toEqual([400, expect.stringContaining("longer than 200 characters")]);
	const version = versionIn(await (await bo.get(path)).text());
	expect(await refused(`${path}/approve`, { version, reason: " " })).toEqual([
		400,
		expect.stringContaining("Give a reason"),
	]);
	expect((await bo.get(`${queue}/missing`)).status).toBe(404);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"requests, approves, updates and refuses by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		const problems: string[] = [];
		const visitAs = async (person: string) => {
			world.state.person = person;
			const context = await browser.newContext({
				viewport: { width, height },
				colorScheme,
			});
			const page = await context.newPage();
			page.on("console", (message) => {
				if (message.type() === "error") problems.push(message.text());
			});
			await page.goto(`${world.origin}${LIST}`);
			await press(page, "Continue with example");
			await press(page, "Acme <Shipping>");
			await page.getByRole("heading", { name: "Requests" }).waitFor();
			return page;
		};
		const press = async (page: Page, name: string) => {
			await tabTo(page, name);
			await page.keyboard.press("Enter");
		};
		const request = async (page: Page, features: string) => {
			await page.goto(`${world.origin}${LIST}/${organization}`);
			await tabTo(page, "Provider manifest (YAML or JSON)");
			await page.keyboard.insertText(manifest(features));
			await press(page, "Request a review");
			await page.getByRole("heading", { name: "acme-cloud" }).waitFor();
		};
		const decide = async (page: Page, label: string, state: string) => {
			await page.goto(`${world.origin}${LIST}/${organization}/acme-cloud`);
			await inspect(page, width);
			await tabTo(page, label);
			await page.keyboard.type(REASON);
			await page.keyboard.press("Enter");
			await page.getByText(state, { exact: true }).first().waitFor();
			await inspect(page, width);
		};

		const cy = await visitAs("cy");
		await inspect(cy, width);
		await request(cy, "gpu");
		const bo = await visitAs("bo");
		await decide(bo, "Reason to approve", "Approved");
		expect(await matched("gpu")).toBe("acme-cloud");

		await request(cy, "gpu, tpu");
		await bo.goto(`${world.origin}${LIST}/${organization}/acme-cloud`);
		await bo.getByText("Approved now: gpu").waitFor();
		await decide(bo, "Reason to refuse", "Refused");
		expect(await matched("tpu")).toBe("capability.required-not-satisfied");
		expect(await matched("gpu")).toBe("acme-cloud");

		await decide(bo, "Reason to withdraw", "Refused");
		expect(await matched("gpu")).toBe("capability.provider-not-approved");
		expect(problems).toEqual([]);
		await Promise.all([cy.context().close(), bo.context().close()]);
	},
	90_000,
);
