import type { ParsedCommandReply } from "./_generated/cue/claude_app/parse.js";

export type OwnerHandoff = Readonly<{
	action: string;
	rerun: boolean;
	steps: readonly string[];
}>;

const OWNER_STEPS: readonly (readonly [
	marker: string,
	action: string,
	rerun: boolean,
])[] = [
	["relay_login", "sign in to the HoBo relay", false],
	["choose_secret_store", "connect your secret store", true],
	["HOBO_OWNER_SIGN_IN", "connect your secret store", true],
	["capture_secret", "store the credential HoBo needs", true],
	["store_owner_entries", "store the credential HoBo needs", true],
];

const isOwnerStep = (text: string) =>
	OWNER_STEPS.some(([marker]) => text.includes(marker));

export function ownerHandoff(reply: ParsedCommandReply): OwnerHandoff | null {
	const steps = reply.remediation ?? [];
	const texts = reply.ok ? steps : [reply.message, ...steps];
	const found = OWNER_STEPS.find(([marker]) =>
		texts.some((text) => text.includes(marker)),
	);
	if (found === undefined) return null;
	return {
		action: found[1],
		rerun: found[2],
		steps: steps.filter((step) => !isOwnerStep(step)),
	};
}
