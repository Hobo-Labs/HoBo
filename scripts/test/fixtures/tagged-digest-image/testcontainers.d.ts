declare module "testcontainers" {
	export class GenericContainer {
		constructor(image: string);
	}
	export class ImageName {
		static fromString(image: string): ImageName;
	}
}

declare module "@testcontainers/postgresql" {
	export class PostgreSqlContainer {
		constructor(image: string);
	}
}
