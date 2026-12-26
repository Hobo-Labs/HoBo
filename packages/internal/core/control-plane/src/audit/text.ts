import { createProviderRedactor } from "@hobo/redaction";
import { checkPlainPrincipal } from "../_generated/cue/audit/parse.js";
import { checkProjectId } from "../_generated/cue/organizations/parse.js";

const MAX_TEXT = 512;

const redact = createProviderRedactor({
	patterns: [
		/(?<![A-Za-z0-9])(?:(?:AKIA|ASIA)[A-Z0-9]{16}|(?:gh[ur]|npm)_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{35})/g,
	],
});

export const auditText = (text: string) => redact(text, MAX_TEXT);

function nameText(name: string): string {
	const apart = name.replaceAll(":", "/");
	return auditText(apart) === apart ? name : auditText(apart);
}

export const auditProject = (id: string) =>
	checkProjectId(id).ok ? nameText(id) : auditText(id);

export const auditPrincipal = (id: string) =>
	checkPlainPrincipal(id).ok ? nameText(id) : auditText(id);
