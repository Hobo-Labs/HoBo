const AGENT_TOOL_COPIES = [
	".agent",
	".agents",
	".claude",
	".codex",
	".continue",
	".cursor",
	".gemini",
	".github/skills",
	".opencode",
	".pi",
	".roo",
	".windsurf",
];

const TOOL_STATE = [
	".impeccable",
	".optimizexp",
	".serena",
	".tools",
	".worktrees",
	"test/output",
];

const VENDORED = [
	"external",
	"examples/convex-swaghaus",
	"tools/oxlint/anti-slop",
];

const UNCHANGED_UPSTREAM_TEMPLATE_DIRECTORIES = [
	"examples/wasp-opensaas/app/src/admin/dashboards/analytics",
	"examples/wasp-opensaas/app/src/admin/dashboards/users",
	"examples/wasp-opensaas/app/src/admin/elements/calendar",
	"examples/wasp-opensaas/app/src/admin/elements/ui-elements",
	"examples/wasp-opensaas/app/src/auth",
	"examples/wasp-opensaas/app/src/client/components/NavBar",
	"examples/wasp-opensaas/app/src/demo-ai-app",
	"examples/wasp-opensaas/app/src/file-upload",
	"examples/wasp-opensaas/app/src/landing-page",
	"examples/wasp-opensaas/app/src/payment/lemonSqueezy",
	"examples/wasp-opensaas/app/src/shared",
];

const UNCHANGED_UPSTREAM_TEMPLATE_FILES = [
	"examples/wasp-opensaas/app/src/admin/layout/Breadcrumb.tsx",
	"examples/wasp-opensaas/app/src/admin/layout/DefaultLayout.tsx",
	"examples/wasp-opensaas/app/src/admin/layout/Header.tsx",
	"examples/wasp-opensaas/app/src/admin/layout/LoadingSpinner.tsx",
	"examples/wasp-opensaas/app/src/admin/layout/SidebarLinkGroup.tsx",
	"examples/wasp-opensaas/app/src/analytics/analytics.wasp.ts",
	"examples/wasp-opensaas/app/src/analytics/env.ts",
	"examples/wasp-opensaas/app/src/analytics/operations.ts",
	"examples/wasp-opensaas/app/src/analytics/providers/googleAnalyticsUtils.ts",
	"examples/wasp-opensaas/app/src/client/Main.css",
	"examples/wasp-opensaas/app/src/client/components/NotFoundPage.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/accordion.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/alert.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/avatar.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/button.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/card.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/checkbox.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/dialog.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/dropdown-menu.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/label.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/progress.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/select.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/separator.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/sheet.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/switch.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/textarea.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/toast.tsx",
	"examples/wasp-opensaas/app/src/client/components/ui/toaster.tsx",
	"examples/wasp-opensaas/app/src/client/hooks/use-toast.ts",
	"examples/wasp-opensaas/app/src/client/hooks/useDebounce.ts",
	"examples/wasp-opensaas/app/src/client/hooks/useIsLandingPage.ts",
	"examples/wasp-opensaas/app/src/client/utils.ts",
	"examples/wasp-opensaas/app/src/env.ts",
	"examples/wasp-opensaas/app/src/payment/CheckoutResultPage.tsx",
	"examples/wasp-opensaas/app/src/payment/PricingPage.tsx",
	"examples/wasp-opensaas/app/src/payment/env.ts",
	"examples/wasp-opensaas/app/src/payment/errors.ts",
	"examples/wasp-opensaas/app/src/payment/operations.ts",
	"examples/wasp-opensaas/app/src/payment/paths.ts",
	"examples/wasp-opensaas/app/src/payment/payment.wasp.ts",
	"examples/wasp-opensaas/app/src/payment/paymentProcessor.ts",
	"examples/wasp-opensaas/app/src/payment/paymentProcessorPlans.ts",
	"examples/wasp-opensaas/app/src/payment/polar/checkoutUtils.ts",
	"examples/wasp-opensaas/app/src/payment/polar/env.ts",
	"examples/wasp-opensaas/app/src/payment/polar/paymentProcessor.ts",
	"examples/wasp-opensaas/app/src/payment/polar/polarClient.ts",
	"examples/wasp-opensaas/app/src/payment/stripe/checkoutUtils.ts",
	"examples/wasp-opensaas/app/src/payment/stripe/env.ts",
	"examples/wasp-opensaas/app/src/payment/stripe/paymentProcessor.ts",
	"examples/wasp-opensaas/app/src/payment/stripe/stripeClient.ts",
	"examples/wasp-opensaas/app/src/payment/user.ts",
	"examples/wasp-opensaas/app/src/payment/webhook.ts",
	"examples/wasp-opensaas/app/src/server/emailSender.wasp.ts",
	"examples/wasp-opensaas/app/src/server/validation.ts",
	"examples/wasp-opensaas/app/src/user/AccountPage.tsx",
	"examples/wasp-opensaas/app/src/user/UserMenuItems.tsx",
	"examples/wasp-opensaas/app/src/user/constants.ts",
	"examples/wasp-opensaas/app/src/user/operations.ts",
	"examples/wasp-opensaas/app/src/user/user.wasp.ts",
	"examples/wasp-opensaas/app/src/vite-env.d.ts",
	"examples/wasp-opensaas/app/vite.config.ts",
];

