import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertKnownVerb,
	CANONICAL_VERBS,
	parseArgv,
	parseCliRequest,
	RefusedOptionError,
	SHELL_OPTIONS,
	UsageError,
	unknownVerbMessage,
	VERB_SUBCOMMANDS,
} from "../src/index.js";

function parse(argv: readonly string[]) {
	return parseArgv(argv, { cwd: "/work" });
}

describe("verb and positional arguments", () => {
	it("reads the first bare token as the verb", () => {
		expect(parse(["up"]).verb).toBe("up");
	});

	it("reports no verb for an empty argv", () => {
		expect(parse([]).verb).toBeNull();
		expect(parse([]).args).toEqual([]);
	});

	it("collects later bare tokens as arguments", () => {
		const request = parse(["cd", "pipeline", "list", "--yard", "yard.ts"]);
		expect(request.verb).toBe("cd");
		expect(request.args).toEqual(["pipeline", "list"]);
		expect(request.flags.subcommandOptions.yard).toBe("yard.ts");
	});

	it("keeps argument order", () => {
		const request = parse(["cd", "pipeline", "show", "production"]);
		expect(request.args).toEqual(["pipeline", "show", "production"]);
	});

	it("stops interpreting flags after a bare double dash", () => {
		const request = parse(["dev", "--", "--json", "--not-a-flag", "value"]);
		expect(request.args).toEqual(["--json", "--not-a-flag", "value"]);
		expect(request.flags.json).toBe(false);
	});

	it("treats a double dash with nothing after it as an empty tail", () => {
		expect(parse(["dev", "--"]).args).toEqual([]);
	});
});

describe("global flags", () => {
	it("parses the boolean globals", () => {
		const flags = parse(["up", "--json", "--verbose", "-q"]).flags;
		expect(flags.json).toBe(true);
		expect(flags.verbose).toBe(true);
		expect(flags.quiet).toBe(true);
	});

	it("accepts help in both spellings", () => {
		for (const token of ["--help", "-h"]) {
			expect(parse(["up", token]).flags.help).toBe(true);
			expect(parse(["up", token]).help).toBe(true);
		}
	});

	it("defaults every flag to off or null", () => {
		const flags = parse(["up"]).flags;
		expect(flags.json).toBe(false);
		expect(flags.camp).toBeNull();
		expect(flags.to).toBeNull();
		expect(flags.rollback).toBe(false);
		expect(flags.region).toBeNull();
	});

	it("resolves cwd to an absolute path", () => {
		expect(parse(["up"]).cwd).toBe(path.resolve("/work"));
		expect(parse(["up", "--cwd", "sub"]).flags.cwd).toBe(path.resolve("sub"));
	});

	it("takes a camp name as a value", () => {
		expect(parse(["up", "--camp", "prod"]).flags.camp).toBe("prod");
	});

	it("accepts the template flag in both spellings", () => {
		for (const token of ["-t", "--template"]) {
			expect(parse(["new", token, "api"]).flags.template).toBe("api");
		}
	});
});

describe("value flags", () => {
	it("consumes exactly the next token", () => {
		const flags = parse(["up", "--to", "rev-7", "--camp", "prod"]).flags;
		expect(flags.to).toBe("rev-7");
		expect(flags.camp).toBe("prod");
	});

	it("refuses a value flag at the end of argv", () => {
		expect(() => parse(["up", "--to"])).toThrow(UsageError);
		expect(() => parse(["up", "--to"])).toThrow(/requires a value/u);
	});

	it("refuses a value that looks like another flag", () => {
		expect(() => parse(["up", "--to", "--json"])).toThrow(/requires a value/u);
	});

	it("names the flag in the missing-value error", () => {
		expect(() => parse(["up", "--camp"])).toThrow(/"--camp"/u);
	});

	it("collects every value of a repeatable flag in order", () => {
		expect(parse(["down"]).flags.recovery).toBeNull();
		expect(
			parse([
				"down",
				"--recovery",
				"orders=backup:snap-1",
				"--recovery=cache=waiver:rebuilt",
			]).flags.recovery,
		).toEqual(["orders=backup:snap-1", "cache=waiver:rebuilt"]);
	});

	it("deletes only when `down` asks for it", () => {
		expect(parse(["down"]).flags.delete).toBe(false);
		expect(parse(["down", "--delete"]).flags.delete).toBe(true);
		expect(() => parse(["up", "--delete"])).toThrow(/--delete/u);
	});

	it("accepts a value containing a dash that is not leading", () => {
		expect(parse(["up", "--to", "rev-7-alpha"]).flags.to).toBe("rev-7-alpha");
	});
});

