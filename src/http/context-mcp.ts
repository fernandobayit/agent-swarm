import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  completeTask,
  createTaskExtended,
  failTask,
  getAllAgents,
  getChildTasks,
  updateAgentStatusFromCapacity,
  updateTaskProgress,
} from "../be/db";
import { getStorage } from "../be/storage";
import { hasCapability } from "../server";
import { runTaskTerminalEffects } from "../tasks/task-terminal-effects";
import { getTaskOutputValidationError } from "../tasks/terminal-result-guard";
import { parseEnabledTools } from "../utils/enabled-tools";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { resolveMcpSessionOptions } from "./mcp";
import { type Context, decodeNotes, resolveContext, save } from "./session-context";
import { jsonError } from "./utils";

const scope = z.enum(["session", "group"]);
const text = z.string().trim().min(1).max(4000);
const self = { taskId: z.uuid().optional() };
const memory = z.strictObject({
  content: text,
  scope: scope.default("session"),
  kind: z.enum(["memory", "decision"]).default("memory"),
});
const search = z.strictObject({
  query: z.string().max(256).default(""),
  offset: z.number().int().min(0).max(1000000).default(0),
});
const send = z.strictObject({
  agentId: z.string().min(1).max(256),
  task: z.string().trim().min(1).max(32000),
  parentTaskId: z.uuid().optional(),
});
const progress = z.strictObject({
  ...self,
  progress: text.optional(),
  status: z.enum(["in_progress", "completed", "failed"]).optional(),
  output: z.string().max(100000).optional(),
  failureReason: text.optional(),
  learning: z.strictObject({ text, scope: scope.default("session") }).optional(),
});
const scripts = {
  "context-recall": "memory-search",
  "context-record": "memory-store",
  "context-delegate": "send-task",
  "context-progress": "store-progress",
  "context-children": "get-tasks",
  "context-agents": "get-swarm",
} as const;
const schemas = {
  "get-swarm": z.strictObject({}),
  "get-task-details": z.strictObject(self),
  "get-tasks": z.strictObject({}),
  "memory-store": memory,
  "memory-search": search,
  "send-task": send,
  "store-progress": progress,
  "script-run": z.strictObject({
    name: z.enum(Object.keys(scripts) as (keyof typeof scripts)[]),
    args: z.record(z.string(), z.unknown()),
  }),
};
const descriptions: Record<keyof typeof schemas, string> = {
  "get-swarm": "List agent names and IDs for delegation.",
  "get-task-details": "Read the assigned task only.",
  "get-tasks": "List direct children of this task and their results.",
  "memory-store":
    "Record a private session memory or explicitly share a decision with this joined group.",
  "memory-search": "Literal search over authorized notes. Next offset continues the scan.",
  "send-task": "Delegate to an agent within the current session. Parent and group are inherited.",
  "store-progress":
    "Update or finish this task. Output stays private to the session. Learning defaults to session.",
  "script-run":
    "Built-in context scripts only. context-recall takes memory-search args, context-record takes memory-store args, context-delegate takes send-task args, context-progress takes store-progress args, context-agents and context-children take {}.",
};

async function record(ctx: Context, input: z.infer<typeof memory>) {
  const { kind, content: text, scope } = input;
  const ok = await save(
    ctx,
    scope === "group"
      ? { action: "group", groupId: ctx.member?.group_id ?? "", kind, text }
      : { action: "session", kind, text },
  );
  if (!ok) throw Error();
  return { saved: true, scope };
}

async function recall(ctx: Context, input: z.infer<typeof search>) {
  const query = input.query.toLowerCase();
  const notes = [];
  let offset = input.offset;
  // Decrypt only authorized rows. Bound both the scan and result per request.
  for (let i = 0; i < 10; i++) {
    const rows = await ctx.repo.contextNotes(ctx.rootId, ctx.members, ctx.global, offset);
    for (const note of decodeNotes(ctx, rows)) {
      offset++;
      if (note.text.toLowerCase().includes(query)) notes.push(note);
      if (notes.length === 10) return { notes, nextOffset: offset };
    }
    if (rows.length <= 30) return { notes, nextOffset: null };
  }
  return { notes, nextOffset: offset };
}

async function agents() {
  return (await getAllAgents({ slim: true })).map(({ id, name, isLead }) => ({ id, name, isLead }));
}

async function delegate(ctx: Context, input: z.infer<typeof send>) {
  const parent = ctx.task;
  if (
    !ctx.canDelegate ||
    (input.parentTaskId && input.parentTaskId !== parent.id) ||
    !(await agents()).some((a) => a.id === input.agentId)
  )
    throw Error();
  const child = await createTaskExtended(scrubSecrets(input.task), {
    source: "mcp",
    agentId: input.agentId,
    creatorAgentId: parent.agentId!,
    requestedByUserId: ctx.owner,
    parentTaskId: parent.id,
    sourceTaskId: parent.id,
    dispatchedByTaskId: parent.id,
    key: parent.key,
  });
  if (
    child.key !== parent.key ||
    child.requestedByUserId !== ctx.owner ||
    child.parentTaskId !== parent.id
  )
    throw Error();
  return { taskId: child.id, status: child.status };
}

