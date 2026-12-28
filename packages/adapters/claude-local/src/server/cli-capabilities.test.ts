import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeCommandSupportsEffortFlag,
  readClaudeCommandVersion,
  resetClaudeCliCapabilitiesCacheForTests,
} from "./cli-capabilities.js";

const directories: string[] = [];

afterEach(() => {
  resetClaudeCliCapabilitiesCacheForTests();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function slowClaude() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paperclip-slow-claude-"));
  directories.push(cwd);
  const command = path.join(cwd, "claude");
  writeFileSync(command, `#!${process.execPath}\nsetTimeout(() => {
  console.log(process.argv.includes("--version") ? "2.1.284 (test CLI)" : "Usage: claude --effort <level>");
}, 1500);\n`);
  chmodSync(command, 0o755);
  return { runId: "capability-probe", command, target: null, cwd, env: {}, graceSec: 1 };
}

// This fixture is a real executable. Windows does not use POSIX shebang files.
describe.skipIf(process.platform === "win32")("Claude CLI capability probe budgets", () => {
  it("allows a slow version and effort probe with an unlimited run timeout", async () => {
    const input = { ...slowClaude(), timeoutSec: 0 };
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.284");
    await expect(claudeCommandSupportsEffortFlag(input)).resolves.toBe(true);
  }, 30_000);

  it("retains an explicit shorter positive timeout", async () => {
    const input = { ...slowClaude(), timeoutSec: 1 };
    await expect(readClaudeCommandVersion(input)).resolves.toBeNull();
    await expect(claudeCommandSupportsEffortFlag(input)).resolves.toBeNull();
  }, 30_000);
});

function reportingClaude() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paperclip-reporting-claude-"));
  directories.push(cwd);
  const command = path.join(cwd, "claude");
  const seen = path.join(cwd, "seen");
  writeFileSync(command, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(seen)}, process.cwd() + "\\n");
console.log(process.argv.includes("--version") ? "2.1.284 (test CLI)" : "Usage: claude --effort <level>");\n`);
  chmodSync(command, 0o755);
  const folders = () => readFileSync(seen, "utf8").trim().split("\n");
  return { input: { runId: "capability-probe", command, target: null, cwd, env: {}, timeoutSec: 0, graceSec: 1 }, folders };
}

describe.skipIf(process.platform === "win32")("the folder of a local capability probe", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([["", "/"], ["off", "the work folder"]])("under PAPERCLIP_LOCKDOWN=%s is %s", async (lockdown, expected) => {
    vi.stubEnv("PAPERCLIP_LOCKDOWN", lockdown);
    const { input, folders } = reportingClaude();
    await readClaudeCommandVersion(input);
    await claudeCommandSupportsEffortFlag(input);
    const folder = expected === "/" ? "/" : realpathSync(input.cwd);
    expect(folders()).toEqual([folder, folder]);
  }, 30_000);
});
