// Fork patch: every run gets the server's own sandbox settings, whatever the
// agent's saved settings say. PAPERCLIP_LOCKDOWN=off disables it.
import { realpathSync } from "node:fs";
import path from "node:path";
import { HttpError } from "../../errors.js";
import {
  resolveDefaultAgentWorkspaceDir,
  resolveManagedProjectWorkspaceDir,
  resolvePaperclipInstanceRoot,
} from "../../home-paths.js";

const SANDBOXED_ADAPTER_TYPE = "claude_local";
const PROVIDER_HOST = "api.anthropic.com";
// Environment variables a run may not set.
const BLOCKED_ENV_KEY = /^(LD_.*|BUN_.*|NODE_.*|OPENSSL_.*|BASH_ENV|ENV|GLIBC_TUNABLES|GCONV_PATH|PATH)$/;

export interface LockdownPolicy { workRoot: string; hosts: readonly string[]; commands: readonly string[] }

/** A 422 with a code, so the run ends as it is refused and is not started again. */
export class LockdownRefusedError extends HttpError {
  readonly code = "lockdown_refused";
  constructor(reason: string) {
    super(422, `Run refused by the server lockdown: ${reason}.`, { code: "lockdown_refused" });
    this.name = "LockdownRefusedError";
  }
}

/** A run uses only its agent's own folders and the plain shared folder, so no worktree is made or restored. */
export function refuseIsolatedWorkspace(env: NodeJS.ProcessEnv = process.env): void {
  if (env.PAPERCLIP_LOCKDOWN !== "off") throw new LockdownRefusedError("isolated workspaces are not available");
}

/**
 * A locked run uses one repository. Refuses a run that needs another one, and returns true while the
 * lockdown is on, so that the caller leaves the folder as it is.
 */
export function keepToOneRepository(otherRepositories: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PAPERCLIP_LOCKDOWN === "off") return false;
  if (otherRepositories > 0) throw new LockdownRefusedError("a locked run uses one repository");
  return true;
}

/** A locked server starts no configured workspace command: no service, job, provision or cleanup command. */
export function refuseWorkspaceCommand(env: NodeJS.ProcessEnv = process.env): void {
  if (env.PAPERCLIP_LOCKDOWN !== "off") throw new LockdownRefusedError("workspace commands are not available");
}

function commaList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

export function readLockdownPolicy(env: NodeJS.ProcessEnv): LockdownPolicy | null {
  if (env.PAPERCLIP_LOCKDOWN === "off") return null;
  if (env.PAPERCLIP_DEPLOYMENT_MODE !== "authenticated") {
    throw new LockdownRefusedError("PAPERCLIP_DEPLOYMENT_MODE must be authenticated");
  }
  // Same rule as config.ts.
  if (env.PAPERCLIP_AUTH_DISABLE_SIGN_UP !== "true") {
    throw new LockdownRefusedError("PAPERCLIP_AUTH_DISABLE_SIGN_UP must be true");
  }
  const workRoot = env.PAPERCLIP_LOCKDOWN_WORK_ROOT ?? "";
  if (!path.isAbsolute(workRoot)) {
    throw new LockdownRefusedError("PAPERCLIP_LOCKDOWN_WORK_ROOT must be an absolute path");
  }
  const hosts = commaList(env.PAPERCLIP_LOCKDOWN_HOSTS).map((host) => host.toLowerCase());
  if (hosts.length === 0) throw new LockdownRefusedError("PAPERCLIP_LOCKDOWN_HOSTS must name at least one host");
  const commands = commaList(env.PAPERCLIP_LOCKDOWN_COMMANDS);
  if (!commands.every((command) => path.isAbsolute(command))) {
    throw new LockdownRefusedError("PAPERCLIP_LOCKDOWN_COMMANDS must hold full paths only");
  }
  return { workRoot, hosts, commands };
}

export interface LockdownRunInput {
  adapterType: string;
  config: Readonly<Record<string, unknown>>;
  workspaceCwd: string;
  ownFolders: readonly { root: string; depth: number }[];
  /** Where the instructions file may be read from. */
  instructionFolders: readonly string[];
  targetIsRemote: boolean;
  hasManagedAiConnection: boolean;
}

type Realpath = (path: string) => string;

function tryRealpath(candidate: string, realpath: Realpath): string | null {
  try {
    return realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new LockdownRefusedError("a path could not be resolved");
  }
}

/** How many levels `candidate` is below `root`; null when it is not inside it. */
function depthBelow(root: string, candidate: string): number | null {
  const relative = path.relative(root, candidate);
  if (relative === "") return 0;
  const segments = relative.split(path.sep);
  return segments[0] === ".." || path.isAbsolute(relative) ? null : segments.length;
}

