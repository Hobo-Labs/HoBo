export function html(value: string) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

type Slot = Markup | string | number | undefined | readonly Markup[];

export class Markup {
	readonly #text: string;

	private constructor(text: string) {
		this.#text = text;
	}

	static write(
		this: void,
		parts: TemplateStringsArray,
		...slots: readonly Slot[]
	): Markup {
		const escaped = slots.map((slot) => {
			if (slot === undefined) return "";
			if (slot instanceof Markup) return slot.#text;
			return Array.isArray(slot)
				? slot.map((entry: Markup) => entry.#text).join("")
				: html(String(slot));
		});
		return new Markup(String.raw({ raw: parts }, ...escaped));
	}

	static trusted(this: void, text: string): Markup {
		return new Markup(text);
	}

	toString(): string {
		return this.#text;
	}
}

export const markup = Markup.write;
