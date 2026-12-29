// A Codex subprocess double, using the actual adapter's MCP headers and the
// SDK against the test server. Never print credentials or configuration.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildCodexConfig } from "../../providers/codex-adapter";
import { getApiKey } from "../../utils/api-key";

let input = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  input += decoder.decode(chunk, { stream: true });
  if (input.includes("\n")) break;
}
const { config } = JSON.parse(input.split("\n")[0]!);
if (
  !getApiKey().startsWith("aseph_") ||
  getApiKey() !== config.apiKey ||
  getApiKey(config.env) !== config.apiKey ||
  !config.prompt.includes("accepted-knowledge") ||
  config.prompt.includes("other-project-data")
)
  process.exit(3);
const settings = (await buildCodexConfig(config, "gpt-5", () => {})) as any;
const mcp = settings.mcp_servers["agent-swarm"];
const client = new Client({ name: "fixture", version: "1" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: mcp.http_headers },
  }),
);
const result = await client.callTool({
  name: "store-progress",
  arguments: { status: "completed", output: "subprocess-done" },
});
if (result.isError) process.exit(4);
await client.close();
console.log(
  JSON.stringify({
    kind: "result",
    result: { exitCode: 0, isError: false, output: "subprocess-done" },
  }),
);
