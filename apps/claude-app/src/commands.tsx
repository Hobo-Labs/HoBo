import { useEffect, useMemo, useRef, useState } from "react";
import {
	EMPTY_SETTINGS,
	readSettings,
	type SettingsAccess,
	writeSettings,
} from "../config/command-settings.js";
import {
	type CommandCaller,
	type CommandOutcome,
	commandInput,
	runCommand,
} from "../core/command-run.js";
import type { Sampler } from "../core/compose-request.js";
import type { ParsedCommandSettings } from "./_generated/cue/claude_app/parse.js";
import { explainOutcome } from "./explain.js";
import { ReplyView } from "./reply-view.js";
import {
	groupByRole,
	matches,
	quoteArgs,
	tokenize,
	type VerbEffect,
	type VerbEntry,
} from "./verb-catalog.js";

const EFFECT_LABELS = {
	read: "Reads only",
	change: "Makes changes",
	destructive: "Removes resources",
} as const satisfies Record<VerbEffect, string>;

type Run = Readonly<{
	verb: string;
	args: readonly string[];
	outcome: CommandOutcome | null;
}>;

function OutcomeView({
	run,
	sample,
	onUse,
}: Readonly<{
	run: Run;
	sample: Sampler | null;
	onUse: (args: string) => void;
}>) {
	const [explained, setExplained] = useState<string | null>(null);
	const [explaining, setExplaining] = useState(false);
	const { outcome } = run;
	const command = `hobo ${run.verb}${run.args.length > 0 ? ` ${quoteArgs(run.args)}` : ""}`;
	if (outcome === null)
		return (
			<p data-slot="run-state" role="status" aria-busy="true">
				Running <code>{command}</code>
			</p>
		);
	const explain = () => {
		if (!sample) return;
		setExplaining(true);
		explainOutcome(sample, command, outcome)
			.then(setExplained)
			.finally(() => setExplaining(false));
	};
	return (
		<section data-slot="run" aria-live="polite">
			<p data-slot="run-command">
				<code>{command}</code>
			</p>
			{outcome.state === "done" ? (
				<ReplyView reply={outcome.reply} onUse={onUse} />
			) : null}
			{outcome.state === "text" ? (
				<pre data-slot="run-text" data-ok={outcome.ok}>
					{outcome.text}
				</pre>
			) : null}
			{outcome.state === "declined" ? (
				<p data-slot="notice" role="status">
					You declined this command in Claude, so it did not run.
				</p>
			) : null}
			{outcome.state === "stopped" ? (
				<p data-slot="notice" role="status">
					Stopped waiting. HoBo may still finish the command.
				</p>
			) : null}
			{outcome.state === "unavailable" ? (
				<p data-slot="notice" role="status">
					HoBo is not running in Claude Desktop. Check its extension, then try
					again.
				</p>
			) : null}
			{outcome.state === "failed" ? (
				<p data-slot="notice" role="alert">
					The call failed ({outcome.code}): {outcome.text}
				</p>
			) : null}
			{sample && (outcome.state === "done" || outcome.state === "text") ? (
				explained === null ? (
					<button type="button" disabled={explaining} onClick={explain}>
						{explaining ? "Asking Claude…" : "Explain with Claude"}
					</button>
				) : (
					<section data-slot="explanation">
						<h3>Claude’s reading</h3>
						{explained.split(/\n{2,}/u).map((paragraph) => (
							<p key={paragraph}>{paragraph}</p>
						))}
					</section>
				)
			) : null}
		</section>
	);
}