describe("doctor assistance and repair", () => {
	it("keeps advice and repairs independent and opt-in", () => {
		for (const assist of [false, true]) {
			for (const fix of [false, true]) {
				const argv = ["doctor", "--json"];
				if (assist) argv.push("--assist");
				if (fix) argv.push("--fix");
				const request = parse(argv);
				expect(request.flags).toMatchObject({ assist, fix, json: true });
				expect(request.args).toEqual([]);
			}
		}
	});

	it.each(["--assist", "--fix"])(
		"rejects %s with offline mode in either order",
		(flag) => {
			for (const options of [
				["--offline", flag],
				[flag, "--offline"],
			]) {
				expect(() => parse(["doctor", ...options])).toThrow(/--offline/u);
			}
		},
	);

	it("does not treat positional arguments as consent", () => {
		const request = parse(["doctor", "--", "--fix", "--assist"]);
		expect(request.flags).toMatchObject({ fix: false, assist: false });
		expect(request.args).toEqual(["--fix", "--assist"]);
	});
});

describe("verb-scoped flags", () => {
	it("accepts each scoped flag under exactly the verbs that declare it", () => {
		for (const [flag, option] of Object.entries(SHELL_OPTIONS)) {
			const value = flag === "--mode" ? "complete" : "value";
			const verbs = CANONICAL_VERBS.map(({ name }) => name).filter(
				(name) =>
					name !== "ci" &&
					name !== "cd" &&
					!VERB_SUBCOMMANDS.get(name)?.options.has(flag.slice(2)),
			);
			for (const verb of verbs) {
				const run = () =>
					parse([verb, flag, ...(option.kind === "switch" ? [] : [value])]);
				if (option.verbs.some((declared) => declared === verb))
					expect(run, `${verb} ${flag}`).not.toThrow();
				else expect(run, `${verb} ${flag}`).toThrow(RefusedOptionError);
			}
		}
	});

	it.each([
		["up", "--hold"],
		["up", "--seed"],
		["up", "--last"],
		["up", "--restore", "snapshot"],
		["up", "--strategy", "canary"],
		["down", "--force"],
		["down", "--budget", "team"],
		["dev", "--host", "0.0.0.0"],
	])("refuses a flag no handler of the verb honours: %j", (...argv) => {
		expect(() => parse(argv)).toThrow(RefusedOptionError);
	});

	it("refuses a scoped flag written before its verb", () => {
		expect(() => parse(["--token-file", "t", "claim"])).toThrow(UsageError);
		expect(() => parse(["claim", "--token-file", "t"])).not.toThrow();
	});

	it("refuses a claim token on the command line", () => {
		expect(() => parse(["claim", "acme", "--token", "tok-value"])).toThrow(
			/never goes on a command line/u,
		);
		expect(() => parse(["claim", "acme", "--token", "tok-value"])).not.toThrow(
			/tok-value/u,
		);
	});

	it("reads the claim token from a file or standard input", () => {
		expect(
			parse(["claim", "acme", "--token-file", "claim.token"]).flags,
		).toMatchObject({
			tokenFile: "claim.token",
		});
		expect(parse(["claim", "acme", "--token-file", "-"]).flags).toMatchObject({
			tokenFile: "-",
		});
	});

	it("refuses a claim token file that is not a path or -", () => {
		expect(() =>
			parse(["claim", "acme", "--token-file", "claim\ntoken"]),
		).toThrow(/takes a file path, or - to read standard input/u);
	});

	it("refuses a scoped flag with no verb at all", () => {
		expect(() => parse(["--demo"])).toThrow(UsageError);
	});

	it("keeps --broker and --broker-uri as separate fields", () => {
		const canonical = parse(["up", "--broker", "https://a.example"]).flags;
		expect(canonical.broker).toBe("https://a.example");
		expect(canonical.brokerUri).toBeNull();

		const alias = parse(["up", "--broker-uri", "https://b.example"]).flags;
		expect(alias.brokerUri).toBe("https://b.example");
		expect(alias.broker).toBeNull();
	});

	it("keeps --anonymous and --temporary as separate fields too", () => {
		expect(parse(["up", "--anonymous"]).flags.temporary).toBe(false);
		expect(parse(["up", "--temporary"]).flags.anonymous).toBe(false);
		expect(parse(["up", "--temporary"]).flags.temporary).toBe(true);
	});

	it("passes --home through to setup, diagnostics and deployment", () => {
		for (const verb of ["doctor", "dev", "up", "claim", "login", "serve"]) {
			expect(parse([verb, "--home", "/tmp/hobo"]).flags.home).toBe("/tmp/hobo");
		}
	});

	it("maps the broker value flags onto their own fields", () => {
		const flags = parse([
			"broker",
			"--config",
			"c.json",
			"--policies",
			"p.json",
			"--request",
			"r.json",
		]).flags;
		expect(flags.config).toBe("c.json");
		expect(flags.policies).toBe("p.json");
		expect(flags.request).toBe("r.json");
	});
});

