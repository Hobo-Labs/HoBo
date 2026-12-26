import {
	checkRecoveryEvidence,
	type ParsedRecoveryEvidence,
} from "@hobo/control-plane";

export type RecoveryFlags =
	| {
			readonly ok: true;
			readonly evidence: readonly ParsedRecoveryEvidence[];
	  }
	| { readonly ok: false; readonly message: string };

const RESOURCE_NAME = /^[\w.-]{1,200}$/u;

export function parseRecoveryFlags(values: readonly string[]): RecoveryFlags {
	const evidence = new Map<string, ParsedRecoveryEvidence>();
	for (const value of values) {
		const separator = value.indexOf("=");
		const resourceId = value.slice(0, Math.max(separator, 0));
		const label = RESOURCE_NAME.test(resourceId) ? resourceId : "<resource>";
		const checked = checkRecoveryEvidence({
			resourceId,
			statement: value.slice(separator + 1),
		});
		if (!checked.ok)
			return {
				ok: false,
				message: `--recovery ${label} needs backup:<reference>, rollback:<reference> or waiver:<reason>. A reference cannot contain spaces, "@", "?" or "#".`,
			};
		if (evidence.has(resourceId))
			return {
				ok: false,
				message: `--recovery names ${label} more than once.`,
			};
		evidence.set(resourceId, checked.value);
	}
	return { ok: true, evidence: [...evidence.values()] };
}
