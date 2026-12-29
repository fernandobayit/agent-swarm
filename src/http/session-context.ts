import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { canWriteAssetKey, sessionGroupKey } from "../assets/key";
import { artifactPage, listArtifacts, safeAttachmentAddress } from "../be/artifacts";
import { decryptSecret, encryptSecret, getEncryptionKey } from "../be/crypto";
import { getTaskAttachments, getTaskById } from "../be/db";
import { showsScheduleRuns } from "../be/db/session-tree";
import { getUserGrant } from "../be/rbac-roles";
import { getSessionRoot, sessionAccessForRoot } from "../be/session-shares";
import { getStorage } from "../be/storage";
import { findUserById } from "../be/users";
import { isolatedContext } from "../utils/context-mode";
import { getRequestAuth, type HttpRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { canBrowseFiles, ensureFileStorageProvider, sendDownload } from "./fs";
import { route } from "./route-def";
import { jsonError } from "./utils";

const params = z.object({ taskId: z.uuid() });
const common = {
  path: "/api/session-context/{taskId}",
  pattern: ["api", "session-context", null],
  params,
  tags: ["Sessions"],
  session: { taskParam: "taskId" },
  rbac: { permission: "task.read.own" },
} as const;
const errors = {
  403: { description: "Context access denied" },
  404: { description: "Disabled or unavailable" },
};
const note = z.object({
  id: z.uuid(),
  scope: z.enum(["session", "group", "global"]),
  kind: z.enum(["memory", "decision"]),
  text: z.string(),
  created: z.string(),
  rootId: z.string().nullable(),
  author: z.string(),
});
const history = z.array(
  z.object({ id: z.uuid(), task: z.string(), output: z.string().optional() }),
);
const result = z.object({
  history,
  rootId: z.string(),
  path: z.string().nullable(),
  groupId: z.string().nullable(),
  canJoin: z.boolean(),
  canEdit: z.boolean(),
  canPublish: z.boolean(),
  canManage: z.boolean(),
  notes: z.array(note),
  more: z.boolean(),
  files: artifactPage.shape.items,
  moreFiles: z.boolean(),
});
const read = route({
  ...common,
  pattern: [...common.pattern],
  tags: ["Sessions"],
  method: "get",
  summary: "Read authorized context for a session or assigned task",
  query: z.object({ offset: z.coerce.number().int().min(0).max(1000000).default(0) }),
  responses: { 200: { description: "Context page", schema: result }, ...errors },
});
const fields = { kind: note.shape.kind, text: z.string().trim().min(1).max(4000) };
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("join"), path: z.string().min(1) }).strict(),
  z.object({ action: z.literal("leave"), groupId: z.uuid() }).strict(),
  z.object({ action: z.literal("session"), ...fields }).strict(),
  z.object({ action: z.literal("group"), groupId: z.uuid(), ...fields }).strict(),
  z
    .object({ action: z.literal("global"), confirm: z.literal("PUBLISH TO COMPANY"), ...fields })
    .strict(),
]);
const write = route({
  ...common,
  pattern: [...common.pattern],
  tags: ["Sessions"],
  method: "post",
  rbac: { permission: "task.action.own" },
  summary: "Join, leave or publish a scoped note",
  body: action,
  responses: { 200: { description: "Saved", schema: z.object({ saved: z.boolean() }) }, ...errors },
});
const file = route({
  ...common,
  pattern: [...common.pattern, null],
  tags: ["Sessions"],
  path: `${common.path}/{attachmentId}`,
  params: params.extend({ attachmentId: z.uuid() }),
  method: "get",
  summary: "Download a permitted session context delivery",
  responses: {
    200: {
      description: "File attachment",
      unstructured: "Binary bytes from the authorized attachment provider",
    },
    ...errors,
  },
});

