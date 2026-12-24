import { it } from "vitest";

it("runs out its limit", () => new Promise(() => {}), 50);
it("finishes far inside its limit", () => {}, 60_000);