function assertOwnWorkingFolder(run: LockdownRunInput, realpath: Realpath): void {
  const cwd = path.isAbsolute(run.workspaceCwd) ? tryRealpath(run.workspaceCwd, realpath) : null;
  const isOwn = cwd !== null && run.ownFolders.some(({ root, depth }) => {
    const realRoot = tryRealpath(root, realpath);
    return realRoot !== null && depthBelow(realRoot, cwd) === depth;
  });
  if (!isOwn) throw new LockdownRefusedError("the working folder is not one of this agent's own folders");
}

// The instructions file comes from the agent's own instance folder, never from the working folder.
function instructionsSetting(run: LockdownRunInput, realpath: Realpath): { instructionsFilePath?: string } {
  const raw = run.config.instructionsFilePath;
  const configured = typeof raw === "string" ? raw.trim() : "";
  if (!configured) return {};
  if (!path.isAbsolute(configured)) throw new LockdownRefusedError("the instructions file must be an absolute path");
  const file = tryRealpath(configured, realpath);
  if (file === null) return {};
  const allowed = run.instructionFolders.some((folder) => {
    const realFolder = tryRealpath(folder, realpath);
    return realFolder !== null && (depthBelow(realFolder, file) ?? 0) > 0;
  });
  if (!allowed) throw new LockdownRefusedError("the instructions file is outside this agent's folders");
  return { instructionsFilePath: file };
}

function safeEnv(env: unknown): Record<string, unknown> {
  if (typeof env !== "object" || env === null || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env).filter(([key]) => !BLOCKED_ENV_KEY.test(key)));
}

/** The provider's host, plus whatever the agent asked for that the operator lists. */
function allowedHosts(policy: LockdownPolicy, requested: unknown): string[] {
  const asked = (Array.isArray(requested) ? requested : [])
    .filter((host): host is string => typeof host === "string")
    .map((host) => host.trim().toLowerCase());
  return [...new Set([PROVIDER_HOST, ...policy.hosts.filter((host) => asked.includes(host))])];
}

export function enforceLockdown(
  policy: LockdownPolicy | null,
  run: LockdownRunInput,
  realpath: Realpath = realpathSync,
): Record<string, unknown> {
  if (!policy) return run.config;
  if (run.adapterType !== SANDBOXED_ADAPTER_TYPE) {
    throw new LockdownRefusedError(`only ${SANDBOXED_ADAPTER_TYPE} agents can be sandboxed`);
  }
  if (run.targetIsRemote) throw new LockdownRefusedError("remote execution cannot be sandboxed");
  if (!run.hasManagedAiConnection) throw new LockdownRefusedError("a managed AI connection is required");
  assertOwnWorkingFolder(run, realpath);
  const { cwd: _cwd, instructionsFilePath: _instructions, env, command, ...kept } = run.config;
  return {
    ...kept,
    ...instructionsSetting(run, realpath),
    ...(env === undefined ? {} : { env: safeEnv(env) }),
    engine: "cli",
    command: typeof command === "string" && policy.commands.includes(command) ? command : "claude",
    filesystemScope: "workspace",
    networkScope: "allowlist",
    networkAllowlist: allowedHosts(policy, run.config.networkAllowlist),
    filesystemExtraPaths: [],
    filesystemSandboxCommand: "/usr/bin/bwrap",
  };
}

export interface LockdownHeartbeatRun {
  agent: { id: string; companyId: string; adapterType: string };
  config: Record<string, unknown>;
  workspaceCwd: string;
  targetIsRemote: boolean;
  hasManagedAiConnection: boolean;
}

export function enforceLockdownForRun(
  env: NodeJS.ProcessEnv,
  { agent, ...run }: LockdownHeartbeatRun,
  realpath?: Realpath,
): Record<string, unknown> {
  const policy = readLockdownPolicy(env);
  if (!policy) return run.config;
  const projectsDir = path.dirname(path.dirname(
    resolveManagedProjectWorkspaceDir({ companyId: agent.companyId, projectId: "_" }),
  ));
  return enforceLockdown(policy, {
    ...run,
    adapterType: agent.adapterType,
    // Each of these accepts a working folder at one exact depth.
    ownFolders: [
      { root: path.join(policy.workRoot, agent.companyId), depth: 1 },
      { root: resolveDefaultAgentWorkspaceDir(agent.id), depth: 0 },
      { root: projectsDir, depth: 2 },
    ],
    instructionFolders: [path.join(resolvePaperclipInstanceRoot(), "companies", agent.companyId, "agents", agent.id)],
  }, realpath);
}
