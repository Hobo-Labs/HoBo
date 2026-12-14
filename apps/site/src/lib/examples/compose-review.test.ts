import { describe, expect, it } from "vitest";
import {
	COMPOSE_REVIEW_MAX_BYTES,
	reviewComposeJson,
} from "./compose-review.js";

describe("local Compose JSON review", () => {
	it("lists each service and its container ports, data and links once regardless of declaration order", () => {
		const web = {
			image: "nginx:alpine",
			ports: [
				"8080:80",
				"8081:80",
				{ target: 443, published: "8443", protocol: "tcp", mode: "ingress" },
			],
			expose: ["9000/tcp", "80"],
			depends_on: ["database", "worker", "database"],
		};
		const worker = {
			image: "node:22",
			depends_on: {
				database: { condition: "service_healthy", required: true },
			},
		};
		const database = {
			image: "postgres:16",
			expose: ["5432"],
			volumes: [
				{
					type: "volume",
					source: "records",
					target: "/var/lib/postgresql/data",
					volume: {},
				},
			],
			networks: { default: null },
		};
		const project = {
			services: { web, worker, database },
			volumes: { records: { name: "local_records" } },
			networks: { default: { name: "local_default" } },
		};
		const result = reviewComposeJson(JSON.stringify(project));
		expect(result).toEqual({
			ok: true,
			blockers: [],
			services: [
				{
					name: "database",
					role: "database",
					publishedPorts: [],
					privatePorts: [5432],
					persistentMounts: 1,
					dependsOn: [],
					blockers: [],
				},
				{
					name: "web",
					role: "web",
					publishedPorts: [80, 443],
					privatePorts: [9000],
					persistentMounts: 0,
					dependsOn: ["database", "worker"],
					blockers: [],
				},
				{
					name: "worker",
					role: "worker",
					publishedPorts: [],
					privatePorts: [],
					persistentMounts: 0,
					dependsOn: ["database"],
					blockers: [],
				},
			],
		});
		expect(
			reviewComposeJson(
				JSON.stringify({ ...project, services: { database, worker, web } }),
			),
		).toEqual(result);
	});
	it("reports blockers without copying configuration values or unresolved references", () => {
		const secret = "private-canary";
		const result = reviewComposeJson(
			JSON.stringify({
				services: {
					photos: {
						image: `registry.example/${secret}/photo:latest`,
						environment: {
							PASSWORD: secret,
							API_URL: `https://example.com/${secret}`,
						},
						command: ["echo", secret],
						labels: [`token=${secret}`],
						[secret]: true,
						privileged: true,
						network_mode: "host",
						volumes: [`./${secret}:/srv/photos`, "records:/data:ro"],
						depends_on: [secret, "toString"],
					},
				},
				volumes: { records: {} },
			}),
		);
		expect(JSON.stringify(result)).not.toContain(secret);
		expect(result).toMatchObject({
			ok: true,
			services: [
				{
					name: "photos",
					role: "unknown",
					dependsOn: [],
					persistentMounts: 1,
					blockers: [
						"Copy files from bind mounts separately.",
						"Remove privileged mode or arrange an isolated host.",
						"Resolve missing service dependencies.",
						"Review host access and isolation requirements.",
						"Review unsupported service settings.",
					],
				},
			],
		});
	});
	it("rejects unsafe names and invalid input with a fixed message and no parser excerpts", () => {
		for (const name of [
			"__proto__",
			"prototype",
			"constructor",
			"https://private-canary.example",
		]) {
			const input = JSON.stringify({
				services: { [name]: { image: "nginx" } },
			});
			expect(reviewComposeJson(input)).toEqual({
				ok: false,
				error: "Review service names before importing.",
			});
		}
		for (const input of [
			"",
			"private-canary",
			"services:\n  web:",
			"[]",
			'{"services":{}}',
			'{"services":null}',
		]) {
			const result = reviewComposeJson(input);
			expect(result.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain("private-canary");
		}
	});
	it("bounds both UTF-8 bytes and the number of services at inclusive limits", () => {
		const services = Object.fromEntries(
			Array.from({ length: 64 }, (_, index) => [`s${index}`, { image: "app" }]),
		);
		const input = JSON.stringify({ services, name: "é" }).padEnd(
			COMPOSE_REVIEW_MAX_BYTES - 1,
		);
		expect(reviewComposeJson(input).ok).toBe(true);
		expect(reviewComposeJson(input + " ").ok).toBe(false);
		expect(
			reviewComposeJson(
				JSON.stringify({ services: { ...services, extra: { image: "app" } } }),
			).ok,
		).toBe(false);
	});
});
