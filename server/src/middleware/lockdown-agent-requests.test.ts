import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb, instanceUserRoles } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createApp } from "../app.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { AGENT_CALLS, lockdownAgentRequests } from "./lockdown-agent-requests.js";

afterAll(() => vi.unstubAllEnvs());

function appFor(actor: "agent" | "board" | "none") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: actor, source: "none" } as typeof req.actor;
    next();
  });
  app.use(lockdownAgentRequests());
  app.use((_req, res) => {
    res.json({ passed: true });
  });
  return app;
}

describe("lockdownAgentRequests", () => {
  beforeAll(() => vi.stubEnv("PAPERCLIP_LOCKDOWN", ""));
  const agent = appFor("agent");

  it.each([
    ["post", "/api/companies/c1/issues"],
    ["patch", "/api/issues/ABC-12"],
    ["put", "/api/issues/ABC-12/title"],
    ["post", "/api/issues/i1/checkout"],
    ["post", "/api/issues/i1/release"],
    ["post", "/api/issues/i1/comments?x=1"],
    ["put", "/api/issues/i1/documents/decision_log"],
    ["post", "/api/companies/c1/issues/i1/attachments"],
    ["post", "/api/issues/i1/work-products"],
    ["post", "/api/issues/i1/interactions/x1/respond"],
    ["delete", "/api/issues/i1/inbox-archive"],
    ["post", "/api/issues/i1/approvals"],
    ["post", "/api/approvals/a1/comments"],
    ["patch", "/api/goals/g1"],
    ["post", "/api/agents/me/chat/messages"],
    ["post", "/api/companies/c1/agent-commentary"],
    ["post", "/api/mcp/project-tools"],
  ] as const)("lets an agent %s %s", async (method, path) => {
    expect((await request(agent)[method](path)).status).toBe(200);
  });

  it.each([
    ["post", "/api/companies/c1/adapters/claude_local/test-environment"],
    ["post", "/api/companies/c1/imports/apply"],
    ["post", "/api/companies/c1/agent-hires"],
    ["post", "/api/companies/c1/agents"],
    ["patch", "/api/agents/a1"],
    ["patch", "/api/agents/me"],
    ["post", "/api/companies/c1/projects"],
    ["patch", "/api/projects/p1"],
    ["post", "/api/approvals/a1/approve"],
    ["delete", "/api/issues/i1"],
    ["post", "/mcp/anything"],
    // other spellings of a listed call
    ["patch", "/api/issues/i1/"],
    ["patch", "/api//issues/i1"],
    ["patch", "/API/issues/i1"],
    ["patch", "/api/Issues/i1"],
    ["patch", "/api/issues/i%31"],
    ["patch", "/api/issues/.."],
    ["post", "/api/issues/i1%2Fcheckout"],
  ] as const)("refuses an agent %s %s", async (method, path) => {
    const res = await request(agent)[method](path);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: expect.any(String), code: "lockdown_request_refused" });
  });

  it("lets agents read", async () => {
    for (const method of ["get", "head", "options"] as const) {
      expect((await request(agent)[method]("/api/companies/c1/agents")).status).toBe(200);
    }
  });

  it.each([
    ["ask for a hire", "/api/companies/c1/approvals", { type: "hire_agent", payload: {} }],
    ["send agent settings with an approval", "/api/companies/c1/approvals", { type: "request_board_approval", payload: { adapterConfig: {} } }],
    ["resubmit agent settings", "/api/approvals/a1/resubmit", { payload: { adapterType: "claude_local" } }],
  ])("does not let an agent %s", async (_name, path, body) => {
    expect((await request(agent).post(path).send(body)).status).toBe(403);
  });

  const own = "11111111-1111-4111-8111-111111111111";
  const isolated = { mode: "isolated_workspace" };
  it.each([
    ["workspace settings", "post", "/api/companies/c1/issues", { executionWorkspaceSettings: isolated }],
    ["empty workspace settings", "patch", "/api/issues/i1", { executionWorkspaceSettings: {} }],
    ["settings on a child task", "post", "/api/issues/i1/children", { executionWorkspaceSettings: { environmentId: own } }],
    ["settings on a planned task", "post", "/api/issues/i1/accepted-plan-decompositions", { children: [{ title: "a" }, { executionWorkspaceSettings: isolated }] }],
    ["a new isolated folder", "post", "/api/companies/c1/issues", { workspaceSelection: { kind: "configured_source", projectWorkspaceId: own, mode: "managed_isolated" } }],
    ["a task folder", "patch", "/api/issues/i1", { workspaceSelection: { kind: "task_directory" } }],
    ["an existing workspace", "post", "/api/issues/i1/children", { workspaceSelection: { kind: "existing", workspaceId: own } }],
    ["an isolated preference", "post", "/api/issues/i1/accepted-plan-decompositions", { children: [{ executionWorkspacePreference: "isolated_workspace" }] }],
    ["a reuse preference", "patch", "/api/issues/i1", { executionWorkspacePreference: "reuse_existing" }],
  ] as const)("does not let an agent send %s", async (_name, method, path, body) => {
    const res = await request(agent)[method](path).send(body);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("lockdown_request_refused");
  });

  it.each([
    { executionWorkspaceSettings: null, executionWorkspacePreference: null },
    { executionWorkspacePreference: "inherit" },
    { executionWorkspacePreference: "shared_workspace" },
    { workspaceSelection: { kind: "configured_source", projectWorkspaceId: own, mode: "shared" } },
    { children: [{ title: "a", executionWorkspaceSettings: null }] },
  ])("lets an agent send %j", async (body) => {
    expect((await request(agent).post("/api/companies/c1/issues").send(body)).status).toBe(200);
  });

  it("lets an agent ask for and resubmit other approvals", async () => {
    const body = { type: "request_board_approval", payload: { title: "t" } };
    expect((await request(agent).post("/api/companies/c1/approvals").send(body)).status).toBe(200);
    expect((await request(agent).post("/api/approvals/a1/resubmit").send({})).status).toBe(200);
  });

  it("does not touch board users or calls without a key", async () => {
    for (const actor of ["board", "none"] as const) {
      expect((await request(appFor(actor)).post("/api/companies/c1/imports/apply")).status).toBe(200);
    }
  });

  it("is disabled by off", async () => {
    vi.stubEnv("PAPERCLIP_LOCKDOWN", "off");
    expect((await request(agent).post("/api/companies/c1/imports/apply")).status).toBe(200);
    vi.stubEnv("PAPERCLIP_LOCKDOWN", "");
  });
});

