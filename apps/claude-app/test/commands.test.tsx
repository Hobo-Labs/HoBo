// @vitest-environment jsdom
import { CANONICAL_VERBS } from "@hobo/cli-shell/verbs";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	CommandReply,
	CommandSettings,
} from "../src/_generated/cue/claude_app/types.js";
import {
	type CommandCaller,
	type CommandInput,
	outcomeOf,
} from "../src/command-run.js";
import { type SettingsStore, settingsPath } from "../src/command-settings.js";
import { Commands } from "../src/commands.js";
import { labelOf, replyData } from "../src/reply-data.js";
import { ReplyView } from "../src/reply-view.js";
import {
	parseHelp,
	quoteArgs,
	tokenize,
	VERB_TOOLS,
	VERBS,
	verbEntry,
} from "../src/verb-catalog.js";

afterEach(cleanup);

type Call = Readonly<{ tool: string; input: CommandInput }>;

function envelope(code: string) {
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify({
					ok: true,
					status: "ok",
					code,
					message: `${code} message`,
					remediation: [],
				}),
			},
		],
	};
}

function recordingCaller(answer: (tool: string) => Promise<void>) {
	const calls: Call[] = [];
	const caller: CommandCaller = {
		callTool: async (_server, tool, input) => {
			calls.push({ tool, input });
			return answer(tool).then(() => envelope(`HOBO_${tool.toUpperCase()}`));
		},
	};
	return { caller, calls };
}

function memorySettings(initial?: CommandSettings) {
	const docs = new Map<string, CommandSettings>();
	if (initial !== undefined) docs.set(settingsPath("u1"), initial);
	const db: SettingsStore = {
		doc: (path) => ({
			get: async () => ({
				exists: docs.has(path),
				data: () => ({ ...docs.get(path) }),
			}),
			set: async (data) => {
				docs.set(path, data);
			},
		}),
	};
	return { access: { db, userId: "u1" }, docs };
}

describe("verb catalog", () => {
	it("offers every HoBo verb and none of the owner secret tools", () => {
		expect(VERB_TOOLS).toEqual(CANONICAL_VERBS.map((verb) => verb.name));
		expect(VERB_TOOLS).not.toContain("capture_secret");
		expect(VERBS.find((verb) => verb.name === "down")?.effect).toBe(
			"destructive",
		);
		expect(VERBS.find((verb) => verb.name === "doctor")?.effect).toBe("read");
		expect(VERBS.find((verb) => verb.name === "up")?.effect).toBe("change");
	});

	it("reads usage, option lines and runnable examples from help text", () => {
		const help = parseHelp(
			"doctor",
			[
				"Usage:",
				"  hobo doctor [--offline]",
				"",
				"Role: diagnostics",
				"",
				"Signed-in options:",
				"  --assist  Ask an agent.",
				"  --fix     Repair permissions.",
				"",
				"Examples:",
				'  hobo doctor --home "/tmp/my home"',
				"  hobo doctor",
				"  hobo up",
			].join("\n"),
		);
		expect(help.usage).toEqual(["hobo doctor [--offline]"]);
		expect(help.about).toEqual([
			"Signed-in options:\n--assist — Ask an agent.\n--fix — Repair permissions.",
		]);
		expect(help.examples).toEqual([["--home", "/tmp/my home"]]);
	});

	it("does not repeat the summary at the start of the help", () => {
		const entry = verbEntry(
			{ name: "plan", role: "read-only", summary: "Dry-run the up decision" },
			"Role: read-only\n\nDry-run the up decision (read-only): parse the Bindle.\n",
		);
		expect(entry.about).toEqual(["Parse the Bindle."]);
	});

	it("round-trips quoted arguments", () => {
		const args = tokenize(`list --name "two words" 'it''s'`);
		expect(args).toEqual(["list", "--name", "two words", "its"]);
		expect(tokenize(quoteArgs(["a b", "c"]))).toEqual(["a b", "c"]);
	});
});

