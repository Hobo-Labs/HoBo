import { GenericContainer, ImageName } from "testcontainers";
import * as tc from "testcontainers";
import { PostgreSqlContainer as Database } from "@testcontainers/postgresql";

const POSTGRES = "postgres:17-alpine@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b";
const IMAGES = Object.freeze({ busybox: "docker.io/library/busybox:1.37.0@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b" } as const);
const TAG = "17-alpine";
const DIGEST = "sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b";

export const literal = new GenericContainer("postgres:17-alpine@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b");
export const named = new GenericContainer(POSTGRES);
export const member = new GenericContainer(IMAGES.busybox);
export const keyed = new GenericContainer(IMAGES["busybox"]);
export const composed = new GenericContainer(`postgres:${TAG}@${DIGEST}`);
export const holed = (tag: string, digest: string) => new GenericContainer(`registry.local:5000/postgres:${tag}@${digest}`);
export const either = (ci: boolean) => new GenericContainer(ci ? POSTGRES : "postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b");
export const module = new Database(POSTGRES);
export const namespaced = new tc.GenericContainer(POSTGRES);
export const parsed = ImageName.fromString(POSTGRES);
export const namespaceParser = tc.ImageName.fromString(POSTGRES);
export const mixedTag = (suffix: string) => new GenericContainer(`postgres:17-${suffix}@${DIGEST}`);
