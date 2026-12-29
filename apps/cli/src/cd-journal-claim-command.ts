import {
	JournalMemberNotClaimableError,
	type JournalMemberProvisioner,
	prepareJournalClaim,
} from "@hobo/cd";
import {
	hasSecretStoreLocator,
	type OpenedSecretStore,
	type StoreSignOut,
} from "@hobo/ci-cli";
import type { CommandResult } from "@hobo/commands";
import { NeonProviderError } from "@hobo/data-neon";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import { defaultJournalProvisioners } from "./cd-journal-provisioners.js";
import { openOwnerJournalStore } from "./cd-owner-journal.js";
import { cdUsage } from "./cd-render.js";
import type { OwnerSignIn } from "./owner-store-session.js";

export const CD_JOURNAL_CLAIM_USAGE = "hobo cd journal claim <member>";

export type JournalClaimDeps = Readonly<{
	openStore?: () => Promise<OpenedSecretStore | undefined>;
	provisioners?: readonly JournalMemberProvisioner[];
	signIn?: OwnerSignIn;
}>;

type ClaimContext = Readonly<{
	env: Readonly<Record<string, string | undefined>>;
	cwd: string;
}>;

const savedSignInStore = (context: ClaimContext, deps: JournalClaimDeps) =>
	openOwnerJournalStore(context.env, context.cwd, deps.openStore).catch(
		() => undefined,
	);

async function signedInStore(
	{ cwd }: ClaimContext,
	deps: JournalClaimDeps,
	vault: TrustedVault,
): Promise<OpenedSecretStore | CommandResult> {
	const signIn =
		deps.signIn ?? (await import("./local-containers.js")).terminalSignIn;
	const outcome = await signIn({ cwd, vault, family: "cd" });
	if (outcome.kind === "owner" && outcome.owner.opened !== undefined)
		return outcome.owner.opened;
	const refusal =
		outcome.kind === "refused"
			? outcome
			: {
					code: "HOBO_CD_JOURNAL_STORE_SIGN_IN",
					message:
						"HoBo is not signed in to your secret store. Run this command in a terminal, where it can ask you to sign in.",
					remediation: [CD_JOURNAL_CLAIM_USAGE],
				};
	return {
		ok: false,
		status: "refused",
		code: refusal.code,
		message: refusal.message,
		remediation: [...refusal.remediation],
	};
}

export async function runJournalClaim(
	args: readonly string[],
	context: ClaimContext,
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
	const saved = await savedSignInStore(context, deps);
	if (saved !== undefined) return issueClaimLink(saved, member, deps);
	const vault = createTrustedVault();
	try {
		const store = await signedInStore(context, deps, vault);
		if (!("port" in store)) return store;
		let result: CommandResult;
		let ended: StoreSignOut | undefined;
		try {
			result = await issueClaimLink(store, member, deps);
		} finally {
			ended = await store.signOut?.().catch(() => ({
				signedOut: false as const,
				code: "unavailable",
			}));
		}
		if (ended === undefined || ended.signedOut) return result;
		return {
			...result,
			message: `${result.message}\nHoBo could not confirm that it signed out of your secret store (${ended.code}). That sign-in ends when it expires.`,
		};
	} finally {
		vault.clear();
	}
}

async function issueClaimLink(
	store: OpenedSecretStore,
	member: string,
	deps: JournalClaimDeps,
): Promise<CommandResult> {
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
