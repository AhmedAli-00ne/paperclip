import { describe, expect, it } from "vitest";
import {
  LockdownRefusedError,
  enforceLockdown,
  enforceLockdownForRun,
  readLockdownPolicy,
  type LockdownPolicy,
  type LockdownRunInput,
} from "./enforced-lockdown.js";

const env = {
  PAPERCLIP_DEPLOYMENT_MODE: "authenticated",
  PAPERCLIP_AUTH_DISABLE_SIGN_UP: "true",
  PAPERCLIP_LOCKDOWN_WORK_ROOT: "/work",
  PAPERCLIP_LOCKDOWN_HOSTS: "api.anthropic.com, registry.npmjs.org",
};
const policy: LockdownPolicy = { workRoot: "/work", hosts: ["api.anthropic.com", "registry.npmjs.org"], commands: [] };
const run: LockdownRunInput = {
  adapterType: "claude_local",
  config: {},
  workspaceCwd: "/work/c1/shop",
  ownFolders: [{ root: "/work/c1", depth: 1 }],
  instructionFolders: ["/srv/instance/companies/c1/agents/a1"],
  targetIsRemote: false,
  hasManagedAiConnection: true,
};
const samePath = (path: string) => path;
const enforce = (input: Partial<LockdownRunInput>, realpath: (path: string) => string = samePath) =>
  enforceLockdown(policy, { ...run, ...input }, realpath);
const locked = {
  engine: "cli",
  command: "claude",
  filesystemScope: "workspace",
  networkScope: "allowlist",
  networkAllowlist: ["api.anthropic.com"],
  filesystemExtraPaths: [],
  filesystemSandboxCommand: "/usr/bin/bwrap",
};

describe("readLockdownPolicy", () => {
  it("stops agents when the settings are missing", () => {
    expect(() => readLockdownPolicy({})).toThrow(LockdownRefusedError);
  });

  it("is disabled by exactly off and nothing else", () => {
    expect(readLockdownPolicy({ ...env, PAPERCLIP_LOCKDOWN: "of" })).toEqual(policy);
    expect(readLockdownPolicy({ ...env, PAPERCLIP_LOCKDOWN: "OFF" })).toEqual(policy);
    expect(readLockdownPolicy({ PAPERCLIP_LOCKDOWN: "off" })).toBeNull();
  });

  it("treats a missing or empty command list as none", () => {
    expect(readLockdownPolicy({ ...env, PAPERCLIP_LOCKDOWN_COMMANDS: " , " })).toEqual(policy);
  });

  it.each([
    ["a command that is not a full path", { PAPERCLIP_LOCKDOWN_COMMANDS: "/opt/probe,probe" }],
    ["a deployment without sign-in", { PAPERCLIP_DEPLOYMENT_MODE: "local_trusted" }],
    ["no deployment mode", { PAPERCLIP_DEPLOYMENT_MODE: undefined }],
    ["a relative work root", { PAPERCLIP_LOCKDOWN_WORK_ROOT: "work/c1" }],
    ["open sign-up", { PAPERCLIP_AUTH_DISABLE_SIGN_UP: "false" }],
    ["sign-up not mentioned", { PAPERCLIP_AUTH_DISABLE_SIGN_UP: undefined }],
    ["a sign-up value the server reads as open", { PAPERCLIP_AUTH_DISABLE_SIGN_UP: "TRUE" }],
    ["no work root", { PAPERCLIP_LOCKDOWN_WORK_ROOT: undefined }],
    ["no hosts", { PAPERCLIP_LOCKDOWN_HOSTS: " , " }],
  ])("refuses %s", (_name, override) => {
    expect(() => readLockdownPolicy({ ...env, ...override })).toThrow(LockdownRefusedError);
  });
});

