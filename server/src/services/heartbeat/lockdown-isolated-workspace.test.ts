import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, projects, projectWorkspaces } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "../../__tests__/helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  cleanupExecutionWorkspaceArtifacts,
  ensurePersistedExecutionWorkspaceAvailable,
  realizeExecutionWorkspace,
  restartDesiredRuntimeServicesOnStartup,
  runWorkspaceJobForControl,
  startRuntimeServicesForWorkspaceControl,
} from "../workspace-runtime.js";
import { LockdownRefusedError } from "./enforced-lockdown.js";
import { prepareProjectRepositoryWorkspaces, provisionExecutionWorkspaceForFreshnessDecision } from "./workspaces.js";

const run = promisify(execFile);
const ADAPTER = "isolated_workspace_probe";
const execute = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false }));
const dirs: string[] = [];

async function tempDir() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "lockdown-isolated-")));
  dirs.push(dir);
  return dir;
}

/** A repository with one commit and a second branch. */
async function repository() {
  const repo = await tempDir();
  await run("git", ["init"], { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "x\n");
  await run("git", ["add", "README.md"], { cwd: repo });
  await run("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"], { cwd: repo });
  await run("git", ["branch", "CON-1"], { cwd: repo });
  return repo;
}

/** What preparing a workspace would add to: top-level entries, worktrees and branches. */
async function contents(repo: string) {
  const git = async (...args: string[]) => (await run("git", args, { cwd: repo })).stdout;
  return {
    entries: (await readdir(repo)).sort(),
    worktrees: await git("worktree", "list", "--porcelain"),
    branches: await git("branch", "--list"),
  };
}

const base = (repo: string) => ({
  baseCwd: repo, source: "project_primary" as const, projectId: "project", workspaceId: "workspace",
  repoUrl: null, repoRef: null,
});
const issue = { id: "issue", identifier: "CON-1", title: "Task" };
const agent = { id: "agent", name: "Agent", companyId: "company" };
const refused = { code: "lockdown_refused" };

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("isolated workspaces under the server lockdown", () => {
  beforeAll(() => vi.stubEnv("PAPERCLIP_LOCKDOWN", ""));

  it("creates no worktree", async () => {
    const repo = await repository();
    const before = await contents(repo);
    await expect(realizeExecutionWorkspace({
      base: base(repo), config: { workspaceStrategy: { type: "git_worktree" } }, issue, agent,
    })).rejects.toMatchObject(refused);
    expect(await contents(repo)).toEqual(before);
  });

  it("restores no worktree", async () => {
    const repo = await repository();
    const before = await contents(repo);
    const cwd = path.join(repo, ".paperclip", "worktrees", "CON-1");
    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: base(repo), issue, agent,
      workspace: { id: "w", mode: "isolated_workspace", strategyType: "git_worktree", cwd, providerRef: cwd,
        projectId: "project", projectWorkspaceId: "workspace", repoUrl: null, baseRef: null, branchName: "CON-1" },
    })).rejects.toMatchObject(refused);
    expect(await contents(repo)).toEqual(before);
  });

  it("leaves the plain shared folder alone", async () => {
    const repo = await tempDir();
    await expect(realizeExecutionWorkspace({ base: base(repo), config: {}, issue, agent }))
      .resolves.toMatchObject({ strategy: "project_primary", cwd: repo });
    await expect(ensurePersistedExecutionWorkspaceAvailable({
      base: base(repo), issue, agent,
      workspace: { mode: "shared_workspace", strategyType: "project_primary", cwd: repo, providerRef: null,
        projectId: "project", projectWorkspaceId: "workspace", repoUrl: null, baseRef: null, branchName: null },
    })).resolves.toMatchObject({ cwd: repo });
  });

  it("keeps the refusal when it comes from restoring a task's workspace", async () => {
    await expect(provisionExecutionWorkspaceForFreshnessDecision({
      requestedShouldReuseExisting: true,
      issueRef: null,
      runId: "run",
      workspaceConfigFreshness: { action: "reuse", reason: null, changedFields: [] } as never,
      restoreExistingWorkspace: async () => { throw new LockdownRefusedError("example"); },
      realizeWorkspace: async () => ({}),
    })).rejects.toMatchObject(refused);
  });
});

