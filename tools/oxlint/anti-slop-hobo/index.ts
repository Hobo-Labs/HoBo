import { eslintCompatPlugin } from "@oxlint/plugins";

import { requireLoopbackGuardRule } from "./rules/require-loopback-guard.ts";

const antiSlopHoboPlugin = eslintCompatPlugin({
	meta: { name: "anti-slop-hobo" },
	rules: {
		"require-loopback-guard": requireLoopbackGuardRule,
	},
});

export default antiSlopHoboPlugin;