async function report(ctx: Context, input: z.infer<typeof progress>) {
  const { task } = ctx;
  if (!ctx.canEdit || (input.taskId && input.taskId !== task.id)) throw Error();
  if (input.learning)
    await record(ctx, {
      scope: input.learning.scope,
      kind: "memory",
      content: input.learning.text,
    });
  if (input.progress) await updateTaskProgress(task.id, scrubSecrets(input.progress));
  const { status, output, failureReason } = input;
  if (status === "completed" || status === "failed") {
    if (status === "completed" && getTaskOutputValidationError(task.outputSchema, output))
      throw Error();
    const result =
      status === "completed"
        ? await completeTask(task.id, output, { statusKind: "agent" })
        : await failTask(task.id, failureReason ?? "Task failed", { statusKind: "agent" });
    if (!result) throw Error();
    await updateAgentStatusFromCapacity(task.agentId!);
    getStorage().afterCommit(() => {
      void runTaskTerminalEffects({
        task: result,
        status,
        output,
        failureReason,
        agentId: task.agentId!,
      }).catch(() => console.warn("Scoped terminal follow-up failed"));
    });
  }
  return { success: true, taskId: task.id, status: status ?? task.status };
}

async function execute(
  ctx: Context,
  name: string,
  args: unknown,
  permitted: (tool: string) => boolean,
): Promise<unknown> {
  const { task } = ctx;
  switch (name) {
    case "get-swarm":
      schemas[name].parse(args);
      return agents();
    case "get-task-details": {
      const { taskId } = schemas[name].parse(args);
      if (taskId && taskId !== task.id) throw Error();
      return {
        id: task.id,
        status: task.status,
        task: scrubSecrets(task.task),
        groupId: ctx.member?.group_id ?? null,
      };
    }
    case "get-tasks":
      schemas[name].parse(args);
      return (await getChildTasks(task.id))
        .filter(
          (t) =>
            t.parentTaskId === task.id &&
            t.requestedByUserId === ctx.owner &&
            t.key === task.key &&
            t.status !== "draft",
        )
        .slice(0, 50)
        .map(({ id, status, agentId, progress, output }) => ({
          id,
          status,
          agentId,
          progress: progress && scrubSecrets(progress).slice(0, 1000),
          output: output && scrubSecrets(output).slice(0, 4000),
        }));
    case "send-task":
      return delegate(ctx, send.parse(args));
    case "memory-store":
      return record(ctx, memory.parse(args));
    case "memory-search":
      return recall(ctx, search.parse(args));
    case "store-progress": {
      const update = progress.parse(args);
      if (update.learning && !permitted("memory-store")) throw Error();
      return report(ctx, update);
    }
    case "script-run": {
      // Static entry points. No catalog lookup, arbitrary JS or subcredentials.
      const script = schemas[name].parse(args);
      const target = scripts[script.name];
      if (!permitted(target)) throw Error();
      return execute(ctx, target, script.args, permitted);
    }
    default:
      throw Error();
  }
}

// Stateless: a transport/session ID can never switch the bearer on an existing server.
export async function handleContextMcp(req: IncomingMessage, res: ServerResponse, body: unknown) {
  const auth = getRequestAuth(req);
  if (
    auth?.kind !== "agent" ||
    auth.tokenKind !== "task" ||
    !auth.taskId ||
    req.headers["x-source-task-id"] !== auth.taskId
  ) {
    jsonError(res, "Task credential required", 403);
    return true;
  }
  const id = auth.taskId;
  const run = <T>(fn: (ctx: Context) => Promise<T>) =>
    getStorage().transaction(async () => {
      await getStorage().repos.agents.lockAgent(auth.agentId);
      const ctx = await resolveContext(auth, id);
      const epoch = req.headers["x-task-claim-epoch"];
      if (
        !ctx ||
        ctx.task.status !== "in_progress" ||
        (epoch !== undefined && epoch !== String(ctx.task.claimEpoch ?? 0))
      )
        throw Error();
      return fn(ctx);
    });
  if (!(await run(async () => true).catch(() => false))) {
    jsonError(res, "Inactive task capability", 403);
    return true;
  }
  const options = await resolveMcpSessionOptions(auth.agentId, undefined);
  const allowed = parseEnabledTools(options.enabledTools);
  const scriptsOnly = !allowed && options.scriptsOnly;
  const permitted = (name: string) =>
    allowed
      ? allowed.includes(name)
      : hasCapability(
          name.startsWith("memory-") ? "memory" : name === "script-run" ? "scripts" : "core",
        );
  const exposed = (name: string) => (scriptsOnly ? name === "script-run" : permitted(name));
  const server = new Server(
    { name: "session-context", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(schemas)
      .filter(([name]) => exposed(name))
      .map(([name, schema]) => ({
        name,
        description: descriptions[name as keyof typeof schemas],
        inputSchema: {
          ...z.toJSONSchema(schema, { io: "input", target: "draft-7" }),
          type: "object" as const,
        },
      })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      if (!exposed(params.name)) throw Error();
      const data = await run((ctx) => execute(ctx, params.name, params.arguments ?? {}, permitted));
      return { content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Denied or invalid scoped operation. Check task, scope and tool arguments.",
          },
        ],
      };
    }
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.setHeader("Cache-Control", "private, no-store");
  res.once("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
  return true;
}
