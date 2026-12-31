import "reflect-metadata";
import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { BadRequestException } from "@nestjs/common";
import { annualApiError, serve } from "../apps/manager/api";
import { configuredKomga } from "../packages/core/annuals";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(Error("NO_PORT"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

test("annual API maps domain validation errors to HTTP 400", () => {
  for (const code of [
    "ANNUAL_ANCHOR_REQUIRED",
    "ANNUAL_ANCHOR_CONFLICT",
    "ANNUAL_WRONG_YEAR",
    "ANNUAL_ANCHOR_INVALID",
    "ANNUAL_PLACEMENT_IMMUTABLE",
    "ANNUAL_DUPLICATE_FILE",
  ]) {
    assert.throws(
      () => annualApiError(Error(code)),
      (error: unknown) =>
        error instanceof BadRequestException && error.getStatus() === 400 && error.message === code,
    );
  }
  assert.throws(
    () => annualApiError(Error("unexpected database failure")),
    (error: unknown) => !(error instanceof BadRequestException),
  );
});

test("configuredKomga skips remote publish when Komga credentials or storage are unavailable", () => {
  const previous = process.env.KOMGA_PASSWORD;
  try {
    delete process.env.KOMGA_PASSWORD;
    const storage = {
      intake: async () => ({ path: "x.cbz", bytes: 1 }),
      publish: async () => "x.cbz",
    };
    assert.equal(configuredKomga(storage), undefined);
    process.env.KOMGA_PASSWORD = "test-komga-password";
    assert.equal(configuredKomga(storage), undefined, "storage without dir cannot scan");
    const komgaStorage = {
      ...storage,
      dir: async (parts: string[]) => parts.join("/"),
    };
    assert.ok(configuredKomga(komgaStorage));
  } finally {
    if (previous === undefined) delete process.env.KOMGA_PASSWORD;
    else process.env.KOMGA_PASSWORD = previous;
  }
});

test("POST /v1/annuals returns HTTP 400 for domain anchor validation errors", async () => {
  const operator = "o".repeat(32);
  const dashboard = "d".repeat(32);
  const previousOperator = process.env.OPERATOR_TOKEN;
  const previousDashboard = process.env.DASHBOARD_TOKEN;
  process.env.OPERATOR_TOKEN = operator;
  process.env.DASHBOARD_TOKEN = dashboard;
  const port = await freePort();
  const app = await serve(port);
  try {
    const invalidAnchor = await fetch(`http://127.0.0.1:${port}/v1/annuals`, {
      method: "POST",
      headers: { authorization: "Bearer " + operator, "content-type": "application/json" },
      body: JSON.stringify({
        action: "place",
        id: "api-a",
        afterIssue: null,
        beforeIssue: null,
      }),
    });
    assert.equal(invalidAnchor.status, 400);
    assert.match(String((await invalidAnchor.json()).message), /ANNUAL_ANCHOR_REQUIRED/);

    const conflict = await fetch(`http://127.0.0.1:${port}/v1/annuals`, {
      method: "POST",
      headers: { authorization: "Bearer " + operator, "content-type": "application/json" },
      body: JSON.stringify({
        action: "place",
        id: "api-a",
        afterIssue: 12,
        beforeIssue: 14,
      }),
    });
    assert.equal(conflict.status, 400);
    assert.match(String((await conflict.json()).message), /ANNUAL_ANCHOR_CONFLICT/);

    const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/annuals`, {
      method: "POST",
      headers: { authorization: "Bearer " + dashboard, "content-type": "application/json" },
      body: JSON.stringify({ action: "place", id: "api-a", afterIssue: 12 }),
    });
    assert.equal(unauthorized.status, 401);

    const nulParent = await fetch(`http://127.0.0.1:${port}/v1/annuals?parent=%00`, {
      headers: { authorization: "Bearer " + dashboard },
    });
    assert.equal(nulParent.status, 400);

    const nulSource = await fetch(`http://127.0.0.1:${port}/v1/annuals`, {
      method: "POST",
      headers: { authorization: "Bearer " + operator, "content-type": "application/json" },
      body: JSON.stringify({
        action: "create",
        id: "api-b",
        parent: "missing-parent",
        annualNumber: 2,
        year: 2020,
        afterIssue: 12,
        source: "\u0000",
      }),
    });
    assert.equal(nulSource.status, 400);

    const nulSelected = await fetch(
      `http://127.0.0.1:${port}/v1/annuals?parent=missing-parent&selected=%00`,
      { headers: { authorization: "Bearer " + dashboard } },
    );
    assert.equal(nulSelected.status, 400);

    for (const body of [
      { action: "place", id: "\u0000", afterIssue: 12 },
      { action: "required", id: "\u0000", required: true },
      { action: "state", id: "\u0000", state: "cancelled" },
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/annuals`, {
        method: "POST",
        headers: { authorization: "Bearer " + operator, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
    }
  } finally {
    await app.close();
    if (previousOperator === undefined) delete process.env.OPERATOR_TOKEN;
    else process.env.OPERATOR_TOKEN = previousOperator;
    if (previousDashboard === undefined) delete process.env.DASHBOARD_TOKEN;
    else process.env.DASHBOARD_TOKEN = previousDashboard;
  }
});