function VerbDetail({
	verb,
	caller,
	settings,
	sample,
	run,
	onRun,
	reveal,
}: Readonly<{
	verb: VerbEntry;
	caller: CommandCaller;
	settings: ParsedCommandSettings;
	sample: Sampler | null;
	run: Run | undefined;
	onRun: (run: Run) => void;
	reveal: boolean;
}>) {
	const detail = useRef<HTMLElement>(null);
	useEffect(() => {
		if (reveal) detail.current?.scrollIntoView?.({ block: "nearest" });
	}, [reveal]);
	const [argsText, setArgsText] = useState("");
	const [confirming, setConfirming] = useState(false);
	const controller = useRef<AbortController | null>(null);
	const running = run !== undefined && run.outcome === null;
	const start = () => {
		const args = tokenize(argsText);
		const abort = new AbortController();
		controller.current = abort;
		setConfirming(false);
		onRun({ verb: verb.name, args, outcome: null });
		runCommand(caller, verb.name, commandInput(args, settings), abort.signal)
			.then((outcome) => onRun({ verb: verb.name, args, outcome }))
			.finally(() => {
				if (controller.current === abort) controller.current = null;
			});
	};
	const submit = (event: React.FormEvent) => {
		event.preventDefault();
		if (running) return;
		if (verb.effect === "destructive" && !confirming) setConfirming(true);
		else start();
	};
	return (
		<section data-slot="verb-detail" aria-labelledby="verb-title" ref={detail}>
			<header data-slot="verb-head">
				<h2 id="verb-title">
					<code>hobo {verb.name}</code>
				</h2>
				<span data-slot="effect" data-effect={verb.effect}>
					{EFFECT_LABELS[verb.effect]}
				</span>
			</header>
			<p data-slot="verb-summary">{verb.summary}.</p>
			{verb.about.map((paragraph) => (
				<p key={paragraph} data-slot="verb-about">
					{paragraph}
				</p>
			))}
			{verb.terminalOnly ? (
				<div data-slot="terminal-only">
					<p>
						{verb.terminalOnly === "runs-until-stopped" ? (
							<>
								<code>hobo {verb.name}</code> runs until you stop it, so a call
								from here would never finish. Start it from a terminal and stop
								it with Ctrl+C.
							</>
						) : (
							<>
								<code>hobo {verb.name}</code> releases to your hosting with your
								own credentials, so HoBo refuses it as a call from here. Run it
								from a terminal in your project folder.
								{verb.terminalOnly === "owner-cd"
									? " To set up HoBo CD, ask Claude in a chat: HoBo asks you there privately."
									: null}
							</>
						)}
					</p>
				</div>
			) : (
				<form data-slot="verb-form" onSubmit={submit}>
					<label htmlFor="verb-args">Arguments</label>
					<input
						id="verb-args"
						name="args"
						autoComplete="off"
						spellCheck={false}
						value={argsText}
						placeholder={
							verb.examples[0] === undefined
								? "Optional"
								: `For example: ${quoteArgs(verb.examples[0])}`
						}
						onChange={(event) => {
							setArgsText(event.target.value);
							setConfirming(false);
						}}
					/>
					{verb.examples.length > 0 ? (
						<div data-slot="examples">
							<span id="examples-label">Examples</span>
							<ul aria-labelledby="examples-label">
								{verb.examples.map((example) => {
									const text = quoteArgs(example);
									return (
										<li key={text}>
											<button
												type="button"
												onClick={() => {
													setArgsText(text);
													setConfirming(false);
												}}
											>
												<code>{text}</code>
											</button>
										</li>
									);
								})}
							</ul>
						</div>
					) : null}
					{confirming ? (
						<div data-slot="confirm" role="alert">
							<p>
								<code>hobo {verb.name}</code>: {verb.summary}. Run it?
							</p>
							<button type="submit" data-slot="danger">
								Run hobo {verb.name}
							</button>
							<button type="button" onClick={() => setConfirming(false)}>
								Cancel
							</button>
						</div>
					) : (
						<div data-slot="verb-buttons">
							<button type="submit" data-slot="run-verb" disabled={running}>
								{running ? "Running…" : `Run hobo ${verb.name}`}
							</button>
							{running ? (
								<button
									type="button"
									onClick={() => controller.current?.abort()}
								>
									Stop
								</button>
							) : null}
						</div>
					)}
				</form>
			)}
			{verb.usage.length > 0 ? (
				<details data-slot="usage">
					<summary>Usage</summary>
					<pre>{verb.usage.join("\n")}</pre>
				</details>
			) : null}
			{run ? (
				<OutcomeView
					key={`${run.verb} ${quoteArgs(run.args)} ${run.outcome === null}`}
					run={run}
					sample={sample}
					onUse={(text) => {
						setArgsText(text);
						setConfirming(false);
					}}
				/>
			) : null}
		</section>
	);
}

