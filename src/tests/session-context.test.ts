import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDb,
  initDb,
  insertTaskAttachment,
} from "../be/db";
import { moveSessionChains } from "../be/db/session-moves";
import { ensureRbacSeedsSynced, setUserRoles } from "../be/rbac-roles";
import { setSessionShares } from "../be/session-shares";
import { mintAgentToken, mintSessionToken, mintToken } from "../be/users";
import { scopedRecall } from "../commands/scoped-context";
import { handleCore } from "../http/core";
import { handleSessionContext } from "../http/session-context";
import { handleSessions } from "../http/sessions";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const dir = mkdtempSync(join(tmpdir(), "group-context-"));
const env = {
  SESSION_GROUP_CONTEXT: "true",
  CONTEXT_PUBLISHERS: "",
  AGENT_FS_LOCAL_DIR: dir,
  AGENT_FS_API_URL: "",
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
};
const old = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
let owner: string,
  other: string,
  admin: string,
  viewer: string,
  lead: string,
  worker: string,
  base: string;
const op = "operator-test-key";
const server = createServer(async (req, res) => {
  try {
    if (await handleCore(req, res, undefined, op)) return;
    const p = getPathSegments(req.url ?? ""),
      q = parseQueryParams(req.url ?? "");
    if (await handleSessionContext(req, res, p, q)) return;
    if (await handleSessions(req, res, p, q, undefined)) return;
    res.writeHead(404).end();
  } catch (e) {
    console.error(e);
    res.writeHead(500).end();
  }
});
beforeAll(async () => {
  Object.assign(process.env, env);
  initDb(":memory:");
  await ensureRbacSeedsSynced({ quiet: true });
  owner = (await createUser({ name: "owner" })).id;
  other = (await createUser({ name: "reader" })).id;
  await setUserRoles(owner, ["admin"], null);
  await setUserRoles(other, ["viewer"], null);
  const actor = { kind: "operator" as const, id: "test" };
  admin = (await mintToken(owner, "admin", actor)).plaintext;
  viewer = (await mintToken(other, "reader", actor)).plaintext;
  lead = (await createAgent({ name: "lead", isLead: true, status: "idle" })).id;
  worker = (await createAgent({ name: "agent", isLead: false, status: "idle" })).id;
  base = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  closeDb();
  for (const [k, v] of old)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});
const task = (key: string, parentTaskId?: string, agentId = worker, requestedByUserId = owner) =>
  createTaskExtended(`private transcript ${crypto.randomUUID()}`, {
    key,
    parentTaskId,
    requestedByUserId,
    agentId,
  });
