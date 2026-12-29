// Deterministic replacement for inference only. No user code, CLI, provider or external URLs.
import { strict as assert } from "node:assert";
import { createInterface } from "node:readline";

async function run(config) {
  const { apiUrl, apiKey, taskId, agentId, claimEpoch, prompt } = config;
  assert(["http://api:3013", "http://127.0.0.1:18474"].includes(apiUrl));
  assert(apiKey.startsWith("aseph_") && apiKey === process.env.AGENT_SWARM_API_KEY);
  assert(config.env.SESSION_GROUP_CONTEXT === "true");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "X-Agent-ID": agentId,
    "X-Source-Task-Id": taskId,
    "X-Task-Claim-Epoch": String(claimEpoch),
  };
  let id = 0;
  async function tool(name, args = {}) {
    const response = await fetch(`${apiUrl}/mcp`, {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert(response.ok);
    const { result } = await response.json();
    assert(result && !result.isError);
    return JSON.parse(result.content[0].text);
  }
  const current = await tool("get-task-details");
  assert(current.id === taskId && current.groupId);
  const name = current.task;
  assert(["A1", "A2", "AlphaChild", "B1"].includes(name));
  const alpha = name !== "B1";
  const url = `${apiUrl}/api/session-context/${taskId}`;
  const context = await (await fetch(url, { headers, redirect: "error" })).json();
  const file = context.files.find((f) => f.name === "alpha.txt");
  assert.equal(Boolean(file), alpha);
  assert.equal(prompt.includes("alpha.txt"), alpha);
  if (alpha) {
    const download = await fetch(`${url}/${file.id}`, { headers, redirect: "error" });
    assert(download.ok && (await download.text()) === "pilot-local-delivery");
  }
  const marker = "pilot-alpha-";
  const found = await tool("memory-search", { query: marker });
  assert.equal(found.notes.length, alpha ? 1 : 0);
  assert.equal(prompt.includes(marker), alpha);
  if (alpha) assert(found.notes[0].scope === "group" && prompt.includes(found.notes[0].text));
  assert.equal(prompt.includes("pilot-private-"), name === "A1");
  assert.equal(
    (await tool("memory-search", { query: "pilot-private-" })).notes.length,
    name === "A1" ? 1 : 0,
  );
  if (!alpha) {
    assert(!prompt.includes("AlphaChild"));
    assert.equal((await tool("memory-search", { query: "AlphaChild" })).notes.length, 0);
  }
  await tool("store-progress", { progress: `pilot checking ${name}` });
  if (name === "A2") {
    const worker = (await tool("get-swarm")).find((a) => a.name === "PilotWorker" && !a.isLead);
    assert(worker);
    const child = await tool("send-task", { agentId: worker.id, task: "AlphaChild" });
    const until = Date.now() + 120000;
    for (;;) {
      const row = (await tool("get-tasks")).find((t) => t.id === child.taskId);
      if (row?.status === "completed") {
        assert.equal(row.output, "pilot-ok AlphaChild");
        break;
      }
      assert(row?.status !== "failed" && Date.now() < until);
      await Bun.sleep(1000);
    }
  }
  const output = `pilot-ok ${name}`;
  // Let the official runner persist the provider and finish via /finish.
  // Synthetic usage only. Let the API price it, never claim a provider bill.
  const cost = {
    model: "gpt-5.5",
    provider: "codex",
    totalCostUsd: 0,
    estimated: true,
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    durationMs: 100,
    numTurns: 1,
    isError: false,
  };
  return { exitCode: 0, isError: false, output, cost };
}

const lines = createInterface({ input: process.stdin });
lines.once("line", async (line) => {
  try {
    const result = await run(JSON.parse(line).config);
    console.log(JSON.stringify({ kind: "result", result }));
  } catch {
    console.log(
      JSON.stringify({
        kind: "result",
        result: { exitCode: 1, isError: true, failureReason: "Pilot assertion failed" },
      }),
    );
  }
  process.exit(0);
});
