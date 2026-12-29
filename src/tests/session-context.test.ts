import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  deleteActiveSession,
  deleteBudget,
  getDailySpendForAgent,
  getDailySpendForUser,
  getDb,
  initDb,
  insertActiveSession,
  insertTaskAttachment,
  upsertBudget,
} from "../be/db";
import { moveSessionChains } from "../be/db/session-moves";
import { ensureRbacSeedsSynced, setUserRoles } from "../be/rbac-roles";
import { setSessionShares } from "../be/session-shares";
import {
  mintAgentToken,
  mintRuntimeToken,
  mintScriptRunToken,
  mintSessionToken,
  mintToken,
} from "../be/users";
import { ensureTaskFinished, pollForTrigger, spawnProviderProcess } from "../commands/runner";
import { bindHarnessContext, scopedRecall } from "../commands/scoped-context";
import { handleCore } from "../http/core";
import { handleMcp } from "../http/mcp";
import { handlePoll } from "../http/poll";
import { handleSessionContext } from "../http/session-context";
import { handleSessionData } from "../http/session-data";
import { handleSessions } from "../http/sessions";
import { handleTasks } from "../http/tasks";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { buildCodexConfig, CodexAdapter } from "../providers/codex-adapter";
import type { ProviderSessionConfig } from "../providers/types";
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
    if (await handlePoll(req, res, p, q, req.headers["x-agent-id"] as string)) return;
    if (await handleMcp(req, res, {})) return;
    if (await handleTasks(req, res, p, q, req.headers["x-agent-id"] as string)) return;
    if (await handleSessionData(req, res, p, q, req.headers["x-agent-id"] as string)) return;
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
  const recall = await scopedRecall(base, child.id, token);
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

async function claim(agentId: string, taskId: string, existing?: string) {
  const key = existing ?? (await mintAgentToken(agentId)).plaintext;
  const trigger = (await pollForTrigger({
    agentId,
    apiKey: key,
    apiUrl: base,
    harnessProvider: "codex",
    pollTimeout: 3000,
    pollInterval: 10,
    singlePoll: true,
  })) as any;
  expect(trigger?.taskId).toBe(taskId);
  expect(trigger.task.status).toBe("in_progress");
  const config = {
    apiUrl: base,
    apiKey: key,
    agentId,
    taskId,
    claimEpoch: trigger.task.claimEpoch,
    prompt: trigger.task.task,
    systemPrompt: "",
    env: { API_KEY: key, AGENT_SWARM_API_KEY: key },
  } as ProviderSessionConfig;
  const release = await bindHarnessContext(config);
  expect(JSON.stringify(config)).not.toContain(key);
  expect(config.env?.API_KEY).toBe(config.apiKey);
  const settings = (await buildCodexConfig(config, "gpt-5", () => {})) as any;
  const mcp = settings.mcp_servers["agent-swarm"];
  expect(Object.keys(settings.mcp_servers)).toEqual(["agent-swarm"]);
  const client = new Client({ name: "codex-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcp.url), {
      requestInit: { headers: mcp.http_headers },
    }),
  );
  const invoke = async (name: string, args: Record<string, unknown> = {}, denied = false) => {
    const result = await client.callTool({ name, arguments: args });
    expect(!!result.isError).toBe(denied);
    if (!denied) return JSON.parse((result.content as any)[0].text);
  };
  return {
    client,
    key,
    config,
    invoke,
    close: async () => {
      await client.close();
      await release();
    },
  };
}