describe("reply envelope", () => {
	it("reads a long multi-line message such as hobo ci's usage", () => {
		const message = `HoBo CI\n\nUsage:\n${"  hobo ci list|ls   List runs\n".repeat(200)}`;
		const outcome = outcomeOf(
			{
				content: [
					{
						type: "text",
						text: JSON.stringify({
							ok: true,
							status: "ok",
							code: "HOBO_OK",
							message,
							remediation: [],
							data: {},
						}),
					},
				],
			},
			true,
		);
		expect(outcome.state).toBe("done");
		if (outcome.state !== "done") return;
		render(<ReplyView reply={outcome.reply} />);
		expect(
			document.querySelector('[data-slot="reply-text"]')?.textContent,
		).toBe(message.trim());
	});
});

describe("owner hand-offs", () => {
	const replyOf = (envelope: CommandReply) => {
		const outcome = outcomeOf(
			{ content: [{ type: "text", text: JSON.stringify(envelope) }] },
			false,
		);
		if (outcome.state !== "done") throw new Error(outcome.state);
		return outcome.reply;
	};

	it("folds a long message away when the reply's details carry the same data", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message:
						'hobo collect: hello-bindle (2 resources)\n{\n  "resources": {}\n}',
					data: { bindleId: "hello-bindle" },
				})}
			/>,
		);
		expect(
			document.querySelector('[data-slot="reply-message"]')?.textContent,
		).toBe("hobo collect: hello-bindle (2 resources)");
		expect(
			document
				.querySelector('[data-slot="reply-full-text"]')
				?.hasAttribute("open"),
		).toBe(false);
	});

	it("offers a failed reply's available choices once, as choices", () => {
		const picked: string[] = [];
		render(
			<ReplyView
				reply={replyOf({
					ok: false,
					status: "usage",
					code: "HOBO_ADD_NO_PROVIDER",
					message: "hobo add needs a provider",
					data: { command: "add", available: ["aws", "gcp"] },
				})}
				onUse={(args) => picked.push(args)}
			/>,
		);
		expect(screen.getByRole("heading", { name: "Available" })).toBeTruthy();
		expect(document.querySelector('[data-slot="reply-data"]')).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "gcp" }));
		expect(picked).toEqual(["gcp"]);
		cleanup();
		render(
			<ReplyView
				reply={replyOf({
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: "listed",
					data: { available: ["aws", "gcp"] },
				})}
				onUse={(args) => picked.push(args)}
			/>,
		);
		expect(screen.queryByRole("button", { name: "gcp" })).toBeNull();
		expect(
			document.querySelector('[data-slot="reply-data"]')?.textContent,
		).toContain("gcp");
	});

	it("reads no hand-off into help text that names an owner tool", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message:
						"HoBo CI\n\nUsage:\n  hobo ci app create   credentials go through choose_secret_store",
				})}
			/>,
		);
		expect(screen.queryByText("Continue in a chat")).toBeNull();
	});

	it("lets only long unbroken values such as hashes wrap mid-token", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: "planned",
					data: {
						changes: [
							{
								resourceId: "api",
								desiredSpecHash: `sha256:${"ab".repeat(32)}`,
								reason: "not yet provisioned",
							},
						],
					},
				})}
			/>,
		);
		const long = [...document.querySelectorAll('[data-token="long"]')].map(
			(element) => element.textContent,
		);
		expect(long).toEqual([`sha256:${"ab".repeat(32)}`]);
	});

	it("folds a long text value behind a one-line preview", () => {
		const body = `<!doctype html>${"<p>howdy</p>".repeat(60)}`;
		render(
			<ReplyView
				reply={replyOf({
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: "served",
					data: { served: { status: 200, body } },
				})}
			/>,
		);
		const folded = document.querySelector('[data-slot="data-long"]');
		expect(folded?.tagName).toBe("DETAILS");
		expect(folded?.hasAttribute("open")).toBe(false);
		expect(folded?.querySelector("summary")?.textContent?.length).toBeLessThan(
			100,
		);
		expect(folded?.querySelector("pre")?.textContent).toBe(body);
	});

	it("sends a relay sign-in to a Claude chat", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: false,
					status: "error",
					code: "HOBO_RELAY_LOGIN_USE_MCP_TOOL",
					message:
						"Through HoBo MCP, sign in to the relay with the relay_login tool.",
					remediation: ["Call HoBo MCP's relay_login."],
				})}
			/>,
		);
		const handoff = document.querySelector('[data-slot="reply-handoff"]');
		expect(handoff?.textContent).toContain(
			"Ask Claude in a chat to sign in to the HoBo relay",
		);
		expect(handoff?.textContent).not.toContain("run this command again");
		expect(screen.queryByText("Call HoBo MCP's relay_login.")).toBeNull();
	});

	it("hides owner sign-in links and asks for the store in a chat", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: false,
					status: "needs-connection",
					code: "HOBO_CD_INFISICAL_SIGN_IN",
					message: "Sign in to Infisical once.",
					remediation: [
						"HOBO_OWNER_SIGN_IN url=https://app.infisical.com/login?callback_port=41234 capture=INFISICAL_CLI_SESSION",
						"Then run again.",
					],
				})}
			/>,
		);
		expect(document.body.textContent).not.toContain("callback_port");
		expect(
			document.querySelector('[data-slot="reply-handoff"]')?.textContent,
		).toContain("Ask Claude in a chat to connect your secret store");
		expect(
			document.querySelector('[data-slot="reply-handoff"]')?.textContent,
		).toContain("Then run this command again.");
		expect(screen.getByText("Then run again.")).toBeTruthy();
	});

	it("adds nothing to an ordinary reply", () => {
		render(
			<ReplyView
				reply={replyOf({
					ok: false,
					status: "error",
					code: "HOBO_DOWN",
					message: "Nothing to tear down.",
				})}
			/>,
		);
		expect(document.querySelector('[data-slot="reply-handoff"]')).toBeNull();
	});
});

