import type { HttpTransport } from "@hobo/core";
import type { PublisherConfig } from "../config.js";
import { GitopsError } from "../errors.js";
import type { EngineDocumentRef } from "../render.js";
import {
	type EngineVerdict,
	observeArgoApplicationsBySelector,
	observeEngine,
	triggerArgoSync,
} from "./index.js";

export type EngineTarget =
	| Readonly<{ name: string; namespace?: string }>
	| Readonly<{ selector: string; namespace?: string }>;

const SYNC_REFUSED = new Set<string>([
	"gitops-config-invalid",
	"gitops-credential-missing",
	"gitops-host-auth-failed",
]);

export function targetRef(
	rendered: EngineDocumentRef,
	target: EngineTarget | undefined,
): EngineDocumentRef {
	if (target === undefined) return rendered;
	return {
		apiVersion: rendered.apiVersion,
		kind: rendered.kind,
		name: "selector" in target ? target.selector : target.name,
		namespace: target.namespace ?? rendered.namespace,
	};
}

export async function observeTarget(
	input: Readonly<{
		config: PublisherConfig;
		ref: EngineDocumentRef;
		target: EngineTarget | undefined;
		revision: string;
		triggerSync: boolean;
		http: HttpTransport;
		token: () => Promise<string>;
	}>,
): Promise<EngineVerdict> {
	const { config, ref, target, revision, triggerSync, http, token } = input;
	if (target !== undefined && "selector" in target)
		return observeArgoApplicationsBySelector(
			config,
			target.selector,
			revision,
			http,
			token,
			{ appNamespace: ref.namespace, triggerSync },
		);
	const verdict = await observeEngine(config, ref, revision, http, token);
	if (!triggerSync || verdict.state !== "converging") return verdict;
	if (verdict.reason?.code !== "gitops-engine-not-converged") return verdict;
	try {
		await triggerArgoSync(config, ref.name, revision, http, token, {
			appNamespace: ref.namespace,
		});
	} catch (error) {
		if (error instanceof GitopsError && !SYNC_REFUSED.has(error.code))
			return verdict;
		throw error;
	}
	return observeEngine(config, ref, revision, http, token);
}