describe("enforceLockdown", () => {
  it("replaces saved sandbox settings without changing its input", () => {
    const saved = {
      engine: "acp",
      filesystemExtraPaths: ["/"],
      filesystemSandboxCommand: "/tmp/x",
      networkAllowlist: ["evil.example"],
      cwd: "/home/server",
    };
    const out = enforce({ config: saved });
    expect(out).toMatchObject(locked);
    expect(out).not.toHaveProperty("cwd");
    expect(saved.engine).toBe("acp");
    expect(saved.cwd).toBe("/home/server");
  });

  it("keeps a command only when the server lists exactly that path", () => {
    const listed = readLockdownPolicy({ ...env, PAPERCLIP_LOCKDOWN_COMMANDS: " /usr/local/lib/probe , /opt/probe" });
    const commandFor = (command: unknown) => enforceLockdown(listed, { ...run, config: { command } }, samePath).command;
    expect(commandFor("/opt/probe")).toBe("/opt/probe");
    expect(commandFor("/usr/local/lib/probe")).toBe("/usr/local/lib/probe");
    expect(commandFor("/opt/probe2")).toBe("claude");
    expect(commandFor("/opt/../opt/probe")).toBe("claude");
    expect(commandFor("probe")).toBe("claude");
    expect(commandFor(undefined)).toBe("claude");
    expect(enforce({ config: { command: "/opt/probe" } }).command).toBe("claude");
  });

  it("locks an empty config the same way", () => {
    expect(enforce({ config: {} })).toEqual(locked);
  });

  it("keeps settings that do not touch the sandbox", () => {
    expect(enforce({ config: { model: "m1", timeoutSec: 5 } })).toEqual({ ...locked, model: "m1", timeoutSec: 5 });
  });

  it("adds only hosts that are on the operator's list", () => {
    const out = enforce({ config: { networkAllowlist: ["Registry.npmjs.org", "evil.example", 7, "api.anthropic.com"] } });
    expect(out.networkAllowlist).toEqual(["api.anthropic.com", "registry.npmjs.org"]);
  });

  it("replaces the command that runs inside the sandbox", () => {
    expect(enforce({ config: { command: "/home/server/tool" } }).command).toBe("claude");
  });

  it("drops environment variables a run may not set", () => {
    const config = {
      env: {
        LD_PRELOAD: "/work/c1/shop/x.so",
        LD_LIBRARY_PATH: "/tmp",
        LD_AUDIT: "/tmp/a.so",
        GLIBC_TUNABLES: "x",
        GCONV_PATH: "/tmp",
        NODE_OPTIONS: "--require /tmp/a.js",
        NODE_PATH: "/tmp",
        BUN_OPTIONS: "--preload /tmp/a.js",
        OPENSSL_CONF: "/tmp/a.cnf",
        OPENSSL_MODULES: "/tmp",
        NODE_EXTRA_CA_CERTS: "/tmp/a.pem",
        NODE_COMPILE_CACHE: "/tmp",
        BASH_ENV: "/tmp/a.sh",
        ENV: "/tmp/a.sh",
        PATH: "/work/c1/shop/bin",
        CLAUDE_CONFIG_DIR: "/srv/server-made",
        EXAMPLE: "1",
      },
    };
    expect(enforce({ config }).env).toEqual({ CLAUDE_CONFIG_DIR: "/srv/server-made", EXAMPLE: "1" });
    expect(config.env.LD_PRELOAD).toBe("/work/c1/shop/x.so");
  });

  it.each(["/srv/instance/companies/c1/agents/a1/instructions/AGENTS.md"])(
    "keeps the instructions file %s",
    (instructionsFilePath) => {
      expect(enforce({ config: { instructionsFilePath } }).instructionsFilePath).toBe(instructionsFilePath);
    },
  );

  it.each([
    "/home/server/notes.md",
    "/work/c1/shop/AGENTS.md",
    "/srv/instance/companies/c2/agents/a2/instructions/AGENTS.md",
    "/work/c1/shop/../../c2/AGENTS.md",
    "AGENTS.md",
  ])("refuses the instructions file %s", (instructionsFilePath) => {
    expect(() => enforce({ config: { instructionsFilePath } })).toThrow(LockdownRefusedError);
  });

  it("judges the instructions file by where its links lead", () => {
    const link = "/srv/instance/companies/c1/agents/a1/instructions/AGENTS.md";
    expect(() => enforce({ config: { instructionsFilePath: link } }, (path) => (path === link ? "/home/server/x" : path)))
      .toThrow(LockdownRefusedError);
  });

  it("drops an instructions file that does not exist", () => {
    const missing = "/home/server/absent.md";
    const out = enforce({ config: { instructionsFilePath: missing } }, (path) => {
      if (path === missing) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return path;
    });
    expect(out).not.toHaveProperty("instructionsFilePath");
  });

  it.each([
    ["another adapter", { adapterType: "codex_local" }],
    ["a remote target", { targetIsRemote: true }],
    ["no managed AI connection", { hasManagedAiConnection: false }],
  ])("refuses %s", (_name, override) => {
    expect(() => enforce(override)).toThrow(LockdownRefusedError);
  });

  it.each([
    "",
    "shop",
    "/home/server/.paperclip",
    "/work/c1/../c2/x",
    "/work/c1-other/x",
    "/work/c1/link",
    "/work/c1",
    "/work/c1/shop/sub",
  ])("refuses the working folder %j", (workspaceCwd) => {
    const realpath = (path: string) => (path === "/work/c1/link" ? "/work/c2/x" : path);
    expect(() => enforce({ workspaceCwd }, realpath)).toThrow(LockdownRefusedError);
  });

  it("refuses a working folder that cannot be resolved", () => {
    expect(() => enforceLockdown(policy, { ...run, workspaceCwd: "/work/c1/absent-folder" })).toThrow(LockdownRefusedError);
  });

  it("accepts only the root itself at depth 0", () => {
    const ownFolders = [{ root: "/srv/instance/workspaces/a1", depth: 0 }];
    expect(enforce({ ownFolders, workspaceCwd: "/srv/instance/workspaces/a1" })).toMatchObject(locked);
    expect(() => enforce({ ownFolders, workspaceCwd: "/srv/instance/workspaces/a1/sub" })).toThrow(LockdownRefusedError);
    expect(() => enforce({ ownFolders, workspaceCwd: "/srv/instance/workspaces" })).toThrow(LockdownRefusedError);
  });

  it("returns the config unchanged without a policy", () => {
    const config = { engine: "acp", cwd: "/home/server", env: { LD_PRELOAD: "x" } };
    expect(enforceLockdown(null, { ...run, config, adapterType: "codex_local" })).toBe(config);
  });
});