describe("reply data", () => {
	it("hides the echoed command and shows record arrays as a table", () => {
		const node = replyData({
			command: "recipes",
			recipes: [
				{ recipeId: "r1", yardCount: 2, sponsored: false },
				{ recipeId: "r2", yardCount: 1, sponsored: true },
			],
		});
		expect(node?.kind).toBe("fields");
		if (node?.kind !== "fields") return;
		expect(node.entries.map((entry) => entry.label)).toEqual(["Recipes"]);
		const table = node.entries[0]?.node;
		expect(table?.kind).toBe("table");
		if (table?.kind !== "table") return;
		expect(table.table.columns.map((column) => column.label)).toEqual([
			"Recipe ID",
			"Yard count",
			"Sponsored",
		]);
		expect(table.table.rows).toHaveLength(2);
	});

	it("spells acronyms in labels the way people write them", () => {
		expect(
			[
				"primaryUrl",
				"campId",
				"adr",
				"ci",
				"cd",
				"projectDir",
				"iacState",
				"apiUri",
			].map(labelOf),
		).toEqual([
			"Primary URL",
			"Camp ID",
			"ADR",
			"CI",
			"CD",
			"Project directory",
			"IaC state",
			"API URI",
		]);
	});

	it("leaves out a nested value that repeats one shown at the top", () => {
		const resources = [{ name: "api", port: "compute" }];
		const node = replyData({
			resources,
			dependencyOrder: ["api"],
			plan: {
				schema: "hobo.deployment-plan/v1",
				resources,
				dependencyOrder: ["api"],
			},
		});
		if (node?.kind !== "fields") throw new Error("expected fields");
		const plan = node.entries.find((entry) => entry.key === "plan")?.node;
		if (plan?.kind !== "fields") throw new Error("expected plan fields");
		expect(plan.entries.map((entry) => entry.key)).toEqual(["schema"]);
		const empty = replyData({ warnings: [], plan: { warnings: [] } });
		if (empty?.kind !== "fields") throw new Error("expected fields");
		const kept = empty.entries.find((entry) => entry.key === "plan")?.node;
		expect(kept?.kind === "fields" && kept.entries.length).toBe(1);
	});

	it("lists a record's own values before its nested records", () => {
		const node = replyData({
			identity: { trailId: "platform.identity.continuous" },
			fidelity: "simulated",
			app: { id: "app.checkout.migrate" },
			headers: [],
			observeOnly: true,
		});
		if (node?.kind !== "fields") throw new Error("expected fields");
		expect(node.entries.map((entry) => entry.key)).toEqual([
			"fidelity",
			"headers",
			"observeOnly",
			"identity",
			"app",
		]);
	});

	it("shows nothing when only the echoed command remains", () => {
		expect(replyData({ command: "doctor" })).toBeUndefined();
		expect(replyData(undefined)).toBeUndefined();
	});
});