const project = (...repos: string[]) => repos.map((repoUrl, index) => ({ id: `source-${index}`, repoUrl, repoRef: null }));

describe("one repository under the server lockdown", () => {
  beforeAll(() => vi.stubEnv("PAPERCLIP_LOCKDOWN", ""));

  it("leaves the folder as it is", async () => {
    const cwd = await repository();
    await mkdir(path.join(cwd, ".paperclip-repositories", "kept"), { recursive: true });
    await writeFile(path.join(cwd, ".paperclip-repositories", "kept", "notes.md"), "x\n");
    const listing = async () => ({
      files: (await readdir(cwd, { recursive: true })).filter((entry) => !entry.startsWith(`.git${path.sep}`)).sort(),
      exclude: await readFile(path.join(cwd, ".git", "info", "exclude"), "utf8"),
    });
    const before = await listing();
    await expect(prepareProjectRepositoryWorkspaces({
      cwd, anchorRepoUrl: "https://example.com/one.git", workspaces: project("https://example.com/one.git"),
    })).resolves.toEqual([]);
    expect(await listing()).toEqual(before);
  });

  it("refuses several repositories and creates nothing", async () => {
    const first = await repository();
    const second = await repository();
    const cwd = await tempDir();
    await expect(prepareProjectRepositoryWorkspaces({ cwd, anchorRepoUrl: first, workspaces: project(first, second) }))
      .rejects.toMatchObject({ code: "lockdown_refused", message: "Run refused by the server lockdown: a locked run uses one repository." });
    expect(await readdir(cwd)).toEqual([]);
  });

  it("prepares the other repository when the lockdown is off", async () => {
    vi.stubEnv("PAPERCLIP_LOCKDOWN", "off");
    try {
      const first = await repository();
      const second = await repository();
      const cwd = await repository();
      await expect(prepareProjectRepositoryWorkspaces({ cwd, anchorRepoUrl: first, workspaces: project(first, second) }))
        .resolves.toHaveLength(1);
    } finally {
      vi.stubEnv("PAPERCLIP_LOCKDOWN", "");
    }
  });
});

const COMMAND = "touch ran; sleep 2";
const noCommands = { code: "lockdown_refused", message: "Run refused by the server lockdown: workspace commands are not available." };
const realized = (cwd: string) => ({
  ...base(cwd), strategy: "project_primary" as const, cwd, branchName: null, worktreePath: null,
  warnings: [], created: false, branchCreatedByRuntime: false,
});
const services = { services: [{ name: "web", command: COMMAND }] };