test("Codex poll, task credential, scoped MCP scripts, delegation, completion and revocation", async () => {
  const boss = (await createAgent({ name: "isolated-lead", isLead: true, status: "idle" })).id;
  const helper = (await createAgent({ name: "isolated-helper", isLead: false, status: "idle" })).id;
  const a = await task("shared/alpha/", undefined, boss);
  const sibling = await task(a.key);
  const b = await task("shared/beta/");
  await enroll(a.id, a.key);
  await enroll(sibling.id, sibling.key);
  const bg = await enroll(b.id, b.key);
  await call(b.id, admin, note("group", "beta-hidden", bg));
  const parent = await claim(boss, a.id);
  expect(parent.config.prompt).not.toContain("beta-hidden");
  expect((await parent.client.listTools()).tools.map((t) => t.name)).toContain("store-progress");
  await parent.invoke("get-task-details", { taskId: b.id }, true);
  await parent.invoke("send-task", { task: "bad", agentId: helper, parentTaskId: b.id }, true);
  await parent.invoke(
    "script-run",
    { name: "context-record", args: { content: "bad", scope: "global" } },
    true,
  );
  await parent.invoke(
    "script-run",
    { source: "arbitrary", name: "context-record", args: { content: "bad" } },
    true,
  );
  await parent.invoke("script-run", {
    name: "context-record",
    args: { content: "alpha-shared", scope: "group" },
  });
  await parent.invoke("memory-store", { content: "private-root" });
  const child = await parent.invoke("send-task", { task: "child work", agentId: helper });
  const sub = await claim(helper, child.taskId);
  expect(sub.config.prompt).toContain("alpha-shared");
  expect(sub.config.prompt).toContain("private-root");
  expect(sub.config.prompt).not.toContain("beta-hidden");
  expect((await sub.invoke("memory-search", { query: "BETA-HIDDEN" })).notes).toHaveLength(0);
  expect(
    (await sub.invoke("script-run", { name: "context-recall", args: { query: "ALPHA-shared" } }))
      .notes,
  ).toHaveLength(1);
  await sub.invoke("store-progress", { taskId: a.id, status: "completed" }, true);
  await sub.invoke("store-progress", { progress: "doing" });
  expect((await parent.invoke("get-tasks"))[0].progress).toBe("doing");
  await sub.invoke("store-progress", {
    status: "completed",
    output: "private-child-result",
    learning: { text: "shared-rule", scope: "group" },
  });
  expect((await call(child.taskId, sub.config.apiKey)).status).toBe(403);
  expect(
    (await parent.invoke("memory-search", { query: "private-child-result" })).notes,
  ).toHaveLength(1);
  expect(
    (await parent.invoke("get-tasks")).some((t: any) => t.output === "private-child-result"),
  ).toBe(true);
  await sub.close();
  await parent.invoke("store-progress", { status: "completed", output: "private-final" });
  await parent.close();
  const visible = JSON.stringify(await view(sibling.id));
  expect(visible).toContain("shared-rule");
  expect(visible).not.toContain("private-child-result");
  expect(visible).not.toContain("private-root");
  expect(visible).not.toContain("private-final");
  expect(JSON.stringify(await view(b.id))).not.toContain("shared-rule");
  // Same agent and parent credential, different project on the very next poll.
  const next = await task(b.key, undefined, helper);
  await enroll(next.id, b.key);
  const reused = await claim(helper, next.id, sub.key);
  expect(reused.config.prompt).toContain("beta-hidden");
  expect(reused.config.prompt).not.toContain("alpha-shared");
  expect(reused.config.prompt).not.toContain("private-child-result");
  expect((await reused.invoke("memory-search", { query: "shared-rule" })).notes).toHaveLength(0);
  expect((await call(next.id, sub.config.apiKey)).status).toBe(401);
  await reused.invoke("store-progress", { status: "completed", output: "beta result" });
  await reused.close();
});