function ProjectBar({
	settings,
	saving,
	onSave,
}: Readonly<{
	settings: ParsedCommandSettings;
	saving: string;
	onSave: (settings: ParsedCommandSettings) => void;
}>) {
	const [project, setProject] = useState(settings.project);
	const [camp, setCamp] = useState(settings.camp);
	useEffect(() => {
		setProject(settings.project);
		setCamp(settings.camp);
	}, [settings]);
	const save = () => {
		if (project !== settings.project || camp !== settings.camp)
			onSave({ ...settings, project, camp });
	};
	return (
		<section data-slot="project-bar" aria-label="Command target">
			<div>
				<label htmlFor="project-folder">Project folder</label>
				<input
					id="project-folder"
					spellCheck={false}
					autoComplete="off"
					value={project}
					placeholder="/Users/you/projects/my-app"
					onChange={(event) => setProject(event.target.value)}
					onBlur={save}
				/>
			</div>
			<div>
				<label htmlFor="project-camp">Camp</label>
				<input
					id="project-camp"
					spellCheck={false}
					autoComplete="off"
					value={camp}
					placeholder="Default"
					onChange={(event) => setCamp(event.target.value)}
					onBlur={save}
				/>
			</div>
			<p data-slot="saved" role="status">
				{saving}
			</p>
		</section>
	);
}

export type CommandFocus = Readonly<{ verb: string }>;

export function Commands({
	caller,
	verbs,
	sample = null,
	access = null,
	focus = null,
}: Readonly<{
	caller: CommandCaller;
	verbs: readonly VerbEntry[];
	sample?: Sampler | null;
	access?: SettingsAccess | null;
	focus?: CommandFocus | null;
}>) {
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(
		verbs.find((verb) => verb.name === "doctor")?.name ?? verbs[0]?.name,
	);
	const [picked, setPicked] = useState(false);
	const pick = (name: string) => {
		setSelected(name);
		setPicked(true);
	};
	useEffect(() => {
		if (focus && verbs.some((verb) => verb.name === focus.verb)) {
			setQuery("");
			setSelected(focus.verb);
			setPicked(true);
		}
	}, [focus, verbs]);
	const [settings, setSettings] = useState(EMPTY_SETTINGS);
	const [saving, setSaving] = useState("");
	const [runs, setRuns] = useState<ReadonlyMap<string, Run>>(new Map());
	useEffect(() => {
		if (!access) return;
		readSettings(access)
			.then(setSettings)
			.catch(() => setSaving("Saved settings could not be read."));
	}, [access]);
	const groups = useMemo(
		() => groupByRole(verbs.filter((verb) => matches(verb, query))),
		[verbs, query],
	);
	const verb = verbs.find((entry) => entry.name === selected);
	const save = (next: ParsedCommandSettings) => {
		setSettings(next);
		if (!access) return;
		writeSettings(access, next)
			.then(() => setSaving("Saved"))
			.catch(() => setSaving("These settings could not be saved."));
	};
	return (
		<div data-slot="commands">
			<ProjectBar settings={settings} saving={saving} onSave={save} />
			<div data-slot="commands-body">
				<nav data-slot="verb-index" aria-label="HoBo commands">
					<input
						type="search"
						aria-label="Find a command"
						placeholder="Find a command"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
					{groups.length === 0 ? (
						<p data-slot="empty">No command matches “{query}”.</p>
					) : null}
					{groups.map((group) => (
						<section key={group.role} aria-labelledby={`role-${group.role}`}>
							<h3 id={`role-${group.role}`}>{group.label}</h3>
							<ul>
								{group.verbs.map((entry) => (
									<li key={entry.name}>
										<button
											type="button"
											aria-current={entry.name === selected || undefined}
											onClick={() => pick(entry.name)}
										>
											<code>{entry.name}</code>
											<span>{entry.summary}</span>
										</button>
									</li>
								))}
							</ul>
						</section>
					))}
				</nav>
				{verb ? (
					<VerbDetail
						key={verb.name}
						verb={verb}
						caller={caller}
						settings={settings}
						sample={sample}
						run={runs.get(verb.name)}
						onRun={(run) =>
							setRuns((current) => new Map(current).set(run.verb, run))
						}
						reveal={picked}
					/>
				) : null}
			</div>
		</div>
	);
}
