import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import { observeApplication } from "./application.js";
import {
	type OperationsMount,
	observation,
	ownsDeployment,
} from "./operations.js";

type Session = NonNullable<Awaited<ReturnType<OperationsMount["resolve"]>>>;
type Input = Parameters<Session>[0];
type Command =
	| { intent: "preview" }
	| { intent: "read" | "cancel"; reportId: string };

const denied = {
	code: 403,
	body: { status: "denied", reason: "resource_access" },
};
const missing = { code: 404, body: { status: "refused", reason: "report" } };

function command(body: Input): Command | undefined {
	if (!isJsonObject(body)) return;
	const { intent, reportId } = body;
	const fields = Object.keys(body).length;
	if (intent === "preview" && fields === 1) return { intent };
	if (
		(intent === "read" || intent === "cancel") &&
		fields === 2 &&
		isJsonString(reportId) &&
		/^[a-f0-9]{24}$/u.test(reportId)
	)
		return { intent, reportId };
}

async function scopeOf(run: Session) {
	const seen = await run({ intent: "status" });
	if (seen.status === "unavailable") throw new Error("Status is unavailable");
	const { tenant, project, environment, resource } =
		observation(seen)?.scope ?? {};
	if (
		isJsonString(tenant) &&
		isJsonString(project) &&
		isJsonString(environment) &&
		isJsonString(resource)
	)
		return { tenant, project, environment, resource };
}

export async function reportOperation(
	req: IncomingMessage,
	mount: OperationsMount,
	run: Session,
	body: Input,
) {
	const input = command(body);
	if (!input)
		return { code: 400, body: { status: "refused", reason: "invalid" } };
	const reports = run.application?.reports;
	if (!run.application || !reports)
		return { code: 409, body: { status: "refused", reason: "unsupported" } };
	if (!(await ownsDeployment(run))) return denied;
	const { application } = run;
	const scope = await scopeOf(run);
	if (!scope) return denied;
	let refused = false;
	let failure: Error | undefined;
	const session = {
		scope,
		async authorize() {
			try {
				const current = await mount.resolve(req);
				const allowed =
					current !== undefined &&
					(await ownsDeployment(current)) &&
					isDeepStrictEqual(await scopeOf(current), scope);
				refused = !allowed;
				return allowed;
			} catch (cause) {
				failure = new Error("Access could not be checked", { cause });
				return false;
			}
		},
	};
	if (input.intent === "cancel") {
		const erased = await reports.cancel(session, input.reportId);
		if (failure) throw failure;
		if (refused) return denied;
		return erased ? { code: 200, body: { status: "erased" } } : missing;
	}
	let report: Awaited<ReturnType<typeof reports.read>>;
	if (input.intent === "read")
		report = await reports.read(session, input.reportId);
	else {
		const { history, latest } = await observeApplication(application);
		if (history === null) throw new Error("Alert history is unavailable");
		if (!isDeepStrictEqual({ ...latest.scope }, scope)) return denied;
		report = await reports.preview(session, [...(history ?? []), latest]);
	}
	if (failure) throw failure;
	if (refused) return denied;
	return report ? { code: 200, body: { status: "reported", report } } : missing;
}
