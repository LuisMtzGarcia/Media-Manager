import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serve } from "../apps/manager/api";
test("dashboard denies anonymous and invalid filters, limits rows", async () => {
  const original = process.env.OPERATOR_TOKEN;
  process.env.OPERATOR_TOKEN = crypto.randomUUID();
  const app = await serve(0);
  try {
    const base = (await app.getUrl()) + "/v1/diagnostics";
    const headers = { Authorization: "Bearer " + process.env.DASHBOARD_TOKEN };
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base + "?view=command", { headers })).status, 400);
    const result = await fetch(base + "?view=jobs&limit=1", { headers });
    assert.equal(result.status, 200);
    const rows = (await result.json()) as unknown[];
    assert.ok(rows.length <= 1);
    assert.doesNotMatch(JSON.stringify(rows), /actor|filename|password|secret/i);
    for (const view of ["searches", "providers", "transfers"]) {
      const response = await fetch(base + "?view=" + view + "&limit=1", { headers });
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /summary|secret|issuer|filename|detail|actor/i);
    }
    const send = (token: string, command: string) =>
      fetch(base.replace("diagnostics", "searches"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ id: crypto.randomUUID(), command }),
      });
    assert.equal((await send(String(process.env.DASHBOARD_TOKEN), "/providers")).status, 401);
    assert.equal((await send(process.env.OPERATOR_TOKEN, "yes")).status, 400);
    assert.equal((await send(process.env.OPERATOR_TOKEN, "/providers")).status, 201);
  } finally {
    if (original === undefined) delete process.env.OPERATOR_TOKEN;
    else process.env.OPERATOR_TOKEN = original;
    await app.close();
  }
});
test("MCP advertises only read-only report and returns a bounded result", async () => {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--env-file=.env", "dist/apps/manager/main.js", "mcp"],
  });
  try {
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["report"],
    );
    const result = await client.callTool({ name: "report", arguments: { view: "jobs", limit: 1 } });
    assert.ok(!result.isError);
    assert.ok(JSON.stringify(result).length < 2000);
  } finally {
    await client.close();
  }
});