describe("options command handlers read", () => {
	it.each([
		[["access", "request", "production", "--reason", "x"], { reason: "x" }],
		[
			["access", "request", "--env", "production", "--from", "staging"],
			{ env: "production", from: "staging" },
		],
		[
			["access", "break-glass", "production", "--approver", "sec"],
			{ approver: "sec" },
		],
		[["access", "--tenant", "acme"], { tenant: "acme" }],
		[
			["connection", "authorize", "work", "--installation-id", "42"],
			{ "installation-id": "42" },
		],
		[
			["connection", "create", "asana", "--alias", "work", "--station", "s"],
			{ alias: "work", station: "s" },
		],
		[["identity", "status", "--tenant", "acme"], { tenant: "acme" }],
		[["trails", "plan", "--tenant", "acme"], { tenant: "acme" }],
		[
			["replay", "list", "--error", "e", "--station", "s"],
			{ error: "e", station: "s" },
		],
		[
			["station", "init", "--name", "edge", "--id", "station:edge"],
			{ name: "edge", id: "station:edge" },
		],
		[["station", "up", "--station", "s"], { station: "s" }],
		[["broker", "up", "--station", "s"], { station: "s" }],
		[
			["login", "--setup", "--workspace", "ws"],
			{ setup: true, workspace: "ws" },
		],
		[["offer", "recipe/v1", "--at", "1000"], { at: "1000" }],
		[
			[
				"offer",
				"accept",
				"recipe/v1",
				"--at",
				"1000",
				"--digest",
				"sha256:0",
				"--consent",
				"a,b",
			],
			{ at: "1000", digest: "sha256:0", consent: "a,b" },
		],
	] as const)("passes %j to the handler", (argv, options) => {
		expect(parse(argv).flags.subcommandOptions).toEqual(options);
	});

	it.each(["connection", "offer", "broker"])(
		"reads --home for hobo %s",
		(verb) => {
			expect(parse([verb, "--home", "/h"]).flags.home).toBe("/h");
		},
	);

	it.each([
		["access", "request", "staging", "--approver", "sec"],
		["access", "status", "--reason", "x"],
		["connection", "list", "--alias", "work"],
		["replay", "doctor", "--error", "e"],
		["station", "status", "--name", "edge"],
		["offer", "decline", "recipe/v1", "--consent", "a"],
		["offer", "status", "--digest", "sha256:0"],
		["offer", "recipe/v1", "--digest", "sha256:0"],
		["offer", "recipe/v1", "--consent", "a"],
	])("refuses an option the subcommand does not read: %j", (...argv) => {
		expect(() => parse(argv)).toThrow(/Unknown option/u);
	});
});

