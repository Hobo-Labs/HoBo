import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type {
	HoboRuntimeHost,
	PrivateServeResult,
	RuntimeEnsureContext,
	RuntimeEnsureResult,
	ServePrivateContext,
} from "@hobo/core";

import {
	bootWasmtimeSandbox,
	ensureIsolatedWasmToolchain,
	preparePrivateWasmComponent,
	type WasmtimeSandbox,
} from "./sandbox.js";

export interface WasmDependencySpec {
	readonly resourceName: string;
	readonly source: string;
}

export interface WasmRuntimeHostOptions {
	readonly compiler?: "cranelift" | "winch";
	readonly wasmDependencies?: readonly WasmDependencySpec[];
}

function resolveWasmSource(projectDir: string, source: string): string {
	if (isAbsolute(source) || source.startsWith("file:")) {
		return source.replace(/^file:\/\//, "");
	}
	return join(projectDir, source);
}

export function createWasmRuntimeHost(
	options: WasmRuntimeHostOptions = {},
): HoboRuntimeHost {
	return {
		kind: "wasm",
		async ensure(ctx: RuntimeEnsureContext): Promise<RuntimeEnsureResult> {
			const toolchain = await ensureIsolatedWasmToolchain({
				hoboHome: ctx.hoboHome,
				...(ctx.env !== undefined ? { env: ctx.env } : undefined),
				...(ctx.emitProgress !== undefined
					? { emitProgress: ctx.emitProgress }
					: undefined),
			});
			return {
				kind: "wasm",
				ready: true,
				notes: [...toolchain.notes],
				details: {
					wasmtimeVersion: toolchain.wasmtime.version,
					jcoVersion: toolchain.jco.version,
				},
			};
		},
		async servePrivate(ctx: ServePrivateContext): Promise<PrivateServeResult> {
			const emit = ctx.emitProgress ?? (() => {});
			const compiler =
				options.compiler ??
				(ctx.env ?? process.env).HOBO_WASM_COMPILER ??
				"cranelift";
			if (compiler !== "cranelift" && compiler !== "winch")
				throw new Error("HOBO_WASM_COMPILER must be cranelift or winch");
			const toolchain = await ensureIsolatedWasmToolchain({
				hoboHome: ctx.hoboHome,
				...(ctx.env !== undefined ? { env: ctx.env } : undefined),
				emitProgress: emit,
			});
			const sandboxes: WasmtimeSandbox[] = [];
			const handlers = new Map<
				string,
				(input: Request) => Response | Promise<Response>
			>();
			const dependencies = (options.wasmDependencies ?? []).map((dep) => {
				const wasmPath = resolveWasmSource(ctx.projectDir, dep.source);
				if (!existsSync(wasmPath))
					throw new Error(
						`wasm dependency '${dep.resourceName}' source not found: ${wasmPath}`,
					);
				return {
					resourceName: dep.resourceName,
					wasmPath,
					projectDir: ctx.projectDir,
				};
			});
			const start = async (
				component: ServePrivateContext["privateComponents"][number],
			) => {
				const wasmPath =
					component.wasmPath ??
					(
						await preparePrivateWasmComponent({
							projectDir: component.projectDir,
							resourceName: component.resourceName,
							jcoBin: toolchain.jco.binPath,
							hoboHome: ctx.hoboHome,
							...(component.modulePath !== undefined
								? { modulePath: component.modulePath }
								: undefined),
							emitProgress: emit,
						})
					).wasmPath;
				return bootWasmtimeSandbox({
					resourceName: component.resourceName,
					wasmPath,
					wasmtimeBin: toolchain.wasmtime.binPath,
					compiler,
					emitProgress: emit,
				});
			};
			try {
				for (const group of [dependencies, ctx.privateComponents]) {
					for (let index = 0; index < group.length; index += 2) {
						const settled = await Promise.allSettled(
							group.slice(index, index + 2).map(start),
						);
						for (const item of settled)
							if (item.status === "fulfilled") sandboxes.push(item.value);
						for (const item of settled) {
							if (item.status === "rejected") throw item.reason;
							const sandbox = item.value;
							handlers.set(sandbox.resourceName, sandbox.invoke);
							if (group === dependencies)
								emit(
									`hobo: wasm dependency ${sandbox.resourceName} from ${sandbox.wasmPath} (pid=${sandbox.pid})`,
								);
						}
					}
				}
			} catch (error) {
				await Promise.all(sandboxes.map((s) => s.terminate()));
				throw error;
			}

			return {
				kind: "wasm",
				handlers,
				isolation: {
					isolateBoundary: "wasmtime_process",
					privateSandboxes: sandboxes.length,
					details: {
						wasmtimeVersion: toolchain.wasmtime.version,
						wasmPaths: sandboxes.map((s) => s.wasmPath),
						dependencyCount: options.wasmDependencies?.length ?? 0,
					},
				},
				close: async () => {
					await Promise.all(sandboxes.map((s) => s.terminate()));
				},
			};
		},
	};
}

export async function ensureWasmRuntime(
	ctx: RuntimeEnsureContext,
): Promise<RuntimeEnsureResult> {
	return createWasmRuntimeHost().ensure(ctx);
}
