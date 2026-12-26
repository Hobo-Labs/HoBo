import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { OptimizexpWorld } from "./world.ts";

export const DISCOVERY_PRIMARY = {
  command: "hobo --help" as string | null,
  confidence: "high",
  reason:
    "seed wants the product CLI exercised directly; the hobo bins run offline",
};

export const IMPLEMENTATION_STATUS = {
  exerciseSurface: "wired",
  criticalPath: "wired",
  failurePath: "wired",
} as const;

const BUILT_BIN = "apps/cli/dist/bin/hobo.js";
const SOURCE_BIN =
  "--import ./scripts/lib/ts-loader.mts apps/cli/src/bin/hobo.ts";

function hoboCommand(args: string): string {
  return `node ${existsSync(BUILT_BIN) ? BUILT_BIN : SOURCE_BIN} ${args}`;
}

function runShell(world: OptimizexpWorld, command: string): void {
  world.lastCommand = command;
  const r = spawnSync("bash", ["-lc", command], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env },
  });
  world.lastExitCode = r.status;
  world.lastStdout = r.stdout ?? "";
  world.lastStderr = r.stderr ?? "";
  world.lastJson = null;
  const trimmed = world.lastStdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      world.lastJson = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      world.notes.push("stdout looked like JSON but failed to parse");
    }
  }
  world.notes.push(`ran ${command} → exit ${r.status}`);
  world.statusClear = true;
}

export function runHoboCli(world: OptimizexpWorld, args: string): void {
  runShell(world, hoboCommand(args));
}

export function assertExitCode(world: OptimizexpWorld, expected: number): void {
  if (world.lastExitCode !== expected) {
    throw new Error(
      `Expected exit ${expected}, got ${world.lastExitCode}; cmd=${world.lastCommand} stderr=${world.lastStderr.slice(0, 300)}`,
    );
  }
}

export function assertStdoutContains(world: OptimizexpWorld, text: string): void {
  if (!world.lastStdout.includes(text)) {
    throw new Error(
      `Expected stdout to contain ${JSON.stringify(text)}; cmd=${world.lastCommand} stdout=${world.lastStdout.slice(0, 400)}`,
    );
  }
}

export function assertStdoutMatches(world: OptimizexpWorld, pattern: string): void {
  if (!new RegExp(pattern).test(world.lastStdout)) {
    throw new Error(
      `Expected stdout to match /${pattern}/; cmd=${world.lastCommand} stdout=${world.lastStdout.slice(0, 400)}`,
    );
  }
}

function requireJson(world: OptimizexpWorld): Record<string, unknown> {
  if (!world.lastJson) {
    throw new Error(
      `Expected a JSON envelope on stdout; cmd=${world.lastCommand} stdout=${world.lastStdout.slice(0, 300)}`,
    );
  }
  return world.lastJson;
}

export function assertJsonFieldEquals(
  world: OptimizexpWorld,
  field: string,
  expected: string,
): void {
  const json = requireJson(world);
  const actual = json[field];
  if (String(actual) !== expected && JSON.stringify(actual) !== expected) {
    throw new Error(
      `Expected envelope.${field} == ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}; cmd=${world.lastCommand}`,
    );
  }
}

export function assertJsonFieldNonEmptyArray(
  world: OptimizexpWorld,
  field: string,
): void {
  const json = requireJson(world);
  const actual = json[field];
  if (!Array.isArray(actual) || actual.length === 0) {
    throw new Error(
      `Expected envelope.${field} to be a non-empty array, got ${JSON.stringify(actual)}; cmd=${world.lastCommand}`,
    );
  }
}

export function assertJsonEnvelopeShape(world: OptimizexpWorld): void {
  const json = requireJson(world);
  for (const key of ["ok", "status", "code", "message", "data"]) {
    if (!(key in json)) {
      throw new Error(
        `Expected envelope key ${JSON.stringify(key)}; keys=${Object.keys(json).join(",")}; cmd=${world.lastCommand}`,
      );
    }
  }
}