const THIRD_PARTY_DATA = ["apps/ci/src/eff-long-wordlist.ts"];

const TEST_CORPORA = ["scripts/test/fixtures/fleet-vocabulary"];

const BUILD_OUTPUT_DIRECTORIES = [
	".astro",
	".hobo",
	".wasp",
	"dist",
	"node_modules",
];

const GENERATED_DIRECTORIES = ["_generated", "_generated-assets", "generated"];

const GENERATED_FILES = ["*.snap", "contracts/api.snapshot.d.ts"];

export const NOT_LINTED_PATHS: readonly string[] = [
	...AGENT_TOOL_COPIES,
	...TOOL_STATE,
	...VENDORED,
	...UNCHANGED_UPSTREAM_TEMPLATE_DIRECTORIES,
	...TEST_CORPORA,
];

export const NOT_LINTED_DIRECTORIES: readonly string[] = [
	...BUILD_OUTPUT_DIRECTORIES,
	...GENERATED_DIRECTORIES,
];

export const NOT_LINTED_FILES: readonly string[] = [
	...GENERATED_FILES,
	...UNCHANGED_UPSTREAM_TEMPLATE_FILES,
	...THIRD_PARTY_DATA,
	"*.json",
];

export const NOT_LINTED_GLOBS: readonly string[] = [
	...NOT_LINTED_PATHS.map((path) => `${path}/**`),
	...NOT_LINTED_DIRECTORIES.map((directory) => `**/${directory}/**`),
	...NOT_LINTED_FILES.map((file) => `**/${file}`),
];

const excludedPaths = new Set(NOT_LINTED_PATHS);
const excludedDirectories = new Set(NOT_LINTED_DIRECTORIES);
const excludedExtensions = NOT_LINTED_FILES.filter((pattern) =>
	pattern.startsWith("*."),
).map((pattern) => pattern.slice(1));
const excludedFiles = new Set(
	NOT_LINTED_FILES.filter((pattern) => !pattern.startsWith("*.")),
);

export function isLinted(file: string): boolean {
	if (excludedExtensions.some((extension) => file.endsWith(extension)))
		return false;
	const parts = file.split("/");
	let directory = "";
	for (let index = 0; index < parts.length - 1; index += 1) {
		const part = parts[index] ?? "";
		directory = index === 0 ? part : `${directory}/${part}`;
		if (excludedDirectories.has(part) || excludedPaths.has(directory))
			return false;
	}
	let suffix = file;
	for (;;) {
		if (excludedFiles.has(suffix)) return false;
		const slash = suffix.indexOf("/");
		if (slash === -1) return true;
		suffix = suffix.slice(slash + 1);
	}
}
