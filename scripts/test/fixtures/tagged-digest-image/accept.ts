import { GenericContainer, ImageName } from "testcontainers";

const POSTGRES = "postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b";
const IMAGES = { busybox: "docker.io/library/busybox@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b" } as const;
const COMPOSE_PIN = "postgres:17-alpine@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b";
const PORTED = "registry.local:5000/postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b";

export const literal = new GenericContainer("postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b");
export const named = new GenericContainer(POSTGRES);
export const member = new GenericContainer(IMAGES.busybox);
export const ported = new GenericContainer(PORTED);
export const tagged = new GenericContainer("postgres:17-alpine");
export const split = (repository: string, digest: string) => new GenericContainer(`${repository}@${digest}`);
export const opaque = (image: string) => new GenericContainer(image);
export const parsed = ImageName.fromString(POSTGRES);
export const unrelated = new Map([["compose", COMPOSE_PIN]]);
export const stripped = new GenericContainer(COMPOSE_PIN.replace(/:[^:/@]+@/u, "@"));
export const shadowed = (GenericContainer: new (image: string) => unknown) => new GenericContainer(COMPOSE_PIN);
export const localParser = (ImageName: { fromString(value: string): unknown }) => ImageName.fromString(COMPOSE_PIN);
