// Run inside the pilot API container. Read-only, no raw task data or secrets printed.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";

const db = new Database(process.env.DATABASE_PATH, { readonly: true });
const rows = db
  .query(`SELECT t.id,t.task,t.agentId,t.parentTaskId,t.dispatchedByTaskId,
 t.requestedByUserId,t.key,t.status,t.output,t.provider,t.claimEpoch,t.finishedAt,
 a.name,a.harness_provider,a.isLead
 FROM agent_tasks t JOIN agents a ON a.id=t.agentId
 WHERE t.task IN ('A1','A2','AlphaChild','B1')`)
  .all();
if (rows.some((t) => ["failed", "cancelled", "skipped"].includes(t.status)))
  throw Error("Pilot task failed");
if (rows.length < 4 || rows.some((t) => t.status !== "completed")) process.exit(10);
assert.equal(rows.length, 4);
const tasks = Object.fromEntries(rows.map((t) => [t.task, t]));
const { A1, A2, AlphaChild, B1 } = tasks;
assert(A1 && A2 && AlphaChild && B1 && A1.requestedByUserId);
assert.equal(AlphaChild.parentTaskId, A2.id);
assert.equal(AlphaChild.dispatchedByTaskId, A2.id);
assert.equal(AlphaChild.agentId, B1.agentId);
assert.equal(A1.agentId, B1.agentId);
assert.notEqual(A2.agentId, B1.agentId);
for (const task of rows) {
  assert.equal(task.requestedByUserId, A1.requestedByUserId);
  assert.equal(task.key, task === B1 ? "shared/beta/" : "shared/alpha/");
  assert.equal(task.name, task === A2 ? "PilotLead" : "PilotWorker");
  assert.equal(Boolean(task.isLead), task === A2);
  assert.equal(task.output, `pilot-ok ${task.task}`);
  assert.equal(task.harness_provider, "codex");
  assert.equal(task.provider, "codex");
  const costs = db.query("SELECT * FROM session_costs WHERE taskId=?").all(task.id);
  if (!costs.length) process.exit(10); // Finish and cost submission run concurrently.
  assert.equal(costs.length, 1);
  const [cost] = costs;
  assert.equal(cost.agentId, task.agentId);
  assert.equal(cost.harness, "codex");
  assert.equal(cost.model, "gpt-5.5");
  assert.equal(cost.inputTokens, 1000);
  assert.equal(cost.outputTokens, 100);
  assert.equal(cost.costSource, "estimated");
  assert.equal(cost.harnessCostUsd, null);
  assert(cost.totalCostUsd > 0);
  const grants = db
    .query(`SELECT s.revokedAt,s.createdAt,c.root_id,c.member_id,c.claim_epoch,m.group_id
    FROM session_tokens s
    JOIN session_context_tokens c ON c.token_id=s.id
    JOIN session_context_members m ON m.root_id=c.root_id AND m.member_id=c.member_id
    JOIN session_tokens p ON p.id=s.parentTokenId AND p.agentId=s.agentId AND p.taskId IS NULL
    WHERE s.taskId=? AND s.agentId=?`)
    .all(task.id, task.agentId);
  assert.equal(grants.length, 1);
  assert.equal(
    db
      .query("SELECT COUNT(*) AS n FROM session_tokens WHERE taskId=? AND revokedAt IS NULL")
      .get(task.id).n,
    0,
  );
  const grant = grants[0];
  assert.equal(grant.claim_epoch, task.claimEpoch);
  assert.equal(grant.root_id, task === AlphaChild ? A2.id : task.id);
  assert(grant.member_id && grant.group_id);
  if (!grant.revokedAt) process.exit(10);
  if (task === B1) assert(grant.createdAt >= AlphaChild.finishedAt);
  console.log(task.task, task.agentId, "codex (fixture), revoked", grant.revokedAt);
}
