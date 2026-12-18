import { inputOrDefault, readEnvironment } from "@hobo/core/input";
import { checkInputText } from "@hobo/core/input-schemas";
import { Hono } from "hono";

export const app = new Hono().get("/hello", (c) => {
	const name = c.req.query("name")?.trim() || "world";
	const greetingPrefix = inputOrDefault(
		"GREETING_PREFIX",
		readEnvironment(process.env, "GREETING_PREFIX", checkInputText),
		"hello",
	);
	return c.json({
		message: `${greetingPrefix}, ${name}`,
		greetingPrefix,
	});
});