describe("unknown options", () => {
	it("refuses an option nothing defines", () => {
		expect(() => parse(["up", "--nope"])).toThrow(UsageError);
	});

	it("points at verb help when a verb is known", () => {
		expect(() => parse(["up", "--nope"])).toThrow(/hobo up --help/u);
	});

	it("points at top-level help when no verb has been seen", () => {
		expect(() => parse(["--nope"])).toThrow(/hobo --help/u);
	});

	it("carries remediation alongside the message", () => {
		try {
			parse(["up", "--nope"]);
			expect.unreachable("an unknown option must be refused");
		} catch (error) {
			expect(error).toBeInstanceOf(UsageError);
			expect((error as UsageError).remediation?.length).toBeGreaterThan(0);
		}
	});

	it("refuses a single dash as an unknown option", () => {
		expect(() => parse(["up", "-"])).toThrow(UsageError);
	});
});

describe("mutually exclusive revision selectors", () => {
	it("refuses --to together with --rollback", () => {
		expect(() => parse(["up", "--to", "rev-7", "--rollback"])).toThrow(
			UsageError,
		);
		expect(() => parse(["up", "--rollback", "--to", "rev-7"])).toThrow(
			/cannot be combined/u,
		);
	});

	it("accepts either one alone", () => {
		expect(parse(["up", "--to", "rev-7"]).flags.rollback).toBe(false);
		expect(parse(["up", "--rollback"]).flags.to).toBeNull();
		for (const selector of [["--rollback"], ["--to", "rev-7"]])
			expect(() => parse(["up", "--rotate-access", ...selector])).toThrow(
				/--rotate-access cannot be combined/u,
			);
		expect(parse(["up", "--rotate-access"]).flags.rotateAccess).toBe(true);
	});

	it("checks the combination after the whole line is parsed", () => {
		expect(() =>
			parse(["up", "--to", "rev-7", "--json", "--rollback"]),
		).toThrow(UsageError);
	});
});

describe("verb validation", () => {
	it("accepts a known verb", () => {
		expect(() => assertKnownVerb("up")).not.toThrow();
	});

	it("refuses an unknown verb", () => {
		expect(() => assertKnownVerb("upp")).toThrow(UsageError);
	});

	it("suggests the nearest verb for a near miss", () => {
		expect(unknownVerbMessage("upp")).toContain('Did you mean "up"');
	});

	it("always names what was typed", () => {
		expect(unknownVerbMessage("zzzz")).toContain('"zzzz"');
	});

	it("points at top-level help", () => {
		expect(unknownVerbMessage("zzzz")).toContain("hobo --help");
	});

	it("stays silent rather than guessing at a distant input", () => {
		expect(unknownVerbMessage("zzzz")).not.toMatch(/Did you mean/u);
	});

	it("tightens the suggestion threshold for short inputs", () => {
		expect(unknownVerbMessage("dveo")).not.toMatch(/Did you mean/u);
		expect(unknownVerbMessage("verifyy")).toMatch(/Did you mean/u);
	});

	it("suggests for a one-edit miss on a short verb", () => {
		expect(unknownVerbMessage("dev1")).toContain('Did you mean "dev"');
	});
});

