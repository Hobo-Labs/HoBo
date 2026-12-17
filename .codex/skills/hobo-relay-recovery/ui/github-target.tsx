import { useRef, useState } from "react";
import type { GithubView } from "../scripts/github-journey.mts";
import {
	accountPattern,
	appPath,
	repositoryPattern,
} from "../scripts/github-names.mts";
import { Collection } from "./collection";
import { post } from "./transport";

export function TargetEditor({
	value,
	app,
	offline,
	changed,
	cancel,
}: {
	value: GithubView;
	app: string;
	offline: boolean;
	changed: () => Promise<void>;
	cancel: () => void;
}) {
	const [account, repository] = value.repo.split("/");
	const sameApp = app.toLowerCase() === (value.slug ?? "").toLowerCase();
	const prior =
		value.previous?.slug.toLowerCase() === app.toLowerCase()
			? value.previous
			: undefined;
	const [busy, setBusy] = useState(false);
	const [message, notify] = useState("");
	const lock = useRef(false);
	async function choose(values: Record<string, string>) {
		if (lock.current) return;
		if (values.runners === "organization" && (!values.app || !values.owner)) {
			notify(
				"Choose the existing App and its registered owner to check organization runner access.",
			);
			return;
		}
		lock.current = true;
		setBusy(true);
		notify("");
		try {
			await post("/github/target", {
				selection: value.selection,
				target: {
					repo: values.account + "/" + values.repository,
					ownerType: values.kind === "auto" ? undefined : values.kind,
					slug: values.app?.match(appPath)?.[1],
					appOwner: values.owner || undefined,
					organizationRunners:
						values.runners === "organization" ? true : undefined,
				},
			});
			cancel();
		} catch (error) {
			notify(
				error instanceof Error && error.message === "409"
					? "Setup changed or a check is running. Wait for the current step to finish and try again."
					: "Couldn’t confirm the saved selection. Check the current repository before retrying.",
			);
		} finally {
			await changed();
			lock.current = false;
			setBusy(false);
		}
	}
	return (
		<>
			<p className="hobo-muted">
				Choose where the App should work. The connected store and release
				checkout{value.checkout && " (" + value.checkout + ")"} stay the same.
			</p>
			<Collection
				initial={{
					account,
					repository,
					kind: value.ownerType ?? "auto",
					app,
					owner: (sameApp ? value.appOwner : undefined) ?? prior?.owner ?? "",
					runners: (
						sameApp && (value.slug || value.appOwner)
							? value.organizationRunners
							: prior?.organizationRunners
					)
						? "organization"
						: "standard",
				}}
				items={[
					{
						name: "account",
						title: "GitHub account",
						hint: "Organization or personal username.",
						rule: [
							accountPattern,
							"Enter a GitHub username or organization name without @.",
						],
					},
					{
						name: "repository",
						title: "Repository",
						hint: "Use the repository name by itself.",
						rule: [
							repositoryPattern,
							"Enter only the repository name without a path or .git suffix.",
						],
					},
					{
						name: "kind",
						title: "Account type",
						hint: "Detect automatically unless you want to require a match.",
						choices: [
							["auto", "Auto"],
							["Organization", "Organization"],
							["User", "Personal"],
						],
					},
					{
						name: "app",
						title: "Existing GitHub App (optional)",
						hint: "Use the App name from its link, or paste the GitHub App URL. Leave blank to use the saved App.",
						optional: true,
						rule: [
							appPath,
							"Enter an App slug or a link like https://github.com/apps/example.",
						],
					},
					{
						name: "owner",
						title: "App owner (optional)",
						hint: "Only needed if a different account registered the App.",
						optional: true,
						rule: [
							accountPattern,
							"Enter a GitHub username or organization without @.",
						],
					},
					{
						name: "runners",
						title: "Existing App permissions",
						hint: "Match the permissions already granted on GitHub. This does not grant new access.",
						choices: [
							["standard", "Standard"],
							["organization", "Includes organization runners"],
						],
					},
				]}
				label="Save and check"
				busy={busy || offline}
				send={(values) => void choose(values)}
				cancel={cancel}
			/>
			{message && <p role="alert">{message}</p>}
		</>
	);
}