test("official runner exchanges its key before spawning Codex and revokes it on exit", async () => {
  const agentId = (await createAgent({ name: "runner-test", isLead: false, status: "idle" })).id;
  const a = await task("shared/project-a/", undefined, agentId);
  const peer = await task(a.key);
  const b = await task("shared/project-b/");
  await enroll(a.id, a.key);
  await call(peer.id, admin, note("group", "accepted-knowledge", await enroll(peer.id, peer.key)));
  await call(b.id, admin, note("group", "other-project-data", await enroll(b.id, b.key)));
  const apiKey = (await mintAgentToken(agentId)).plaintext;
  const trigger = (await pollForTrigger({
    agentId,
    apiKey,
    apiUrl: base,
    harnessProvider: "codex",
    pollTimeout: 3000,
    pollInterval: 10,
    singlePoll: true,
  })) as any;
  expect(trigger?.taskId).toBe(a.id);
  const vars = {
    AGENT_SWARM_CODEX_RUNNER_ARGV: JSON.stringify([
      process.execPath,
      join(import.meta.dir, "fixtures/context-codex.ts"),
    ]),
    CODEX_PATH_OVERRIDE: process.execPath,
    OPENAI_API_KEY: "synthetic",
    HOME: dir,
  };
  const original = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  try {
    Object.assign(process.env, vars);
    const running = await spawnProviderProcess(
      new CodexAdapter(),
      {
        agentId,
        apiKey,
        apiUrl: base,
        role: "worker",
        harnessProvider: "codex",
        taskId: a.id,
        claimEpoch: trigger.task.claimEpoch,
        prompt: a.task,
        logFile: join(dir, "codex.log"),
        cwd: dir,
        runnerSessionId: crypto.randomUUID(),
        iteration: 1,
      },
      dir,
    );
    const result = await running.promise;
    expect(result.exitCode).toBe(0);
    expect((await view(a.id)).notes.some((n: any) => n.text.includes("subprocess-done"))).toBe(
      true,
    );
    expect(
      getDb()
        .query('SELECT id FROM session_tokens WHERE "taskId"=? AND "revokedAt" IS NULL')
        .all(a.id),
    ).toHaveLength(0);
  } finally {
    for (const [k, v] of original)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}, 20000);

test("runtime binding, stale claim, script credentials and ungrouped runner auto-finish", async () => {
  const agentId = (await createAgent({ name: "runtime-test", isLead: false, status: "idle" })).id;
  const a = await task("shared/", undefined, agentId, other);
  const apiKey = (await mintAgentToken(agentId)).plaintext;
  const trigger = (await pollForTrigger({
    agentId,
    apiKey,
    apiUrl: base,
    pollTimeout: 3000,
    pollInterval: 10,
    singlePoll: true,
  })) as any;
  expect(trigger?.taskId).toBe(a.id);
  const runtimeId = crypto.randomUUID();
  const runtime = (await mintRuntimeToken(agentId, runtimeId)).plaintext;
  const script = (await mintScriptRunToken(agentId, 60000)).plaintext;
  const exchange = (key: string) =>
    fetch(`${base}/api/sessions/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentId, taskId: a.id, ttlMs: 30000 }),
    });
  expect((await exchange(script)).status).toBe(403);
  expect((await exchange(runtime)).status).toBe(403);
  expect(
    (
      await fetch(`${base}/api/poll`, {
        headers: { Authorization: `Bearer ${script}`, "X-Agent-ID": agentId },
      })
    ).status,
  ).toBe(403);
  getDb().run("UPDATE agent_tasks SET runtime_instance_id=? WHERE id=?", [runtimeId, a.id]);
  const issued = await exchange(runtime);
  expect(issued.status).toBe(200);
  const { plaintext } = (await issued.json()) as any;
  expect((await call(a.id, plaintext)).status).toBe(200);
  expect((await exchange(plaintext)).status).toBe(403);
  const sessionId = crypto.randomUUID();
  await insertActiveSession({
    agentId,
    taskId: a.id,
    triggerType: "task_assigned",
    runnerSessionId: sessionId,
    runtimeInstanceId: runtimeId,
  });
  const report = (key: string, epoch: number) =>
    fetch(`${base}/api/session-costs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "X-Agent-ID": agentId,
        "Content-Type": "application/json",
        "X-Source-Task-Id": a.id,
        "X-Task-Claim-Epoch": String(epoch),
      },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        taskId: a.id,
        agentId,
        sessionId,
        harness: "codex",
        provider: "codex",
        model: "gpt-5.5",
        inputTokens: 1000,
        outputTokens: 100,
        totalCostUsd: 0.008,
      }),
    });
  const epoch = trigger.task.claimEpoch;
  expect((await report(apiKey, epoch)).status).toBe(403);
  expect(
    (await report((await mintRuntimeToken(agentId, crypto.randomUUID())).plaintext, epoch)).status,
  ).toBe(403);
  const accepted = await report(runtime, epoch);
  expect(accepted.status).toBe(201);
  expect(((await accepted.json()) as any).cost.costSource).toBe("pricing-table");
  getDb().run('UPDATE agent_tasks SET "claimEpoch"="claimEpoch"+1 WHERE id=?', [a.id]);
  expect((await call(a.id, plaintext)).status).toBe(403);
  expect((await report(runtime, epoch + 1)).status).toBe(403);
  await deleteActiveSession(a.id, agentId, sessionId);
  await ensureTaskFinished(
    { apiUrl: base, apiKey, agentId },
    "worker",
    a.id,
    0,
    undefined,
    "runner output",
    "codex",
    undefined,
    "finishing",
    Date.now() + 2000,
    trigger.task.claimEpoch + 1,
  );
  const page = await view(a.id, viewer);
  expect(
    page.notes.some((n: any) => n.scope === "session" && n.text.includes("runner output")),
  ).toBe(true);
});

test("scripts-only Codex surface and dynamic tool restrictions cannot be bypassed through script-run", async () => {
  const agentId = (await createAgent({ name: "script-test", isLead: false, status: "idle" })).id;
  const a = await task("shared/scripts/", undefined, agentId);
  const old = process.env.SCRIPTS_ONLY_MCP,
    allow = process.env.SWARM_ENABLED_TOOLS;
  const running = await claim(agentId, a.id);
  try {
    process.env.SCRIPTS_ONLY_MCP = "true";
    expect((await running.client.listTools()).tools.map((t) => t.name)).toEqual(["script-run"]);
    await running.invoke("memory-store", { content: "forbidden" }, true);
    await running.invoke("script-run", { name: "context-record", args: { content: "allowed" } });
    await running.invoke(
      "script-run",
      { name: "context-record", args: { content: "no membership", scope: "group" } },
      true,
    );
    process.env.SWARM_ENABLED_TOOLS = "script-run,memory-search";
    await running.invoke(
      "script-run",
      { name: "context-record", args: { content: "blocked" } },
      true,
    );
    expect(
      (await running.invoke("script-run", { name: "context-recall", args: { query: "allowed" } }))
        .notes,
    ).toHaveLength(1);
  } finally {
    await running.close();
    if (old === undefined) delete process.env.SCRIPTS_ONLY_MCP;
    else process.env.SCRIPTS_ONLY_MCP = old;
    if (allow === undefined) delete process.env.SWARM_ENABLED_TOOLS;
    else process.env.SWARM_ENABLED_TOOLS = allow;
  }
});

