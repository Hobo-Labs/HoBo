import { resolve } from "node:path";

import { toJson } from "@bufbuild/protobuf";
import {
	type CodegenEngine,
	CodegenError,
	CodegenReportSchema,
	describeTrainables,
	runCodegen,
	selectProjectCodegenEngine,
	TrainableStubSchema,
} from "@hobo/codegen";
import type { JsonObject } from "@hobo/core";
import type { CommandModule } from "../shell/registry.js";
import { codegenFailure } from "./codegen-failure.js";

export interface StubCommandOptions {
	readonly engine?: CodegenEngine;
}

export function createStubCommand(
	options: StubCommandOptions = {},
): CommandModule<"stub"> {
	return {
		run: async ({ context, flags }) => {
			const projectRoot = resolve(context.projectDir ?? context.cwd);
			try {
				const engine =
					options.engine ?? (await selectProjectCodegenEngine(projectRoot));
				const result = await runCodegen(
					{ projectRoot, check: flags.check },
					{ engine },
				);
				const stubs = await describeTrainables(engine, projectRoot);
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo stub ok (${stubs.length} contract-backed trainable stubs)`,
					data: {
						command: "stub",
						trainables: stubs.map((stub) => toJson(TrainableStubSchema, stub)),
						...(toJson(CodegenReportSchema, result) as JsonObject),
					},
				};
			} catch (error) {
				if (error instanceof CodegenError) return codegenFailure("stub", error);
				throw error;
			}
		},
	};
}
