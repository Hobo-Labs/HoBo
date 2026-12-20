import type {
	FetchHandler,
	HoboRuntimeHost,
	PrivateServeResult,
	RuntimeEnsureContext,
	RuntimeEnsureResult,
	ServePrivateContext,
} from "@hobo/core";
import { environmentOverlay } from "@hobo/core/scoped-overlay";

export function createLocalRuntimeHost(): HoboRuntimeHost {
	return {
		kind: "local",
		async ensure(ctx: RuntimeEnsureContext): Promise<RuntimeEnsureResult> {
			ctx.emitProgress?.("hobo: local runtime host ready (in-process)");
			return {
				kind: "local",
				ready: true,
				notes: [
					"local host ready (process-local mesh + in-process private components)",
				],
				details: { isolateBoundary: "in_process" },
			};
		},
		async servePrivate(ctx: ServePrivateContext): Promise<PrivateServeResult> {
			const handlers = new Map<string, FetchHandler>();
			for (const component of ctx.privateComponents) {
				if (!component.handler) {
					throw new Error(
						`runtime-local: private '${component.resourceName}' requires an in-process handler`,
					);
				}
				handlers.set(component.resourceName, component.handler);
			}
			const environment = environmentOverlay().open({ ...ctx.bindleEnv });
			return {
				kind: "local",
				handlers,
				isolation: {
					isolateBoundary: "in_process",
					privateSandboxes: 0,
					details: { privateHandlers: handlers.size },
				},
				close: async () => {
					environment.close();
				},
			};
		},
	};
}

export async function ensureLocalRuntime(
	ctx: RuntimeEnsureContext,
): Promise<RuntimeEnsureResult> {
	return createLocalRuntimeHost().ensure(ctx);
}