describe("Commands", () => {
	it("offers the subcommands a usage reply names and keeps its examples together", async () => {
		const caller: CommandCaller = {
			callTool: async () => ({
				content: [
					{
						type: "text",
						text: JSON.stringify({
							ok: false,
							status: "usage",
							code: "HOBO_CONNECTION_USAGE",
							message: "hobo connection: unknown subcommand '(none)'",
							remediation: [
								"Usage: hobo connection <create|list> …",
								"Examples:",
								"  hobo connection create asana --alias work",
								"  hobo connection list --provider asana",
							],
							data: { command: "connection", subcommands: ["create", "list"] },
						}),
					},
				],
			}),
		};
		const { access } = memorySettings({ project: "/srv/shop" });
		render(<Commands caller={caller} verbs={VERBS} access={access} />);
		fireEvent.click(screen.getByRole("button", { name: /^connection / }));
		fireEvent.click(
			screen.getByRole("button", { name: "Run hobo connection" }),
		);
		await screen.findByText("HOBO_CONNECTION_USAGE");
		const items = [
			...document.querySelectorAll('[data-slot="reply-steps"] li'),
		].map((item) => item.textContent);
		expect(items).toEqual([
			"Usage: hobo connection <create|list> …",
			"Examples:hobo connection create asana --alias work\nhobo connection list --provider asana",
		]);
		expect(document.querySelector('[data-slot="reply-data"]')).toBeNull();
		const subcommands = screen.getByRole("list", { name: "Subcommands" });
		fireEvent.click(within(subcommands).getByRole("button", { name: "list" }));
		expect((screen.getByLabelText("Arguments") as HTMLInputElement).value).toBe(
			"list",
		);
	});

	it("runs a verb in the saved project folder and Camp", async () => {
		const { caller, calls } = recordingCaller(async () => undefined);
		const { access } = memorySettings({ project: "/srv/shop", camp: "edge" });
		render(<Commands caller={caller} verbs={VERBS} access={access} />);
		await waitFor(() =>
			expect(
				(screen.getByLabelText("Project folder") as HTMLInputElement).value,
			).toBe("/srv/shop"),
		);
		fireEvent.click(screen.getByRole("button", { name: /^recipes / }));
		fireEvent.change(screen.getByLabelText("Arguments"), {
			target: { value: "list" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Run hobo recipes" }));
		expect(await screen.findByText("HOBO_RECIPES")).toBeTruthy();
		expect(calls).toEqual([
			{
				tool: "recipes",
				input: { args: ["list"], cwd: "/srv/shop", camp: "edge" },
			},
		]);
	});

	it("saves the project folder to the viewer's private settings", async () => {
		const { caller } = recordingCaller(async () => undefined);
		const { access, docs } = memorySettings();
		render(<Commands caller={caller} verbs={VERBS} access={access} />);
		const folder = screen.getByLabelText("Project folder");
		fireEvent.change(folder, { target: { value: " /srv/app " } });
		fireEvent.blur(folder);
		expect(await screen.findByText("Saved")).toBeTruthy();
		expect(docs.get("data/users/u1/commands")).toEqual({
			project: "/srv/app",
			camp: "",
		});
	});

	it("brings a picked command into view, but not the first one shown", () => {
		const scroll = vi.fn();
		const original = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scroll;
		try {
			const { caller } = recordingCaller(async () => undefined);
			render(<Commands caller={caller} verbs={VERBS} />);
			expect(scroll).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole("button", { name: /^drift / }));
			expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
		} finally {
			Element.prototype.scrollIntoView = original;
		}
	});

	it("asks before a verb that removes resources", async () => {
		const { caller, calls } = recordingCaller(async () => undefined);
		render(<Commands caller={caller} verbs={VERBS} />);
		fireEvent.click(screen.getByRole("button", { name: /^down / }));
		fireEvent.click(screen.getByRole("button", { name: "Run hobo down" }));
		expect(screen.getByRole("alert").textContent).toContain("Run it?");
		expect(calls).toHaveLength(0);
		fireEvent.click(screen.getByRole("button", { name: "Run hobo down" }));
		expect(await screen.findByText("HOBO_DOWN")).toBeTruthy();
		expect(calls).toHaveLength(1);
	});

	it("sends hobo serve to a terminal instead of a call that never answers", () => {
		const { caller, calls } = recordingCaller(async () => undefined);
		render(<Commands caller={caller} verbs={VERBS} />);
		fireEvent.click(screen.getByRole("button", { name: /^serve / }));
		expect(screen.queryByRole("button", { name: "Run hobo serve" })).toBeNull();
		expect(screen.getByText(/runs until you stop it/).textContent).toContain(
			"terminal",
		);
		expect(calls).toHaveLength(0);
	});

	it.each(["deploy", "cd"])(
		"sends hobo %s to a terminal, since HoBo refuses it as a tool call",
		(name) => {
			const { caller, calls } = recordingCaller(async () => undefined);
			render(<Commands caller={caller} verbs={VERBS} />);
			fireEvent.click(
				screen.getByRole("button", { name: new RegExp(`^${name} `) }),
			);
			expect(
				screen.queryByRole("button", { name: `Run hobo ${name}` }),
			).toBeNull();
			expect(
				document.querySelector('[data-slot="terminal-only"]')?.textContent,
			).toContain("from a terminal");
			expect(calls).toHaveLength(0);
		},
	);

	it("points HoBo CD setup to a Claude chat", () => {
		const { caller } = recordingCaller(async () => undefined);
		render(<Commands caller={caller} verbs={VERBS} />);
		fireEvent.click(screen.getByRole("button", { name: /^cd / }));
		expect(
			document.querySelector('[data-slot="terminal-only"]')?.textContent,
		).toContain("To set up HoBo CD, ask Claude in a chat");
	});

	it("stops waiting for a slow command", async () => {
		const caller: CommandCaller = {
			callTool: (_server, _tool, _input, options) =>
				new Promise((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () =>
						reject({ code: "cancelled", message: "aborted" }),
					);
				}),
		};
		render(<Commands caller={caller} verbs={VERBS} />);
		fireEvent.click(screen.getByRole("button", { name: "Run hobo doctor" }));
		fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
		expect(
			await screen.findByText(
				"Stopped waiting. HoBo may still finish the command.",
			),
		).toBeTruthy();
	});

	it("explains a reply with Claude on request", async () => {
		const { caller } = recordingCaller(async () => undefined);
		const sample = vi.fn(async () => ({
			text: "Everything is fine.",
			truncated: false,
		}));
		render(<Commands caller={caller} verbs={VERBS} sample={sample} />);
		fireEvent.click(screen.getByRole("button", { name: "Run hobo doctor" }));
		fireEvent.click(
			await screen.findByRole("button", { name: "Explain with Claude" }),
		);
		expect(await screen.findByText("Everything is fine.")).toBeTruthy();
		expect(sample).toHaveBeenCalledTimes(1);
	});
});