test("scoped Codex accounting is claim-bound, idempotent and feeds the requester gate", async () => {
  const agentId = (await createAgent({ name: "cost-runner", isLead: false, status: "idle" })).id;
  const a = await task("shared/costs/", undefined, agentId);
  await enroll(a.id, a.key);
  const running = await claim(agentId, a.id);
  const sessionId = crypto.randomUUID();
  await insertActiveSession({
    agentId,
    taskId: a.id,
    triggerType: "task_assigned",
    runnerSessionId: sessionId,
  });
  const body = {
    id: crypto.randomUUID(),
    taskId: a.id,
    agentId,
    sessionId,
    provider: "codex",
    harness: "codex",
    model: "gpt-5.5",
    estimated: true,
    totalCostUsd: 0,
    inputTokens: 1000,
    outputTokens: 100,
  };
  const epoch = String(running.config.claimEpoch);
  const post = async (
    key = running.key,
    report = body,
    attempt = epoch,
    source = report.taskId,
    caller = agentId,
  ) =>
    (
      await fetch(`${base}/api/session-costs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "X-Agent-ID": caller,
          "Content-Type": "application/json",
          "X-Source-Task-Id": source,
          "X-Task-Claim-Epoch": attempt,
        },
        body: JSON.stringify(report),
      })
    ).status;
  const stranger = (await createAgent({ name: "other-runner", isLead: false, status: "idle" })).id;
  const otherKey = (await mintAgentToken(stranger)).plaintext;
  expect(await post(otherKey, body, epoch, a.id, stranger)).toBe(403);
  expect(await post(otherKey, { ...body, agentId: stranger }, epoch, a.id, stranger)).toBe(403);
  expect(await post(running.config.apiKey)).toBe(403);
  expect(await post((await mintScriptRunToken(agentId, 60000)).plaintext)).toBe(403);
  expect(await post(admin)).toBe(403);
  expect(await post(running.key, body, "")).toBe(403);
  expect(await post(running.key, body, "999")).toBe(403);
  expect(await post(running.key, body, epoch, crypto.randomUUID())).toBe(403);
  expect(await post(running.key, { ...body, sessionId: crypto.randomUUID() })).toBe(403);
  const billed = { ...body, harnessCostBilled: true };
  expect(await post(running.key, billed)).toBe(403);
  for (const path of ["session-costs", "session-costs/summary", "budgets"]) {
    expect(
      (
        await fetch(`${base}/api/${path}`, {
          headers: { Authorization: `Bearer ${running.key}`, "X-Agent-ID": agentId },
        })
      ).status,
    ).toBe(403);
  }
  await running.invoke("store-progress", { status: "completed", output: "done" });
  await running.close();
  expect(await post()).toBe(201);
  expect(await post()).toBe(201);
  await deleteActiveSession(a.id, agentId, sessionId);
  expect(await post()).toBe(201);
  expect(await post(running.key, { ...body, id: crypto.randomUUID() })).toBe(403);
  const rows = getDb()
    .query(
      "SELECT c.id,c.agentId,c.costSource,c.harnessCostUsd,c.totalCostUsd,t.requestedByUserId FROM session_costs c JOIN agent_tasks t ON c.taskId=t.id WHERE t.id=?",
    )
    .all(a.id);
  expect(rows).toEqual([
    {
      id: body.id,
      agentId,
      costSource: "estimated",
      harnessCostUsd: null,
      totalCostUsd: 0.008,
      requestedByUserId: owner,
    },
  ]);
  const day = new Date().toISOString().slice(0, 10);
  expect(await getDailySpendForAgent(agentId, day)).toBe(0.008);
  expect(await getDailySpendForUser(owner, day)).toBe(0.008);
  const next = await task("shared/next/", undefined, agentId);
  expect(await post(running.key, { ...body, taskId: next.id }, String(next.claimEpoch))).toBe(403);
  await upsertBudget("user", owner, 0.001);
  try {
    const trigger = await pollForTrigger({
      agentId,
      apiKey: running.key,
      apiUrl: base,
      pollTimeout: 3000,
      pollInterval: 10,
      singlePoll: true,
    });
    expect(trigger).toMatchObject({ type: "budget_refused", cause: "user", userSpend: 0.008 });
    expect(
      getDb().query("SELECT status,claimEpoch FROM agent_tasks WHERE id=?").get(next.id),
    ).toEqual({ status: "pending", claimEpoch: 0 });
  } finally {
    await deleteBudget("user", owner);
  }
});
