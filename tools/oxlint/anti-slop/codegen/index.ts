import { eslintCompatPlugin } from "@oxlint/plugins";

import { noUnsafeSourceInterpolationRule } from "./rules/no-unsafe-source-interpolation.ts";

const antiSlopCodegenPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-codegen" },
	rules: {
		"no-unsafe-source-interpolation": noUnsafeSourceInterpolationRule,
	},
});

export default antiSlopCodegenPlugin;