export async function resolveContext(auth: HttpRequestAuth | null, id: string) {
  if (!auth || auth.page || (auth.kind !== "agent" && auth.kind !== "user")) return;
  const agent = auth.kind === "agent";
  if (
    agent &&
    (auth.tokenKind !== "task" || auth.taskId !== id || auth.sourceScriptRunId || auth.sourceStepId)
  )
    return;
  const root = await getSessionRoot(id);
  if (!root?.requestedByUserId) return;
  const repo = getStorage().repos.sessions;
  await repo.lockDeletionTasks([...new Set([id, root.id])]);
  const task = await getTaskById(id),
    origin = await getTaskById(root.id);
  if (
    !task ||
    !origin ||
    origin.parentTaskId ||
    origin.status === "draft" ||
    origin.requestedByUserId !== root.requestedByUserId
  )
    return;
  if (
    agent &&
    (task.agentId !== auth.agentId ||
      !["pending", "in_progress"].includes(task.status) ||
      task.key !== origin.key)
  )
    return;
  const owner = root.requestedByUserId;
  const userId = agent ? owner : auth.userId;
  const user = await findUserById(userId);
  if (!user || user.status !== "active" || user.mergedIntoUserId) return;
  const grant = await getUserGrant(userId);
  if (!grant.grantsAll && !grant.verbs.has("task.read.own")) return;
  const access = await sessionAccessForRoot(userId, root);
  if (access === "none") return;
  const key = sessionGroupKey(origin.key);
  const path =
    showsScheduleRuns(key) && canWriteAssetKey(key, owner) && canWriteAssetKey(key, userId)
      ? key
      : null;
  const stored = await repo.contextMember(root.id);
  const member = path && stored?.owner_id === owner && stored.group_path === path ? stored : null;
  if (
    agent &&
    (task.requestedByUserId !== owner ||
      !(await repo.validContextToken(auth.tokenId, root.id, member?.member_id ?? null)))
  )
    return;
  const canEdit = (grant.grantsAll || grant.verbs.has("task.action.own")) && access !== "read";
  const canManage = !agent && canEdit && owner === userId;
  const canPublish =
    canManage &&
    grant.grantsAll &&
    (process.env.CONTEXT_PUBLISHERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes(userId);
  const roots = new Set([root.id]);
  const members: string[] = [];
  if (member) {
    for (const row of await repo.contextRoots(member)) {
      const source = await getTaskById(row.root_id);
      if (!source || sessionGroupKey(source.key) !== path) continue;
      if (
        userId !== owner &&
        (await sessionAccessForRoot(userId, { id: row.root_id, requestedByUserId: owner })) ===
          "none"
      )
        continue;
      members.push(row.member_id);
      roots.add(row.root_id);
    }
  }
  return {
    repo,
    member,
    owner,
    userId,
    agent,
    task,
    rootId: root.id,
    path,
    canEdit,
    canDelegate: canEdit && (grant.grantsAll || grant.verbs.has("task.create.own")),
    canManage,
    canPublish,
    canJoin: !!path && canManage && !stored,
    roots,
    members,
    global: grant.grantsAll || grant.verbs.has("memory.read.any"),
    author: agent ? `agent/${auth.agentId}` : `user/${userId}`,
  };
}
export type Context = NonNullable<Awaited<ReturnType<typeof resolveContext>>>;
export async function save(ctx: Context, input: z.infer<typeof action>) {
  const { repo, member, rootId } = ctx;
  if (!ctx.canEdit) return false;
  if (input.action === "join") {
    if (!ctx.canJoin || input.path !== ctx.path) return false;
    await repo.joinContext(rootId, ctx.owner, input.path);
    return true;
  }
  if (input.action === "leave") {
    if (!ctx.canManage || input.groupId !== member?.group_id) return false;
    await repo.leaveContext(rootId);
    return true;
  }
  if (input.action === "global" && !ctx.canPublish) return false;
  if (
    input.action === "group" &&
    (!member || member.group_id !== input.groupId || (!ctx.agent && !ctx.canManage))
  )
    return false;
  const payload = encryptSecret(
    JSON.stringify({ text: scrubSecrets(input.text), kind: input.kind }),
    getEncryptionKey(),
  );
  await repo.addContextNote({
    id: crypto.randomUUID(),
    root_id: input.action === "global" ? null : rootId,
    member_id: input.action === "group" ? member!.member_id : null,
    created: new Date().toISOString(),
    author: ctx.author,
    payload,
  });
  return true;
}
async function deliveries(ctx: Context, offset: number, attachment?: string) {
  if (!(await canBrowseFiles(ctx.userId))) return { items: [], total: 0 };
  const provider = await ensureFileStorageProvider();
  return listArtifacts(
    { limit: 30, offset },
    provider.id,
    { userId: ctx.userId },
    { roots: ctx.roots, attachment, taskPathsOnly: ctx.agent },
  );
}
// Only ancestor turns of the credential's own task, never siblings, raw logs,
// provider session ids or history from another member of the context group.
async function priorTurns(ctx: Context) {
  const turns: z.infer<typeof history> = [];
  let id = ctx.task.parentTaskId;
  while (id && turns.length < 4) {
    const t = await getTaskById(id);
    if (!t || t.key !== ctx.task.key || t.requestedByUserId !== ctx.owner || t.status === "draft")
      break;
    turns.push({
      id: t.id,
      task: scrubSecrets(t.task).slice(0, 600),
      output: t.output ? scrubSecrets(t.output).slice(0, 1000) : undefined,
    });
    id = t.parentTaskId;
  }
  return turns.reverse();
}
async function page(ctx: Context, offset: number) {
  const { repo, rootId, path, member, canJoin, canEdit, canManage, canPublish } = ctx;
  const rows = await repo.contextNotes(rootId, ctx.members, ctx.global, offset);
  const files = await deliveries(ctx, offset);
  return result.parse({
    history: ctx.agent && offset === 0 ? await priorTurns(ctx) : [],
    rootId,
    path,
    groupId: member?.group_id ?? null,
    canJoin,
    canEdit,
    canManage,
    canPublish,
    more: rows.length > 30,
    files: ctx.agent
      ? files.items.map((f) => ({ ...f, session: { id: f.session.id, title: null } }))
      : files.items,
    moreFiles: files.total > offset + 30,
    notes: decodeNotes(ctx, rows),
  });
}
export async function handleSessionContext(
  req: IncomingMessage,
  res: ServerResponse,
  path: string[],
  query: URLSearchParams,
) {
  if (path[0] !== "api" || path[1] !== "session-context") return false;
  res.setHeader("Cache-Control", "private, no-store");
  const deny = () => {
    jsonError(res, "Context access denied", 403);
    return true;
  };
  if (!isolatedContext()) {
    jsonError(res, "Session context disabled", 404);
    return true;
  }
  const auth = getRequestAuth(req);
  const run = <T>(id: string, callback: (ctx: Context) => Promise<T>) =>
    getStorage().transaction(async () => {
      const ctx = await resolveContext(auth, id);
      const epoch = req.headers["x-task-claim-epoch"];
      if (ctx?.agent && epoch !== undefined && epoch !== String(ctx.task.claimEpoch ?? 0))
        return null;
      return ctx ? callback(ctx) : null;
    });
  if (write.match(req.method, path)) {
    const p = await write.parse(req, res, path, query);
    if (!p) return true;
    if (!(await run(p.params.taskId, (ctx) => save(ctx, p.body)))) return deny();
    write.respond(res, 200, { saved: true });
    return true;
  }
  if (read.match(req.method, path)) {
    const p = await read.parse(req, res, path, query);
    if (!p) return true;
    const data = await run(p.params.taskId, (ctx) => page(ctx, p.query.offset));
    if (!data) return deny();
    read.respond(res, 200, data);
    return true;
  }
  if (file.match(req.method, path)) {
    const p = await file.parse(req, res, path, query);
    if (!p) return true;
    const attachment = await run(p.params.taskId, async (ctx) => {
      const item = (await deliveries(ctx, 0, p.params.attachmentId)).items[0];
      if (!item?.downloadable) return;
      return (await getTaskAttachments(item.taskId)).find(
        (a) => a.id === item.id && safeAttachmentAddress(a),
      );
    });
    if (!attachment) return deny();
    return sendDownload(res, attachment);
  }
  return deny();
}

export function decodeNotes(
  ctx: Context,
  rows: Awaited<ReturnType<Context["repo"]["contextNotes"]>>,
) {
  return rows.slice(0, 30).map((n) => ({
    ...JSON.parse(decryptSecret(n.payload, getEncryptionKey())),
    id: n.id,
    author: n.author,
    created: n.created,
    rootId: n.root_id,
    scope: !n.root_id
      ? "global"
      : n.member_id && ctx.members.includes(n.member_id)
        ? "group"
        : "session",
  }));
}
