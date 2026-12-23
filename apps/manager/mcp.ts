import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Diagnostics, query } from "../../packages/core/diagnostics";
import { State } from "../../packages/core/state";
export async function mcp() {
  const state = new State();
  const server = new McpServer({ name: "media-diagnostics", version: "1.0.0" });
  server.registerTool(
    "report",
    {
      description: "Read bounded health, job, trace and compatibility data",
      inputSchema: query.shape,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input) => {
      try {
        return {
          content: [{ type: "text", text: JSON.stringify(await new Diagnostics(state).report(input)) }],
        };
      } catch {
        return { isError: true, content: [{ type: "text", text: "REPORT_UNAVAILABLE" }] };
      }
    },
  );
  server.server.onclose = () => {
    void state.close();
  };
  await server.connect(new StdioServerTransport());
}