/** Every changing route an agent key can reach in the real app. A new entry here needs a decision. */
const REACHABLE: string[] = [
  "DELETE /api/attachments/:attachmentId",
  "DELETE /api/issues/:id/comments/:commentId",
  "DELETE /api/issues/:id/documents/:key",
  "DELETE /api/issues/:id/inbox-archive",
  "DELETE /api/work-products/:id",
  "PATCH /api/goals/:id",
  "PATCH /api/issues/:id",
  "PATCH /api/issues/:id/documents/:key/annotations/:threadId",
  "PATCH /api/issues/:id/kv-labels",
  "PATCH /api/work-products/:id",
  "POST /api/agents/me/chat/messages",
  "POST /api/approvals/:id/comments",
  "POST /api/approvals/:id/resubmit",
  "POST /api/companies/:companyId/agent-commentary",
  "POST /api/companies/:companyId/approvals",
  "POST /api/companies/:companyId/goals",
  "POST /api/companies/:companyId/issues",
  "POST /api/companies/:companyId/issues/:issueId/attachments",
  "POST /api/issues/:id/accepted-plan-decompositions",
  "POST /api/issues/:id/approvals",
  "POST /api/issues/:id/checkout",
  "POST /api/issues/:id/children",
  "POST /api/issues/:id/comments",
  "POST /api/issues/:id/documents/:key/annotations",
  "POST /api/issues/:id/documents/:key/annotations/:threadId/comments",
  "POST /api/issues/:id/documents/:key/lock",
  "POST /api/issues/:id/documents/:key/revisions/:revisionId/restore",
  "POST /api/issues/:id/documents/:key/unlock",
  "POST /api/issues/:id/inbox-archive",
  "POST /api/issues/:id/interactions",
  "POST /api/issues/:id/interactions/:interactionId/accept",
  "POST /api/issues/:id/interactions/:interactionId/cancel",
  "POST /api/issues/:id/interactions/:interactionId/dismiss",
  "POST /api/issues/:id/interactions/:interactionId/reject",
  "POST /api/issues/:id/interactions/:interactionId/resolve-from-comment",
  "POST /api/issues/:id/interactions/:interactionId/respond",
  "POST /api/issues/:id/interactions/:interactionId/skip",
  "POST /api/issues/:id/interactions/:interactionId/verdicts",
  "POST /api/issues/:id/interactions/:interactionId/withdraw",
  "POST /api/issues/:id/release",
  "POST /api/issues/:id/work-products",
  "POST /api/issues/:id/work-products/:workProductId/review-document",
  "POST /api/mcp/project-tools",
  "PUT /api/issues/:id/documents/:key",
  "PUT /api/issues/:id/title",
];

type Layer = {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
};

