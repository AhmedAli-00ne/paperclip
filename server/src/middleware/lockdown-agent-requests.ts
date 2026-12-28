// Fork patch: an agent key may make only the changing calls listed here.
// PAPERCLIP_LOCKDOWN=off disables it.
import type { Request, RequestHandler } from "express";

/** Method and path under /api. `:id` is one id; `:key` is a document key, which may hold "_". */
export const AGENT_CALLS: readonly string[] = [
  "POST /companies/:id/issues",
  "POST /issues/:id/children",
  "POST /issues/:id/accepted-plan-decompositions",
  "PATCH /issues/:id",
  "PUT /issues/:id/title",
  "PATCH /issues/:id/kv-labels",
  "POST /issues/:id/checkout",
  "POST /issues/:id/release",
  "POST /issues/:id/comments",
  "DELETE /issues/:id/comments/:id",
  "PUT /issues/:id/documents/:key",
  "DELETE /issues/:id/documents/:key",
  "POST /issues/:id/documents/:key/lock",
  "POST /issues/:id/documents/:key/unlock",
  "POST /issues/:id/documents/:key/revisions/:id/restore",
  "POST /issues/:id/documents/:key/annotations",
  "PATCH /issues/:id/documents/:key/annotations/:id",
  "POST /issues/:id/documents/:key/annotations/:id/comments",
  "POST /companies/:id/issues/:id/attachments",
  "DELETE /attachments/:id",
  "POST /issues/:id/work-products",
  "POST /issues/:id/work-products/:id/review-document",
  "PATCH /work-products/:id",
  "DELETE /work-products/:id",
  "POST /issues/:id/interactions",
  "POST /issues/:id/interactions/:id/accept",
  "POST /issues/:id/interactions/:id/reject",
  "POST /issues/:id/interactions/:id/respond",
  "POST /issues/:id/interactions/:id/verdicts",
  "POST /issues/:id/interactions/:id/withdraw",
  "POST /issues/:id/interactions/:id/dismiss",
  "POST /issues/:id/interactions/:id/skip",
  "POST /issues/:id/interactions/:id/cancel",
  "POST /issues/:id/interactions/:id/resolve-from-comment",
  "POST /issues/:id/inbox-archive",
  "DELETE /issues/:id/inbox-archive",
  "POST /issues/:id/approvals",
  "POST /companies/:id/approvals",
  "POST /approvals/:id/comments",
  "POST /approvals/:id/resubmit",
  "POST /companies/:id/goals",
  "PATCH /goals/:id",
  "POST /agents/me/chat/messages",
  "POST /companies/:id/agent-commentary",
  // The task tools every run is given. They call the routes above with the agent's own key.
  "POST /mcp/project-tools",
];

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const PATTERNS = AGENT_CALLS.map((call) => {
  const [method, path] = call.split(" ");
  const source = path!.replace(/:id/g, "[A-Za-z0-9-]+").replace(/:key/g, "[A-Za-z0-9_-]+");
  return { method, path: new RegExp(`^/api${source}$`) };
});

const APPROVAL_BODY_PATH = /^\/api\/(companies\/[^/]+\/approvals|approvals\/[^/]+\/resubmit)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An approval for a hire, or one that brings agent settings, is not an agent's to send. */
function carriesAgentSettings(req: Request): boolean {
  if (!APPROVAL_BODY_PATH.test(req.path) || !isRecord(req.body)) return false;
  const payload = isRecord(req.body.payload) ? req.body.payload : {};
  return req.body.type === "hire_agent"
    || ["adapterType", "adapterConfig", "runtimeConfig"].some((key) => key in payload);
}

const AGENT_WORKSPACE_PREFERENCES: readonly unknown[] = [undefined, null, "inherit", "shared_workspace"];

/** The workspace fields of a task; an agent may send only the shared ones. */
function choosesWorkspace(task: unknown): boolean {
  if (!isRecord(task)) return false;
  const selection = task.workspaceSelection ?? null;
  const shared = isRecord(selection) && selection.kind === "configured_source" && selection.mode === "shared";
  return (task.executionWorkspaceSettings ?? null) !== null
    || !AGENT_WORKSPACE_PREFERENCES.includes(task.executionWorkspacePreference)
    || (selection !== null && !shared);
}

/** The body itself, and the tasks nested in it. */
function carriesWorkspaceChoice(req: Request): boolean {
  const children = isRecord(req.body) && Array.isArray(req.body.children) ? req.body.children : [];
  return [req.body, ...children].some(choosesWorkspace);
}

function isListed(req: Request): boolean {
  return PATTERNS.some(({ method, path }) => method === req.method && path.test(req.path))
    && !carriesAgentSettings(req)
    && !carriesWorkspaceChoice(req);
}

export function lockdownAgentRequests(): RequestHandler {
  return (req, res, next) => {
    const applies = req.actor.type === "agent" && process.env.PAPERCLIP_LOCKDOWN !== "off";
    if (!applies || READ_METHODS.has(req.method) || isListed(req)) {
      next();
      return;
    }
    res.status(403).json({ error: "This call is not available to agent keys.", code: "lockdown_request_refused" });
  };
}