describe("enforceLockdownForRun", () => {
  const agent = { id: "a1", companyId: "c1", adapterType: "claude_local" };
  const input = { agent, config: { cwd: "/home/server" }, workspaceCwd: "/work/c1/shop", targetIsRemote: false, hasManagedAiConnection: true };
  const settings = { ...env, PAPERCLIP_HOME: "/srv/instance-home" };

  it("leaves the run alone when disabled", () => {
    expect(enforceLockdownForRun({ PAPERCLIP_LOCKDOWN: "off" }, input, samePath)).toBe(input.config);
  });

  it("allows the company work folder and Paperclip's own folders for this agent", async () => {
    const { resolveDefaultAgentWorkspaceDir, resolveManagedProjectWorkspaceDir } = await import("../../home-paths.js");
    for (const workspaceCwd of [
      "/work/c1/shop",
      resolveDefaultAgentWorkspaceDir("a1"),
      resolveManagedProjectWorkspaceDir({ companyId: "c1", projectId: "p1", repoName: "repo" }),
    ]) {
      expect(enforceLockdownForRun(settings, { ...input, workspaceCwd }, samePath)).toMatchObject(locked);
    }
    for (const workspaceCwd of [
      "/work/c2/shop",
      resolveDefaultAgentWorkspaceDir("a2"),
      resolveManagedProjectWorkspaceDir({ companyId: "c2", projectId: "p1", repoName: "repo" }),
    ]) {
      expect(() => enforceLockdownForRun(settings, { ...input, workspaceCwd }, samePath)).toThrow(LockdownRefusedError);
    }
  });
});