/** Whether some request to the registered route also matches a listed call. */
function overlaps(route: string, call: string): boolean {
  const routeParts = route.split("/");
  const callParts = call.split("/");
  for (const [index, part] of routeParts.entries()) {
    if (part.includes("*") || part.includes("{")) return callParts.length >= index;
    const wanted = callParts[index];
    if (wanted === undefined) return false;
    if (part.includes(":")) continue;
    if (wanted.startsWith(":") ? !/^[A-Za-z0-9_-]+$/.test(part) : wanted !== part) return false;
  }
  return routeParts.length === callParts.length;
}

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("lockdownAgentRequests in the app", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let directory: string;
  const mounts = new WeakMap<object, string>();
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  const companyId = randomUUID();
  const keys = { board: `pcp_board_${randomUUID()}`, agent: `pcp_agent_${randomUUID()}` };

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_LOCKDOWN", "");
    database = await startEmbeddedPostgresTestDatabase("lockdown-agent-requests-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "lockdown-agent-requests-"));
    const agentId = randomUUID();
    const userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "C1", issuePrefix: "CON" });
    await db.insert(authUsers).values({ id: userId, name: "Person", email: "person@example.com", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", adapterType: "process", status: "idle",
      permissions: { canCreateAgents: true }, runtimeConfig: { heartbeat: { wakeOnDemand: false, intervalSec: 0 } } });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(boardApiKeys).values({ userId, name: "Board", keyHash: hash(keys.board) });
    await db.insert(agentApiKeys).values({ companyId, agentId, name: "Agent", keyHash: hash(keys.agent), responsibleUserId: userId });

    // Remember where each router is mounted while the app is built.
    const prototype = express.Router.prototype as unknown as { stack: Layer[]; use: (...args: unknown[]) => unknown };
    const use = prototype.use;
    prototype.use = function (this: typeof prototype, ...args: unknown[]) {
      const before = this.stack.length;
      const result = use.apply(this, args);
      if (typeof args[0] === "string") for (const layer of this.stack.slice(before)) mounts.set(layer, args[0]);
      return result;
    };
    try {
      app = await createApp(db, {
        uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
        deploymentMode: "authenticated", deploymentExposure: "private", authReady: true, companyDeletionEnabled: true,
        authPublicBaseUrl: "https://server.example", betterAuthHandler: (_req, res) => void res.end(),
        databaseBackupService: {} as never, serverMetricsEnabled: true, managedPluginAutoInstall: [],
        storageService: createStorageService(createLocalDiskStorageProvider(directory)),
        decisionServiceOptions: { wakeOriginAgent: async () => null },
      });
    } finally {
      prototype.use = use;
    }
    await app.locals.bundledPluginsStartup;
  }, 180_000);

  afterAll(async () => {
    await app?.locals.paperclipShutdown?.();
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function changingRoutes(stack: Layer[], prefix: string): string[] {
    return stack.flatMap((layer) => {
      if (!layer.route) return layer.handle.stack ? changingRoutes(layer.handle.stack, prefix + (mounts.get(layer) ?? "")) : [];
      const methods = Object.keys(layer.route.methods).filter((method) => !["get", "head", "options"].includes(method));
      return [layer.route.path].flat().flatMap((path) =>
        methods.map((method) => `${method.toUpperCase()} ${`${prefix}${path}`.replace(/(?<=.)\/$/, "")}`));
    });
  }

  it("lets an agent reach only the written routes", () => {
    const routes = [...new Set(changingRoutes((app as unknown as { router: { stack: Layer[] } }).router.stack, ""))];
    expect(routes.length).toBeGreaterThan(500);
    const calls = AGENT_CALLS.map((call) => {
      const [method, path] = call.split(" ");
      return { call, method, path: `/api${path}` };
    });
    const matching = (route: string, entry: (typeof calls)[number]) => {
      const [method, path] = route.split(" ");
      return (method === entry.method || method === "_ALL") && overlaps(path!, entry.path);
    };
    const reachable = routes.filter((route) => calls.some((entry) => matching(route, entry))).sort();
    console.log(`Changing routes an agent key can reach:\n${reachable.join("\n")}`);
    expect(reachable).toEqual(REACHABLE);
    expect(calls.filter((entry) => !routes.some((route) => matching(route, entry))).map((entry) => entry.call)).toEqual([]);
  });

  it("refuses an agent key the adapter test, and not a board user", async () => {
    const call = (key: string) => request(app).post(`/api/companies/${companyId}/adapters/claude_local/test-environment`)
      .set("authorization", `Bearer ${key}`).send({ adapterConfig: "not an object" });
    const agent = await call(keys.agent);
    expect(agent.status).toBe(403);
    expect(agent.body.code).toBe("lockdown_request_refused");
    // The list does not apply to a board user; the body is invalid, so the route answers 400.
    expect((await call(keys.board)).status).toBe(400);
  });

  it("lets an agent key choose only a shared workspace", async () => {
    const create = (body: object) => request(app).post(`/api/companies/${companyId}/issues`)
      .set("authorization", `Bearer ${keys.agent}`).send({ title: "Task", ...body });
    for (const body of [
      { executionWorkspaceSettings: { mode: "isolated_workspace" } },
      { workspaceSelection: { kind: "configured_source", projectWorkspaceId: randomUUID(), mode: "managed_isolated" } },
      { executionWorkspacePreference: "isolated_workspace" },
    ]) {
      const res = await create(body);
      expect(res.body).toMatchObject({ code: "lockdown_request_refused" });
      expect(res.status).toBe(403);
    }
    expect((await create({ executionWorkspaceSettings: null })).status).toBe(201);
  });
});
