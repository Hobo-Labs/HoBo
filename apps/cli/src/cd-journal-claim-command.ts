import {
	JournalMemberNotClaimableError,
	type JournalMemberProvisioner,
	prepareJournalClaim,
} from "@hobo/cd";
import { hasSecretStoreLocator, type OpenedSecretStore } from "@hobo/ci";
import type { CommandResult } from "@hobo/commands";
import { NeonProviderError } from "@hobo/data-neon";
import { defaultJournalProvisioners } from "./cd-journal-provisioners.js";
import { openOwnerJournalStore } from "./cd-owner-journal.js";
import { cdUsage } from "./cd-render.js";

export const CD_JOURNAL_CLAIM_USAGE = "hobo cd journal claim <member>";

export type JournalClaimDeps = Readonly<{
	openStore?: () => Promise<OpenedSecretStore | undefined>;
	provisioners?: readonly JournalMemberProvisioner[];
}>;

export async function runJournalClaim(
	args: readonly string[],
	context: Readonly<{
		env: Readonly<Record<string, string | undefined>>;
		cwd: string;
	}>,
	deps: JournalClaimDeps = {},
): Promise<CommandResult> {
	const [action, member, ...extra] = args;
	if (action !== "claim" || !member || extra.length > 0)
		return cdUsage({
			code: "HOBO_CD_USAGE",
			subcommand: "journal claim",
			message: "Name one member of the CD journal's fleet, such as journal-1.",
			usage: [CD_JOURNAL_CLAIM_USAGE],
		});
	if (
		deps.openStore === undefined &&
		!hasSecretStoreLocator(context.cwd, context.env)
	)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_CD_JOURNAL_NOT_CLAIMABLE",
			message:
				"This project has no secret store, so HoBo has no journal database here to claim. Run hobo cd up to choose a store and create the journal.",
			remediation: ["hobo cd up"],
		};
	const store = await openOwnerJournalStore(
		context.env,
		context.cwd,
		deps.openStore,
	);
	try {
		const step = await prepareJournalClaim({
			store,
			provisioners: deps.provisioners ?? defaultJournalProvisioners(),
			member,
		});
		const expiresAt = new Date(step.expiresAtMs).toISOString();
		const steps = [
			`Open the link and choose who will own the database. ${step.member} then stops working.`,
			`Copy the new connection string from its new owner's account into ${step.connectionEntry} in your secret store.`,
		];
		return {
			ok: true,
			status: "ok",
			code: "HOBO_CD_JOURNAL_CLAIM",
			message: [
				`The claim link for ${step.member} is in your secret store at ${step.linkEntry}. It works until ${expiresAt}.`,
				...steps,
			].join("\n"),
			remediation: steps,
			data: { command: "cd", subcommand: "journal claim", ...step },
		};
	} catch (error) {
		if (
			error instanceof JournalMemberNotClaimableError ||
			error instanceof NeonProviderError
		)
			return {
				ok: false,
				status: "refused",
				code: "HOBO_CD_JOURNAL_NOT_CLAIMABLE",
				message: `HoBo could not make a claim link: ${error.message}`,
				remediation: [CD_JOURNAL_CLAIM_USAGE],
			};
		throw error;
	}
}
