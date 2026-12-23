import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import type { JsonObject } from "@hobo-labs/core/json";
import type { FormToken } from "./form-token.js";

const LAUNCHER_REPORT_MS = 3000;
const REDACTED_OWNER_PAGE = "[owner page]";

export type OpenOwnerPage = (url: string) => Promise<boolean>;

export class OwnerPage {
	readonly #origin: string;
	readonly #address: string;
	#launchCode: string | undefined = randomBytes(32).toString("base64url");

	constructor(origin: string, ticketId: string, token: FormToken) {
		this.#origin = origin;
		this.#address = `${origin}/capture/${ticketId}#${token}`;
	}

	takeAddress(launchCode: string): string | undefined {
		if (launchCode !== this.#launchCode) return undefined;
		this.#launchCode = undefined;
		return this.#address;
	}

	async openWith(open: OpenOwnerPage): Promise<boolean> {
		if (this.#launchCode === undefined) return false;
		const launch = `${this.#origin}/open/${this.#launchCode}`;
		let timer: NodeJS.Timeout | undefined;
		const stillRunning = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), LAUNCHER_REPORT_MS);
		});
		try {
			return await Promise.race([open(launch), stillRunning]);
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
