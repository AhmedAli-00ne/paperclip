import { describe, expect, it } from "vitest";
import {
  collectAgentAdapterWorkspaceCommandPaths,
  collectExecutionWorkspaceCommandPaths,
  collectIssueWorkspaceCommandPaths,
  collectProjectExecutionWorkspaceCommandPaths,
  collectProjectWorkspaceCommandPaths,
} from "../routes/workspace-command-authz.js";

describe("workspace host-command mutation detection", () => {
  it.each([
    {
      name: "project execution policy commands",
      actual: () => collectProjectExecutionWorkspaceCommandPaths({
        workspaceRuntime: { commands: [{ name: "seed", command: "pnpm seed" }] },
      }),
      expected: "executionWorkspacePolicy.workspaceRuntime.commands[0].command",
    },
    {
      name: "project execution policy services",
      actual: () => collectProjectExecutionWorkspaceCommandPaths({
        workspaceRuntime: { services: [{ name: "web", command: "pnpm dev" }] },
      }),
      expected: "executionWorkspacePolicy.workspaceRuntime.services[0].command",
    },
    {
      name: "project workspace jobs",
      actual: () => collectProjectWorkspaceCommandPaths({
        runtimeConfig: { workspaceRuntime: { jobs: [{ name: "build", command: "pnpm build" }] } },
      }),
      expected: "runtimeConfig.workspaceRuntime.jobs[0].command",
    },
    {
      name: "issue execution workspace services",
      actual: () => collectIssueWorkspaceCommandPaths({
        executionWorkspaceSettings: {
          workspaceRuntime: { services: [{ name: "web", command: "pnpm dev" }] },
        },
      }),
      expected: "executionWorkspaceSettings.workspaceRuntime.services[0].command",
    },
    {
      name: "execution workspace config commands",
      actual: () => collectExecutionWorkspaceCommandPaths({
        config: { workspaceRuntime: { commands: [{ name: "seed", command: "pnpm seed" }] } },
      }),
      expected: "config.workspaceRuntime.commands[0].command",
    },
    {
      name: "execution workspace metadata jobs",
      actual: () => collectExecutionWorkspaceCommandPaths({
        metadata: {
          config: { workspaceRuntime: { jobs: [{ name: "build", command: "pnpm build" }] } },
        },
      }),
      expected: "metadata.config.workspaceRuntime.jobs[0].command",
    },
  ])("detects $name", ({ actual, expected }) => {
    expect(actual()).toContain(expected);
  });

  it("ignores descriptive runtime entries without a command field", () => {
    expect(collectProjectExecutionWorkspaceCommandPaths({
      workspaceRuntime: {
        commands: [{ name: "seed" }],
        services: [{ name: "web", port: 3100 }],
        jobs: [null, "build"],
      },
    })).toEqual([]);
  });
});

describe("workspace folder and repository address detection", () => {
  it.each(["cwd", "repoUrl"])("detects %s on a project workspace", (key) => {
    expect(collectProjectWorkspaceCommandPaths({ [key]: "/home/server" })).toEqual([key]);
    expect(collectProjectWorkspaceCommandPaths({ [key]: "/home/server" }, "workspace")).toEqual([`workspace.${key}`]);
  });

  it("ignores a patch that sets neither", () => {
    expect(collectProjectWorkspaceCommandPaths({ cwd: null, repoUrl: null })).toEqual([]);
    expect(collectProjectWorkspaceCommandPaths({ name: "shop" })).toEqual([]);
  });
});

describe("settings an agent may put on a task", () => {
  const prefix = "assigneeAdapterOverrides.adapterConfig";
  const overrides = (adapterConfig: Record<string, unknown>) =>
    collectIssueWorkspaceCommandPaths({ assigneeAdapterOverrides: { adapterConfig } });

  it("allows the model and effort settings", () => {
    expect(overrides({ model: "m", effort: "high", modelReasoningEffort: "low", reasoningEffort: "low", variant: "max" })).toEqual([]);
  });

  it.each(["command", "env", "engine", "cwd", "extraArgs", "instructionsFilePath", "workspaceStrategy"])("reports %s", (key) => {
    expect(overrides({ [key]: {} })).toEqual([`${prefix}.${key}`]);
  });

  it.each([
    ["a task", (strategy: object) => collectIssueWorkspaceCommandPaths({ executionWorkspaceSettings: { workspaceStrategy: strategy } }),
      "executionWorkspaceSettings.workspaceStrategy"],
    ["a task override", (strategy: object) => overrides({ workspaceStrategy: strategy }), `${prefix}.workspaceStrategy`],
    ["a project", (strategy: object) => collectProjectExecutionWorkspaceCommandPaths({ workspaceStrategy: strategy }),
      "executionWorkspacePolicy.workspaceStrategy"],
    ["an adapter config", (strategy: object) => collectAgentAdapterWorkspaceCommandPaths({ workspaceStrategy: strategy }),
      "adapterConfig.workspaceStrategy"],
  ])("reports a worktree folder set on %s", (_name, collect, path) => {
    expect(collect({ type: "git_worktree", worktreeParentDir: "/work/c1" })).toEqual([`${path}.worktreeParentDir`]);
  });
});
