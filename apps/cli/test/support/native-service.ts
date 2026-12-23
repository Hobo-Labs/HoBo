import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const run = (file: string, args: readonly string[]) =>
	execute(file, [...args], { timeout: 60_000, windowsHide: true });

type Definition = Readonly<{
	id: string;
	directory: string;
	command: readonly string[];
}>;
type Registration = Readonly<{ name: string; remove(): Promise<void> }>;

const WINDOWS_SERVICE_HOST = `
using System;
using System.Diagnostics;
using System.Linq;
using System.ServiceProcess;

public sealed class DisposableService : ServiceBase {
  private readonly string[] command;
  private Process child;

  private DisposableService(string[] command) {
    this.command = command;
    AutoLog = false;
  }

  public static void Main(string[] command) { Run(new DisposableService(command)); }

  protected override void OnStart(string[] ignored) {
    child = Process.Start(new ProcessStartInfo {
      FileName = command[0],
      Arguments = string.Join(" ", command.Skip(1).Select(part => "\\"" + part + "\\"")),
      UseShellExecute = false,
      CreateNoWindow = true
    });
  }

  protected override void OnStop() {
    if (!child.HasExited) child.Kill();
    child.WaitForExit();
  }
}
`;

function powershell(script: string) {
	return run("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", [
		"-NoLogo",
		"-NonInteractive",
		"-NoProfile",
		"-Command",
		`$ErrorActionPreference = 'Stop'; ${script}`,
	]);
}

const powershellText = (value: string) => `'${value.replaceAll("'", "''")}'`;

async function registerWindows({
	id,
	directory,
	command,
}: Definition): Promise<Registration> {
	const source = join(directory, "service-host.cs");
	const host = join(directory, "service-host.exe");
	await writeFile(source, WINDOWS_SERVICE_HOST);
	await powershell(
		`Add-Type -Path ${powershellText(source)} -OutputAssembly ${powershellText(host)} -OutputType ConsoleApplication -ReferencedAssemblies System.dll,System.Core.dll,System.ServiceProcess.dll`,
	);
	const image = [host, ...command].map((part) => `"${part}"`).join(" ");
	await powershell(
		`New-Service -Name ${powershellText(id)} -StartupType Manual -BinaryPathName ${powershellText(image)}`,
	);
	return {
		name: id,
		async remove() {
			try {
				await powershell(`Stop-Service -Name ${powershellText(id)}`);
			} finally {
				await run("C:\\Windows\\System32\\sc.exe", ["delete", id]);
			}
		},
	};
}

const xmlText = (value: string) =>
	value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

async function registerDarwin({
	id,
	directory,
	command,
}: Definition): Promise<Registration> {
	const domain = `gui/${process.getuid?.()}`;
	const file = join(directory, `${id}.plist`);
	await writeFile(
		file,
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${id}</string>
<key>ProgramArguments</key><array>${command.map((part) => `<string>${xmlText(part)}</string>`).join("")}</array>
<key>ThrottleInterval</key><integer>1</integer>
</dict></plist>
`,
		{ mode: 0o600 },
	);
	await run("/bin/launchctl", ["bootstrap", domain, file]);
	return {
		name: id,
		async remove() {
			await run("/bin/launchctl", ["bootout", `${domain}/${id}`]);
		},
	};
}

async function registerLinux({
	id,
	directory,
	command,
}: Definition): Promise<Registration> {
	const name = `${id}.service`;
	const file = join(directory, name);
	const start = command
		.map((part) =>
			JSON.stringify(part.replaceAll("%", "%%").replaceAll("$", "$$$$")),
		)
		.join(" ");
	await writeFile(
		file,
		`[Unit]\nDescription=HoBo disposable supervisor check\nCollectMode=inactive-or-failed\n[Service]\nExecStart=${start}\n`,
	);
	const systemctl = (...args: string[]) =>
		run("/usr/bin/systemctl", ["--user", ...args]);
	await systemctl("link", "--runtime", file);
	return {
		name,
		async remove() {
			try {
				await systemctl("stop", name);
			} finally {
				await systemctl("disable", "--runtime", name);
			}
		},
	};
}

function register(definition: Definition) {
	switch (process.platform) {
		case "linux":
			return registerLinux(definition);
		case "darwin":
			return registerDarwin(definition);
		case "win32":
			return registerWindows(definition);
		default:
			throw new Error("HoBo supports no supervisor on this platform.");
	}
}

export async function registerNativeService(
	definition: Definition,
): Promise<Registration> {
	try {
		return await register(definition);
	} catch (cause) {
		throw new Error(
			`No usable service supervisor on this ${process.platform} host, so nothing was proven. It needs a systemd user manager on Linux, a GUI login session on macOS or an elevated session on Windows. ${cause instanceof Error ? cause.message : ""}`,
			{ cause },
		);
	}
}
