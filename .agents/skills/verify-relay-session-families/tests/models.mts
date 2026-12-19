import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelCheck } from "../../../../scripts/lib/model-check.mts";

const NAME = "RelaySessionFamilies";
const scratch = mkdtempSync(join(tmpdir(), "hobo-relay-session-model-"));
const read = (extension: string) =>
	readFileSync(
		new URL(`../models/${NAME}.${extension}`, import.meta.url),
		"utf8",
	);
const source = read("tla");
const config = read("cfg");
const check = createModelCheck(scratch, NAME);

function mutate(
	label: string,
	invariant: string,
	before: string,
	after: string,
) {
	assert.equal(source.split(before).length, 2, label);
	check(label, source.replace(before, after), config, invariant);
}

function witness(unreachable: string) {
	check(
		`Witness${unreachable}`,
		source,
		`${config}\nINVARIANT ${unreachable}\n`,
		unreachable,
	);
}

try {
	check(NAME, source, config);
	mutate(
		"ForgetRedeemedCode",
		"CodeRedeemedOnce",
		"ELSE /\\ usedCodes' = usedCodes \\cup {c}",
		"ELSE /\\ usedCodes' = usedCodes",
	);
	mutate(
		"KeepReplayedCodeFamily",
		"ReplayedFamilyUnusable",
		"THEN /\\ revoked' = revoked \\cup {c}",
		"THEN /\\ revoked' = revoked",
	);
	mutate(
		"KeepReplayedRefreshFamily",
		"ReplayedFamilyUnusable",
		"THEN /\\ revoked' = revoked \\cup {t.family}",
		"THEN /\\ revoked' = revoked",
	);
	mutate(
		"ReuseRefreshToken",
		"ReplayedFamilyUnusable",
		"ELSE /\\ usedTokens' = usedTokens \\cup {t.id}",
		"ELSE /\\ usedTokens' = usedTokens",
	);
	mutate(
		"AccessIgnoresFamily",
		"ReplayedFamilyUnusable",
		"Usable(a) == a.family \\notin revoked /\\ a.origin >= epoch",
		"Usable(a) == a.origin >= epoch",
	);
	mutate(
		"AccessIgnoresEpoch",
		"SignedOutUnusable",
		"Usable(a) == a.family \\notin revoked /\\ a.origin >= epoch",
		"Usable(a) == a.family \\notin revoked",
	);
	mutate(
		"AccessChecksIssueTime",
		"SignedOutUnusable",
		"Usable(a) == a.family \\notin revoked /\\ a.origin >= epoch",
		"Usable(a) == a.family \\notin revoked /\\ a.issuedAt >= epoch",
	);
	mutate(
		"RefreshIgnoresEpoch",
		"NoTokenAfterSignOut",
		"  /\\ t.origin >= epoch\n  /\\ t.family",
		"  /\\ TRUE\n  /\\ t.family",
	);
	mutate(
		"RedeemIgnoresEpoch",
		"NoTokenAfterSignOut",
		"  /\\ codeIssuedAt[c] >= epoch\n",
		"  /\\ TRUE\n",
	);
	mutate(
		"RotationRestartsFamily",
		"SignedOutUnusable",
		"            /\\ Issue(t.family, t.origin)",
		"            /\\ Issue(t.family, now)",
	);
	mutate(
		"UnlockedSignOut",
		"EpochMonotonic",
		'/\\ phase[w] = "idle" /\\ lock = "none"',
		'/\\ phase[w] = "idle"',
	);
	mutate(
		"CommitIgnoresStart",
		"SignOutHolds",
		"/\\ epoch' = Max(snapshot[w], started[w] + 1)",
		"/\\ epoch' = snapshot[w]",
	);
	witness("NoReplay");
	witness("NoRotation");
	witness("NoSignOut");
	witness("NoUsableAfterSignOut");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