const call = (id: string, token = admin, body?: unknown) =>
  fetch(`${base}/api/session-context/${id}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
  });
async function view(id: string, token = admin) {
  const res = await call(id, token);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}
async function enroll(id: string, path: string) {
  expect((await call(id, admin, { action: "join", path })).status).toBe(200);
  return (await view(id)).groupId;
}
const note = (action: string, text: string, groupId?: string) => ({
  action,
  kind: "decision",
  text,
  groupId,
});
test("private history, group opt-in, live child capability, global release and revocation", async () => {
  const a = await task("shared/a/"),
    sibling = await task("shared/a/"),
    b = await task("shared/b/", undefined, lead);
  const child = await task("shared/b/", sibling.id);
  expect(child.key).toBe(sibling.key);
  const group = await enroll(a.id, a.key);
  expect((await call(a.id, admin, note("session", "only A"))).status).toBe(200);
  expect((await call(a.id, admin, note("group", "decision A", group))).status).toBe(200);
  expect((await view(sibling.id)).notes).toHaveLength(0);
  expect(await enroll(sibling.id, sibling.key)).toBe(group);
  expect(await enroll(b.id, b.key)).not.toBe(group);
  const token = (await mintSessionToken(worker, child.id, 60000)).plaintext;
  const boss = (await mintSessionToken(lead, b.id, 60000)).plaintext;
  expect((await view(child.id, token)).notes.map((n: any) => n.text)).toEqual(["decision A"]);
  expect((await view(b.id, boss)).notes).toHaveLength(0);
  expect((await call(a.id, boss)).status).toBe(403);
  expect((await call(a.id, token)).status).toBe(403);
  expect((await call(child.id, token, note("group", "worker decision", group))).status).toBe(200);
  expect((await call(b.id, boss, note("group", "wrong", group))).status).toBe(403);
  const global = { ...note("global", "company policy"), confirm: "PUBLISH TO COMPANY" };
  expect((await call(a.id, admin, global)).status).toBe(403);
  process.env.CONTEXT_PUBLISHERS = owner;
  expect((await call(a.id, admin, note("global", "implicit"))).status).toBe(400);
  expect((await call(a.id, admin, global)).status).toBe(200);
  expect((await call(child.id, token, global)).status).toBe(403);
  expect((await view(b.id, boss)).notes.map((n: any) => n.text)).toEqual(["company policy"]);
  expect((await call(a.id, viewer)).status).toBe(403);
  const share = (id: string, on: boolean) =>
    setSessionShares(
      { id, requestedByUserId: owner },
      { everyone: "none", users: on ? [{ userId: other, access: "read" }] : [] },
      owner,
    );
  await share(sibling.id, true);
  expect((await view(sibling.id, viewer)).notes.map((n: any) => n.text)).toEqual([
    "worker decision",
  ]);
  await share(a.id, true);
  expect((await view(sibling.id, viewer)).notes).toHaveLength(2);
  await share(a.id, false);
  expect((await view(sibling.id, viewer)).notes).toHaveLength(1);
  const recall = await scopedRecall(base, op, worker, child.id);
  expect(recall).toContain("decision A");
  expect(recall).not.toContain("only A");
  expect(recall).not.toContain(a.task);
  expect(recall).toContain(sibling.task);
  expect(recall).not.toContain(b.task);
  for (const path of [
    "/api/tasks",
    `/api/tasks/${a.id}`,
    `/api/sessions/${a.id}`,
    "/api/db-query",
    "/api/memory/search",
    "/api/memory/edges",
    "/api/fs/artifacts",
    `/api/fs/tasks/${a.id}/files`,
    "/api/mcp-bridge",
    "/mcp",
    "/api/scripts",
    "/api/session-moves",
  ]) {
    expect(
      (
        await fetch(base + path, {
          headers: { Authorization: `Bearer ${token}`, "X-Source-Task-Id": b.id },
        })
      ).status,
    ).toBe(403);
  }
  expect((await call(child.id, op)).status).toBe(403);
  getDb().run("UPDATE agent_tasks SET status='completed' WHERE id=?", [child.id]);
  expect((await call(child.id, token)).status).toBe(403);
});
test("rename keeps the id, move detaches, rejoin does not resurrect, scoped files never become global", async () => {
  const path = "shared/files/",
    a = await task(path),
    b = await task(path),
    c = await task("shared/outside/");
  const id = await enroll(a.id, path);
  await enroll(b.id, path);
  const key = `tasks/${a.id}/test.html`;
  mkdirSync(join(dir, "tasks", a.id), { recursive: true });
  writeFileSync(join(dir, key), "<script>test()</script>");
  const item = await insertTaskAttachment({
    taskId: a.id,
    agentId: worker,
    name: "test.html",
    path: key,
    providerKey: key,
    providerId: "local-fs",
    kind: "shared-fs",
  });
  await insertTaskAttachment({
    taskId: a.id,
    agentId: null,
    name: "human.txt",
    path: `tasks/${a.id}/human.txt`,
    kind: "shared-fs",
  });
  const token = (await mintSessionToken(worker, b.id, 60000)).plaintext;
  expect((await view(b.id, token)).files.map((f: any) => f.id)).toEqual([item.id]);
  const file = (target: string, t = admin) => call(`${target}/${item.id}`, t);
  const download = await file(b.id, token);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-security-policy")).toContain("sandbox");
  expect(await download.text()).toContain("<script>");
  expect((await file(c.id)).status).toBe(403);
  expect((await file(c.id, token)).status).toBe(403);
  expect((await call(a.id, admin, note("group", "group-only", id))).status).toBe(200);
  const move = (ids: string[], key: string, rename = false) =>
    moveSessionChains({
      moves: ids.map((rootId) => ({ rootId, key, taskIds: [rootId] })),
      changedBy: owner,
      rename,
    });
  await move([a.id, b.id], "shared/new/", true);
  expect((await view(b.id)).groupId).toBe(id);
  expect(JSON.stringify(await view(b.id))).toContain("group-only");
  await move([a.id], c.key);
  expect((await view(a.id)).groupId).toBeNull();
  expect((await file(b.id, token)).status).toBe(403);
  expect(JSON.stringify(await view(b.id))).not.toContain("group-only");
  await move([a.id], "shared/new/");
  expect(await enroll(a.id, "shared/new/")).toBe(id);
  expect(JSON.stringify(await view(b.id))).not.toContain("group-only");
  expect((await call(a.id, admin, note("group", "second", id))).status).toBe(200);
  getDb().run("DELETE FROM agent_tasks WHERE id=?", [a.id]);
  expect(JSON.stringify(await view(b.id))).not.toContain("second");
  expect((await file(b.id)).status).toBe(403);
});
test("a path alone grants nothing, personal stays personal, agent-wide token denied", async () => {
  const path = `personal/${owner}/team/`,
    a = await task(path),
    b = await task(path);
  const g = await enroll(a.id, path);
  await enroll(b.id, path);
  await call(a.id, admin, note("group", "private-team", g));
  for (const root of [a, b])
    await setSessionShares(
      { id: root.id, requestedByUserId: owner },
      { everyone: "read", users: [] },
      owner,
    );
  expect(JSON.stringify(await view(b.id, viewer))).not.toContain("private-team");
  expect((await view(b.id, viewer)).groupId).toBeNull();
  const inbox = await task("shared/");
  expect((await view(inbox.id)).canJoin).toBe(false);
  expect((await call(inbox.id, admin, { action: "join", path })).status).toBe(403);
  const agent = (await mintAgentToken(worker)).plaintext;
  expect((await call(b.id, agent)).status).toBe(403);
  expect((await call(b.id, admin, { action: "leave", groupId: g })).status).toBe(200);
  expect((await view(b.id)).groupId).toBeNull();
  expect(JSON.stringify(getDb().query("SELECT * FROM session_context_notes").all())).not.toContain(
    "private-team",
  );
});
test("tokens minted before joining, leaving and rejoining cannot follow new grants", async () => {
  const a = await task("shared/epochs/");
  const mint = async () => (await mintSessionToken(worker, a.id, 60000)).plaintext;
  const before = await mint();
  const id = await enroll(a.id, a.key);
  expect((await call(a.id, before)).status).toBe(403);
  const after = await mint();
  expect((await call(a.id, after)).status).toBe(200);
  expect((await call(a.id, admin, { action: "leave", groupId: id })).status).toBe(200);
  expect((await call(a.id, after)).status).toBe(403);
  expect(await enroll(a.id, a.key)).not.toBe(id);
  expect((await call(a.id, after)).status).toBe(403);
  const otherRoot = await task(a.key, undefined, worker, other);
  const alt = (await mintSessionToken(worker, otherRoot.id, 60000)).plaintext;
  expect((await view(otherRoot.id, alt)).groupId).toBeNull();
  expect((await call(otherRoot.id, alt, { action: "join", path: a.key })).status).toBe(403);
});
test("strict mode closes unscoped retrieval, raw file access and automatic publishing paths", async () => {
  const { runServerRaters } = await import("../be/memory/raters/run-server-raters");
  const { isSessionSummarySkipped } = await import("../utils/env-flag");
  const { applySiblingAwareness } = await import("../tasks/sibling-awareness");
  const { runScriptWithRunCredential } = await import("../be/scripts/run-credential");
  const { indexMemoryContent } = await import("../be/memory/index-content");
  expect(isSessionSummarySkipped()).toBe(true);
  expect(
    await applySiblingAwareness({
      description: "private",
      contextKey: "matching-thread",
      currentAgentId: lead,
    }),
  ).toEqual({ description: "private", siblings: [] });
  expect(
    (
      await runServerRaters({
        taskId: crypto.randomUUID(),
        agentId: lead,
        retrievedMemoryIds: ["test"],
        evidence: "confidential",
      })
    ).ratersFired,
  ).toBe(0);
  await expect(runScriptWithRunCredential({ agentId: lead } as never)).rejects.toThrow("disabled");
  await expect(indexMemoryContent({ agentId: lead, content: "private" } as never)).rejects.toThrow(
    "explicit publication",
  );
  for (const path of [
    "/api/memory/edges",
    "/api/memory/list",
    "/api/memory/index",
    "/api/concurrent-context",
    "/api/db-query",
    "/api/fs/keys",
    "/agentfs/private",
    "/mcp-user",
  ]) {
    expect(
      (await fetch(base + path, { headers: { Authorization: `Bearer ${admin}` } })).status,
    ).toBe(403);
  }
});