describe("workspace commands under the server lockdown", () => {
  beforeAll(() => vi.stubEnv("PAPERCLIP_LOCKDOWN", ""));

  it("runs no job", async () => {
    const cwd = await tempDir();
    await expect(runWorkspaceJobForControl({ actor: agent, issue: null, workspace: realized(cwd), command: { name: "job", command: COMMAND } }))
      .rejects.toMatchObject(noCommands);
    expect(await readdir(cwd)).toEqual([]);
  });

  it.each([undefined, COMMAND])("starts no service (provision command: %s)", async (runtimeProvisionCommand) => {
    const cwd = await tempDir();
    await expect(startRuntimeServicesForWorkspaceControl({
      actor: agent, issue: null, workspace: realized(cwd), adapterEnv: {},
      config: { workspaceRuntime: services, runtimeProvisionCommand },
    })).rejects.toMatchObject(noCommands);
    expect(await readdir(cwd)).toEqual([]);
  });

  const cleanUp = (cwd: string, teardownCommand: string | null) => cleanupExecutionWorkspaceArtifacts({
    workspace: { id: randomUUID(), companyId: "company", cwd, providerType: "local_fs", providerRef: null, branchName: null,
      repoUrl: null, baseRef: null, projectId: null, projectWorkspaceId: null, sourceIssueId: null },
    teardownCommand,
  });

  it("runs no cleanup command", async () => {
    const cwd = await tempDir();
    const result = await cleanUp(cwd, COMMAND);
    expect(result.warnings).toEqual([noCommands.message]);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("cleans up a workspace without commands as before", async () => {
    await expect(cleanUp(await tempDir(), null)).resolves.toMatchObject({ cleaned: true, warnings: [] });
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("a run of a task in an isolated project", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_LOCKDOWN", "");
    vi.stubEnv("PAPERCLIP_HOME", await tempDir());
    vi.stubEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100/api");
    vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", "authenticated");
    vi.stubEnv("PAPERCLIP_AUTH_DISABLE_SIGN_UP", "true");
    vi.stubEnv("PAPERCLIP_LOCKDOWN_WORK_ROOT", "/work");
    vi.stubEnv("PAPERCLIP_LOCKDOWN_HOSTS", "example.com");
    vi.stubEnv("PAPERCLIP_LOCKDOWN_COMMANDS", "");
    database = await startEmbeddedPostgresTestDatabase("lockdown-isolated-");
    db = createDb(database.connectionString);
    registerServerAdapter({
      type: ADAPTER,
      execute,
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 180_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await db?.$client.end();
    await database?.cleanup();
  });

  /** One task in a new company, run to its end. */
  async function runTask(repo: string, options: { policy?: Record<string, unknown>; adapterConfig?: Record<string, unknown> }) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const userId = randomUUID();
    const prefix = `T${companyId.slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "C1", issuePrefix: prefix, defaultResponsibleUserId: userId });
    await db.insert(authUsers).values({ id: userId, name: "Person", email: `${userId}@example.com`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", adapterType: ADAPTER, status: "idle",
      adapterConfig: options.adapterConfig ?? {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project", executionWorkspacePolicy: options.policy ?? null });
    await db.insert(projectWorkspaces).values({ companyId, projectId, name: "Primary", cwd: repo, isPrimary: true });
    // The task itself names no workspace: it takes the project's.
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Task", status: "todo", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1, identifier: `${prefix}-1` });

    const heartbeat = heartbeatService(db);
    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.reconcileStrandedAssignedIssues();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    return runs.map((row) => [row.status, row.errorCode, row.error]);
  }

  it("is refused once, and creates nothing", async () => {
    const repo = await repository();
    const before = await contents(repo);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    const runs = await runTask(repo, { policy: {
      enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } } });
    expect(await contents(repo)).toEqual(before);
    expect(runs).toEqual([[
      "failed", "lockdown_refused", "Run refused by the server lockdown: isolated workspaces are not available.",
    ]]);
    expect(execute).not.toHaveBeenCalled();
  }, 120_000);

  it("is refused once when a service is configured, and starts nothing", async () => {
    const repo = await repository();
    const before = await contents(repo);
    const runs = await runTask(repo, { adapterConfig: { workspaceRuntime: services } });
    expect(await contents(repo)).toEqual(before);
    expect(runs).toEqual([["failed", noCommands.code, noCommands.message]]);
    expect(execute).not.toHaveBeenCalled();
  }, 120_000);

  it("restores no stored service when the server starts, and counts no failure", async () => {
    const repo = await repository();
    const before = await contents(repo);
    const companyId = randomUUID();
    const projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "C2", issuePrefix: "STO" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project" });
    await db.insert(projectWorkspaces).values({ companyId, projectId, name: "Primary", cwd: repo, isPrimary: true,
      metadata: { runtimeConfig: { workspaceRuntime: services, desiredState: "running" } } });
    await expect(restartDesiredRuntimeServicesOnStartup(db)).resolves.toEqual({ restarted: 0, failed: 0 });
    expect(await contents(repo)).toEqual(before);
  }, 120_000);
});
