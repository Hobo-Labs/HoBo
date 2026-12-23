import { createMemorySecretsPort } from "@hobo/identity-core";
import {
	campSecretNameFromBetterAuthRef,
	planBetterAuthBundle,
	wireBetterAuthSigningSecret,
} from "@hobo/packs-better-auth";
import { describe, expect, it } from "vitest";

import {
	createBetterAuthHostHarness,
	parseBetterAuthHostDotEnv,
} from "./better-auth-host-harness.js";
import {
	migrateBetterAuthStore,
	startBetterAuthBox,
} from "./better-auth-runtime.js";

const SYNTHETIC_SIGNING =
	"synthetic-better-auth-signing-secret-0123456789abcdef0123456789ab";

describe("better-auth onboarding steps", () => {
	it("chains construction config, bundle plan, migrations, broker wire, and first session", async () => {
		const harness = createBetterAuthHostHarness();
		try {
			const inputs = parseBetterAuthHostDotEnv(harness.dotEnv);
			const bundlePlan = planBetterAuthBundle(
				inputs.configInput,
				inputs.portsInput,
			);
			const migration = await migrateBetterAuthStore(
				harness.sessionStorePath,
				bundlePlan,
			);
			const port = createMemorySecretsPort({ id: "secrets:onboarding" });
			const secretName = campSecretNameFromBetterAuthRef(
				bundlePlan.config.secretRef,
				inputs.campAuthority,
			);
			await port.put(secretName, SYNTHETIC_SIGNING);
			const wire = await wireBetterAuthSigningSecret(bundlePlan, port, {
				campAuthority: inputs.campAuthority,
				now: "2026-11-25T00:00:00.000Z",
			});
			expect(migration.status).toBe("completed");
			expect(wire.secretRef).toBe(inputs.configInput.secretRef);
			const box = await startBetterAuthBox({
				sessionStorePath: harness.sessionStorePath,
				bundlePlan,
				campAuthority: inputs.campAuthority,
				secrets: port,
			});
			try {
				const cookie = await box.signUp("onboarding@example.test");
				expect((await box.session(cookie))?.user.email).toBe(
					"onboarding@example.test",
				);
			} finally {
				box.stop();
			}
		} finally {
			harness.dispose();
		}
	});
});