describe("CLI startup", () => {
	it("returns global help and usage errors before dispatch", () => {
		expect(parseCliRequest(["--help"])).toEqual({
			result: {
				exitCode: 0,
				stdout: expect.stringMatching(/^HoBo CLI/u),
				stderr: "",
			},
		});
		expect(parseCliRequest(["--unknown-option"])).toEqual({
			result: {
				exitCode: 2,
				stdout: "",
				stderr: expect.stringContaining("--unknown-option"),
			},
		});
	});
	it("keeps verb-specific help and raw CI arguments for the selected command", () => {
		for (const args of [
			["plan", "--help"],
			["ci", "deploy", "--provision"],
			["cd", "camp", "list"],
			["cd", "approve", "promo_1"],
			["cd", "reject", "promo_1", "--reason", "unsafe"],
			["cd", "abort", "promo_1", "--reason", "error rate doubled"],
		]) {
			expect(parseCliRequest(args, { cwd: "/work" })).toEqual({
				request: parse(args),
			});
		}
	});
});

describe("local sign-out", () => {
	it("does not echo unexpected values", () => {
		expect(() => parse(["login", "--logout=untrusted"])).toThrow(
			/^--logout takes no value\.$/,
		);
	});
	it("keeps global flags and explicit home on login", () => {
		expect(
			parse(["login", "--logout", "--home", "/work/test", "--json"]).flags,
		).toMatchObject({ logout: true, home: "/work/test", json: true });
	});
	it.each([
		["up", "--logout"],
		["login", "--", "--logout"],
		["login", "logout"],
		["login", "--logout", "--home", ""],
		["login", "--logout", "--home", "a", "--home", "b"],
		["login", "--cwd", "a", "--logout", "--cwd", "b"],
		["login", "--logout", "--logout"],
		["login", "--logout", "extra"],
		["login", "--broker", "https://broker.example", "--logout"],
		["login", "--logout", "--broker-uri", "https://broker.example"],
		["login", "--relay", "https://relay.example", "--logout"],
	])("rejects ambiguous arguments %s %s", (...args) => {
		expect(() => parse(args)).toThrow(UsageError);
	});
});

it("keeps Yard enrollment review positional and refuses options from other commands", () => {
	const request = ["cd", "camp", "enroll", "restore", "review"];
	expect(parse([...request, "--json"]).args).toEqual(request.slice(1));
	for (const flag of ["--management", "--file", "--station"]) {
		expect(() => parse([...request, flag, "override"])).toThrow(UsageError);
	}
});

describe("hobo cd", () => {
	it("declares every delivery option and passes project and release options through", () => {
		expect(
			parse(["cd", "--json", "--camp", "prod", "status", "--limit=3"]),
		).toMatchObject({
			args: ["status"],
			flags: { json: true, subcommandOptions: { camp: "prod", limit: "3" } },
		});
		expect(
			parse(["cd", "--cwd", "/up", "up", "--project", "./cd", "-y"]),
		).toMatchObject({ cwd: "/up", args: ["up", "--project", "./cd", "-y"] });
		expect(parse(["cd", "propose", "--app", "web"]).args).toEqual([
			"propose",
			"--app",
			"web",
		]);
		expect(() => parse(["cd", "status", "--what-if"])).toThrow(
			RefusedOptionError,
		);
	});

	it("reads --format json as machine output", () => {
		expect(parse(["cd", "status", "--format", "json"]).flags.json).toBe(true);
		expect(parse(["cd", "status", "--format", "text"]).flags.json).toBe(false);
		expect(parse(["cd", "plan", "--format", "json"]).flags.json).toBe(true);
		expect(() => parse(["cd", "plan", "--format", "text"])).toThrow(UsageError);
	});

	it("replaces hobo deploy, and says what to run instead", () => {
		expect(() => assertKnownVerb("deploy")).toThrow(
			/"hobo deploy" was removed\. Use `hobo up` .* or `hobo cd promote`/u,
		);
	});
});
