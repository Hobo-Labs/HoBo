import { inspect } from "node:util";
import type { JsonObject } from "@hobo-labs/core/json";
import type { FormToken } from "./form-token.js";

const LAUNCHER_REPORT_MS = 3000;
const REDACTED_OWNER_PAGE = "[owner page]";

export type OpenOwnerPage = (url: string) => Promise<boolean>;

export class OwnerPage {
	readonly #address: string;

	constructor(origin: string, ticketId: string, token: FormToken) {
		this.#address = `${origin}/capture/${ticketId}#${token}`;
	}

	async openWith(open: OpenOwnerPage): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined;
		const stillRunning = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), LAUNCHER_REPORT_MS);
		});
		try {
			return await Promise.race([open(this.#address), stillRunning]);
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	urlElicitation(elicitationId: string, message: string): JsonObject {
		return { mode: "url", elicitationId, url: this.#address, message };
	}

	toString(): string {
		return REDACTED_OWNER_PAGE;
	}

	toJSON(): string {
		return REDACTED_OWNER_PAGE;
	}

	[inspect.custom](): string {
		return REDACTED_OWNER_PAGE;
	}
}
