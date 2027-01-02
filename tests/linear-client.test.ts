import assert from "node:assert/strict";
import test from "node:test";
import {
  LINEAR_STATE_NAMES,
  LinearClient,
  LinearError,
  type LinearStateName,
} from "../packages/core/linear-client";

const CLIENT_ID = "client-id-public-123";
const CLIENT_SECRET = "client-secret-DO-NOT-LEAK";
const PROJECT_ID = "project-media-manager";
const ACTOR_ID = "app-actor-media-manager";
const ENV = {
  LINEAR_CLIENT_ID: CLIENT_ID,
  LINEAR_CLIENT_SECRET: CLIENT_SECRET,
  LINEAR_PROJECT_ID: PROJECT_ID,
};
const STATES: Record<LinearStateName, string> = {
  Todo: "state-todo",
  "In Progress": "state-in-progress",
  Blocked: "state-blocked",
  Done: "state-done",
  Canceled: "state-canceled",
};

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  tokenBody?: URLSearchParams;
  operation?: string;
  query?: string;
  variables?: Record<string, unknown>;
  authorization?: string;
}

interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
}

interface HarnessOptions {
  tokens?: string[];
  tokenStatus?: number;
  now?: () => number;
}

function reply(r: Reply): Response {
  return new Response(r.raw ?? JSON.stringify(r.body ?? {}), {
    status: r.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

function harness(
  handler: (request: RecordedRequest, gqlIndex: number) => Reply | Promise<Reply>,
  options: HarnessOptions = {},
) {
  const requests: RecordedRequest[] = [];
  let tokenCalls = 0;
  let gqlCalls = 0;
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    if (url === "https://api.linear.app/oauth/token") {
      tokenCalls++;
      requests.push({
        url,
        method: init?.method ?? "GET",
        headers,
        body,
        tokenBody: new URLSearchParams(body),
      });
      if (options.tokenStatus) {
        return reply({
          status: options.tokenStatus,
          body: {
            error: "invalid_client",
            error_description: `leak ${CLIENT_SECRET} ${CLIENT_ID}`,
          },
        });
      }
      const token =
        options.tokens?.[Math.min(tokenCalls - 1, options.tokens.length - 1)] ??
        `ACCESS_TOKEN_${tokenCalls}`;
      return reply({
        body: {
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "read issues:create comments:create",
        },
      });
    }
    if (url === "https://api.linear.app/graphql") {
      const parsed = JSON.parse(body) as { query: string; variables?: Record<string, unknown> };
      const request: RecordedRequest = {
        url,
        method: init?.method ?? "GET",
        headers,
        body,
        query: parsed.query,
        variables: parsed.variables,
        operation: parsed.query.match(/(?:query|mutation)\s+(\w+)/)?.[1],
        authorization: headers.get("authorization") ?? undefined,
      };
      requests.push(request);
      return reply(await handler(request, gqlCalls++));
    }
    throw new Error("unexpected URL " + url);
  };
  const client = new LinearClient({
    env: ENV,
    http,
    now: options.now ?? (() => 1_700_000_000_000),
  });
  return {
    client,
    requests,
    get tokenCalls() {
      return tokenCalls;
    },
    get gqlCalls() {
      return gqlCalls;
    },
  };
}

function stateNodes(omit?: string, archived?: string) {
  return Object.entries(STATES)
    .filter(([name]) => name !== omit)
    .map(([name, id]) => ({
      id,
      name,
      archivedAt: name === archived ? "2027-01-01T00:00:00.000Z" : null,
    }));
}

function viewerReply(): Reply {
  return { body: { data: { viewer: { id: ACTOR_ID, name: "Media Manager" } } } };
}

function projectReply(omit?: string, archived?: string): Reply {
  return {
    body: {
      data: {
        projects: {
          nodes: [
            {
              id: PROJECT_ID,
              teams: {
                nodes: [
                  {
                    id: "team-1",
                    states: { nodes: stateNodes(omit, archived) },
                  },
                ],
              },
            },
          ],
        },
      },
    },
  };
}

function baseHandler(extra: (request: RecordedRequest, gqlIndex: number) => Reply) {
  return (request: RecordedRequest, gqlIndex: number): Reply => {
    if (request.operation === "LinearViewer") return viewerReply();
    if (request.operation === "LinearProject") return projectReply();
    return extra(request, gqlIndex);
  };
}

function rawIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "issue-1",
    identifier: "MM-1",
    title: "Request title",
    description: "Request description",
    url: "https://linear.app/team/issue/MM-1",
    archivedAt: null,
    state: { id: STATES.Todo, name: "Todo" },
    project: { id: PROJECT_ID },
    team: { id: "team-1" },
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:05:00.000Z",
    ...overrides,
  };
}

function rawComment(overrides: Record<string, unknown> = {}) {
  return {
    id: "comment-1",
    body: "hello",
    createdAt: "2027-01-01T00:10:00.000Z",
    updatedAt: "2027-01-01T00:11:00.000Z",
    url: "https://linear.app/team/issue/MM-1#comment-1",
    issueId: "issue-1",
    parentId: null,
    user: { id: "user-1", name: "Human" },
    botActor: null,
    ...overrides,
  };
}

function captureConsole() {
  const logs: unknown[] = [];
  const target = console as unknown as Record<string, unknown>;
  const original = {
    log: target.log,
    error: target.error,
    warn: target.warn,
    debug: target.debug,
  };
  for (const key of Object.keys(original)) {
    target[key] = (...args: unknown[]) => logs.push(args);
  }
  return {
    logs,
    restore() {
      Object.assign(target, original);
    },
  };
}

function assertSecretFree(error: unknown, token: string) {
  const rendered = `${String(error)} ${error instanceof Error ? error.stack : ""} ${JSON.stringify(error)}`;
  for (const secret of [CLIENT_SECRET, CLIENT_ID, token]) {
    assert.ok(!rendered.includes(secret), `error leaked ${secret}`);
  }
}

test("mints and caches a client-credentials token, sends bearer GraphQL and leaks no secrets", async () => {
  const consoleCapture = captureConsole();
  try {
    let issueCalls = 0;
    const testHarness = harness(
      baseHandler((request) => {
        if (request.operation === "LinearIssues") {
          issueCalls++;
          if (issueCalls >= 3) {
            return {
              body: {
                errors: [
                  {
                    message: `bad request ${CLIENT_SECRET} ACCESS_TOKEN_1`,
                  },
                ],
              },
            };
          }
          return {
            body: {
              data: {
                issues: { nodes: [rawIssue()], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          };
        }
        throw new Error("unexpected operation");
      }),
    );

    const first = await testHarness.client.fetchIssue("issue-1");
    const second = await testHarness.client.fetchIssue("issue-1");
    assert.equal(first?.id, "issue-1");
    assert.deepEqual(second, first);
    assert.equal(testHarness.tokenCalls, 1);
    assert.equal(testHarness.gqlCalls, 2);

    const tokenRequest = testHarness.requests[0];
    assert.equal(tokenRequest.url, "https://api.linear.app/oauth/token");
    assert.equal(tokenRequest.method, "POST");
    assert.equal(tokenRequest.headers.get("content-type"), "application/x-www-form-urlencoded");
    assert.equal(tokenRequest.tokenBody?.get("grant_type"), "client_credentials");
    assert.equal(tokenRequest.tokenBody?.get("client_id"), CLIENT_ID);
    assert.equal(tokenRequest.tokenBody?.get("client_secret"), CLIENT_SECRET);
    const scope = tokenRequest.tokenBody?.get("scope") ?? "";
    for (const needed of ["read", "issues:create", "comments:create"]) {
      assert.ok(scope.split(",").includes(needed));
    }

    for (const request of testHarness.requests.slice(1)) {
      assert.equal(request.url, "https://api.linear.app/graphql");
      assert.equal(request.method, "POST");
      assert.equal(request.authorization, "Bearer ACCESS_TOKEN_1");
      assert.equal(request.headers.get("content-type"), "application/json");
    }
    assert.equal(testHarness.requests[1].operation, "LinearIssues");
    assert.deepEqual(testHarness.requests[1].variables, {
      filter: { id: { eq: "issue-1" } },
      first: 1,
      includeArchived: true,
    });
    assert.equal(testHarness.requests[1].body.includes(CLIENT_SECRET), false);

    await assert.rejects(testHarness.client.fetchIssue("issue-1"), (error: unknown) => {
      assert.ok(error instanceof LinearError);
      assert.equal(error.code, "LINEAR_GRAPHQL_ERROR");
      assert.equal(error.message, "LINEAR_GRAPHQL_ERROR");
      assertSecretFree(error, "ACCESS_TOKEN_1");
      return true;
    });
    assert.equal(consoleCapture.logs.length, 0);
  } finally {
    consoleCapture.restore();
  }
});

test("initialize resolves own app actor and project states once; missing config, project or state fails", async () => {
  const testHarness = harness(
    baseHandler((request) => {
      throw new Error("unexpected " + request.operation);
    }),
  );
  const context = await testHarness.client.initialize();
  assert.equal(context.actorId, ACTOR_ID);
  assert.equal(context.projectId, PROJECT_ID);
  assert.deepEqual(context.states, STATES);
  assert.deepEqual(LINEAR_STATE_NAMES, ["Todo", "In Progress", "Blocked", "Done", "Canceled"]);
  const again = await testHarness.client.initialize();
  assert.equal(again, context);
  assert.equal(testHarness.tokenCalls, 1);
  assert.equal(testHarness.gqlCalls, 2);

  for (const key of ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_PROJECT_ID"]) {
    const env = { ...ENV, [key]: "   " };
    assert.throws(
      () => new LinearClient({ env, http: async () => reply({}) }),
      (error: unknown) => error instanceof LinearError && error.code === "LINEAR_CONFIG_MISSING",
    );
  }

  const missingProject = harness(
    baseHandler((request) => {
      throw new Error("unexpected " + request.operation);
    }),
  );
  const missingProjectClient = new LinearClient({
    env: ENV,
    http: async (input, init) => {
      if (String(input).endsWith("/oauth/token")) {
        return reply({ body: { access_token: "ACCESS_TOKEN_1", expires_in: 3600 } });
      }
      const parsed = JSON.parse(String(init?.body)) as { query: string };
      if (parsed.query.includes("LinearViewer")) return reply(viewerReply());
      if (parsed.query.includes("LinearProject")) {
        return reply({ body: { data: { projects: { nodes: [] } } } });
      }
      throw new Error("unexpected");
    },
  });
  await assert.rejects(missingProjectClient.initialize(), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "LINEAR_CONFIG_MISSING");
    return true;
  });

  const missingState = harness(
    (request) => {
      if (request.operation === "LinearViewer") return viewerReply();
      return projectReply("Blocked");
    },
  );
  await assert.rejects(missingState.client.initialize(), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "LINEAR_STATE_MISSING");
    return true;
  });

  const archivedState = harness(
    (request) => {
      if (request.operation === "LinearViewer") return viewerReply();
      return projectReply(undefined, "Done");
    },
  );
  await assert.rejects(archivedState.client.initialize(), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "LINEAR_STATE_MISSING");
    return true;
  });
  assert.equal(missingProject.tokenCalls, 0);
});

test("typed operations fetch issues, list project issues and comments with pagination, create comments and update issue once", async () => {
  const issuePages = [
    {
      nodes: [rawIssue({ id: "issue-a" })],
      pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
    },
    {
      nodes: [rawIssue({ id: "issue-b", title: "Second" })],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  ];
  const commentPages = [
    {
      nodes: [rawComment({ id: "comment-a", parentId: null })],
      pageInfo: { hasNextPage: true, endCursor: "comment-cursor-1" },
    },
    {
      nodes: [
        rawComment({
          id: "comment-b",
          parentId: "comment-a",
          user: null,
          botActor: { id: ACTOR_ID, type: "app" },
        }),
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  ];
  let updateInput: Record<string, unknown> | undefined;
  const testHarness = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        const filter = request.variables?.filter as {
          id?: { eq?: string };
          state?: { id?: { eq?: string } };
        };
        if (filter.id?.eq === "missing") {
          return {
            body: {
              data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
            },
          };
        }
        if (filter.id?.eq === "issue-archived") {
          return {
            body: {
              data: {
                issues: {
                  nodes: [rawIssue({ id: "issue-archived", archivedAt: "2027-01-02T00:00:00.000Z" })],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        }
        if (filter.state?.id?.eq === STATES.Blocked) {
          const page = issuePages[(Number(request.variables?.after === "cursor-1") || 0) as 0 | 1];
          return { body: { data: { issues: page } } };
        }
        return {
          body: {
            data: {
              issues: {
                nodes: [rawIssue({ id: filter.id?.eq ?? "issue-1" })],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      if (request.operation === "LinearComments") {
        const page = commentPages[request.variables?.after === "comment-cursor-1" ? 1 : 0];
        return { body: { data: { comments: page } } };
      }
      if (request.operation === "LinearCommentCreate") {
        const input = request.variables?.input as { issueId: string; body: string };
        return {
          body: {
            data: {
              commentCreate: {
                success: true,
                comment: rawComment({ id: "comment-new", body: input.body, issueId: input.issueId }),
              },
            },
          },
        };
      }
      if (request.operation === "LinearIssueUpdate") {
        updateInput = request.variables?.input as Record<string, unknown>;
        return {
          body: {
            data: {
              issueUpdate: {
                success: true,
                issue: rawIssue({
                  id: "issue-1",
                  title: "Movie (2020)",
                  state: { id: STATES["In Progress"], name: "In Progress" },
                }),
              },
            },
          },
        };
      }
      throw new Error("unexpected " + request.operation);
    }),
  );

  const issue = await testHarness.client.fetchIssue("issue-1");
  assert.equal(issue?.id, "issue-1");
  assert.equal(issue?.state.id, STATES.Todo);
  assert.equal(await testHarness.client.fetchIssue("missing"), null);
  const archived = await testHarness.client.fetchIssue("issue-archived");
  assert.equal(archived?.archivedAt, "2027-01-02T00:00:00.000Z");

  const blocked = await testHarness.client.listProjectIssuesByState("Blocked");
  assert.deepEqual(
    blocked.map((item) => item.id),
    ["issue-a", "issue-b"],
  );
  const projectIssueCalls = testHarness.requests.filter(
    (request) =>
      request.operation === "LinearIssues" &&
      (request.variables?.filter as { state?: unknown } | undefined)?.state !== undefined,
  );
  assert.equal(projectIssueCalls.length, 2);
  assert.deepEqual(projectIssueCalls[0].variables, {
    filter: {
      project: { id: { eq: PROJECT_ID } },
      state: { id: { eq: STATES.Blocked } },
    },
    first: 100,
    after: null,
  });
  assert.equal(projectIssueCalls[1].variables?.after, "cursor-1");

  const comments = await testHarness.client.listIssueComments("issue-1");
  assert.deepEqual(
    comments.map((comment) => comment.id),
    ["comment-a", "comment-b"],
  );
  assert.equal(comments[1].parentId, "comment-a");
  assert.equal(comments[1].user, null);
  assert.equal(comments[1].botActor?.id, ACTOR_ID);
  const commentCalls = testHarness.requests.filter((request) => request.operation === "LinearComments");
  assert.equal(commentCalls.length, 2);
  assert.deepEqual(commentCalls[0].variables, {
    filter: { issue: { id: { eq: "issue-1" } } },
    first: 100,
    after: null,
  });
  assert.equal(commentCalls[1].variables?.after, "comment-cursor-1");

  const created = await testHarness.client.createComment("issue-1", "Question?");
  assert.equal(created.id, "comment-new");
  assert.equal(created.body, "Question?");
  const createCall = testHarness.requests.find(
    (request) => request.operation === "LinearCommentCreate",
  );
  assert.deepEqual(createCall?.variables, { input: { issueId: "issue-1", body: "Question?" } });

  const updateCallsBefore = testHarness.requests.filter(
    (request) => request.operation === "LinearIssueUpdate",
  ).length;
  const updated = await testHarness.client.updateIssue("issue-1", {
    state: "In Progress",
    title: "Movie (2020)",
  });
  assert.equal(updated.title, "Movie (2020)");
  assert.equal(updated.state.id, STATES["In Progress"]);
  const updateCalls = testHarness.requests.filter(
    (request) => request.operation === "LinearIssueUpdate",
  );
  assert.equal(updateCalls.length, updateCallsBefore + 1);
  assert.deepEqual(updateCalls[0].variables, {
    id: "issue-1",
    input: { stateId: STATES["In Progress"], title: "Movie (2020)" },
  });
  assert.deepEqual(updateInput, { stateId: STATES["In Progress"], title: "Movie (2020)" });
  assert.equal(testHarness.tokenCalls, 1);
});

test("pagination stops after 20 pages with LINEAR_PAGINATION_LIMIT and allows exactly 20 pages", async () => {
  let pageReplies = 0;
  const capped = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        pageReplies++;
        return {
          body: {
            data: {
              issues: {
                nodes: [rawIssue({ id: `issue-${pageReplies}` })],
                pageInfo: { hasNextPage: true, endCursor: `cursor-${pageReplies}` },
              },
            },
          },
        };
      }
      throw new Error("unexpected " + request.operation);
    }),
  );
  await assert.rejects(capped.client.listProjectIssuesByState("Todo"), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "LINEAR_PAGINATION_LIMIT");
    return true;
  });
  assert.equal(pageReplies, 20);
  assert.equal(
    capped.requests.filter((request) => request.operation === "LinearIssues").length,
    20,
  );

  let pages = 0;
  const exact = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        pages++;
        return {
          body: {
            data: {
              issues: {
                nodes: [rawIssue({ id: `issue-${pages}` })],
                pageInfo: {
                  hasNextPage: pages < 20,
                  endCursor: pages < 20 ? `cursor-${pages}` : null,
                },
              },
            },
          },
        };
      }
      throw new Error("unexpected " + request.operation);
    }),
  );
  const issues = await exact.client.listProjectIssuesByState("Todo");
  assert.equal(pages, 20);
  assert.equal(issues.length, 20);
  assert.equal(issues[19].id, "issue-20");
});

test("401 re-mints once and retries once; a second 401 throws LINEAR_AUTH_FAILED without looping", async () => {
  let attempt = 0;
  const retried = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        attempt++;
        if (attempt === 1) return { status: 401, body: { errors: [{ message: "expired" }] } };
        return {
          body: {
            data: {
              issues: { nodes: [rawIssue()], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        };
      }
      throw new Error("unexpected " + request.operation);
    }),
    { tokens: ["TOKEN_ONE", "TOKEN_TWO"] },
  );
  const issue = await retried.client.fetchIssue("issue-1");
  assert.equal(issue?.id, "issue-1");
  assert.equal(retried.tokenCalls, 2);
  assert.equal(retried.gqlCalls, 2);
  const gqlRequests = retried.requests.filter((request) => request.operation === "LinearIssues");
  assert.equal(gqlRequests.length, 2);
  assert.equal(gqlRequests[0].authorization, "Bearer TOKEN_ONE");
  assert.equal(gqlRequests[1].authorization, "Bearer TOKEN_TWO");

  const rejected = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        return { status: 401, body: { errors: [{ message: `denied ${CLIENT_SECRET}` }] } };
      }
      throw new Error("unexpected " + request.operation);
    }),
    { tokens: ["TOKEN_ONE", "TOKEN_TWO", "TOKEN_THREE"] },
  );
  await assert.rejects(rejected.client.fetchIssue("issue-1"), (error: unknown) => {
    assert.ok(error instanceof LinearError);
    assert.equal(error.code, "LINEAR_AUTH_FAILED");
    assert.equal(error.message, "LINEAR_AUTH_FAILED");
    assertSecretFree(error, "TOKEN_TWO");
    return true;
  });
  assert.equal(rejected.tokenCalls, 2);
  assert.equal(rejected.gqlCalls, 2);
  const rejectedRequests = rejected.requests.filter(
    (request) => request.operation === "LinearIssues",
  );
  assert.deepEqual(
    rejectedRequests.map((request) => request.authorization),
    ["Bearer TOKEN_ONE", "Bearer TOKEN_TWO"],
  );
});

test("HTTP, rate-limit, auth and GraphQL failures map to bounded secret-free codes", async () => {
  const consoleCapture = captureConsole();
  try {
    const cases: {
      name: string;
      extra: (request: RecordedRequest) => Reply | undefined;
      options?: HarnessOptions;
      code: string;
      operation?: string;
    }[] = [
      {
        name: "server 503",
        extra: (request) =>
          request.operation === "LinearIssues"
            ? { status: 503, body: { error: `oops ${CLIENT_SECRET}` } }
            : undefined,
        code: "LINEAR_HTTP_503",
        operation: "LinearIssues",
      },
      {
        name: "http 429",
        extra: (request) =>
          request.operation === "LinearIssues"
            ? { status: 429, body: { error: "slow down" } }
            : undefined,
        code: "LINEAR_RATE_LIMITED",
        operation: "LinearIssues",
      },
      {
        name: "graphql ratelimited",
        extra: (request) =>
          request.operation === "LinearIssues"
            ? {
                body: {
                  errors: [{ message: "rate limit", extensions: { code: "RATELIMITED" } }],
                },
              }
            : undefined,
        code: "LINEAR_RATE_LIMITED",
        operation: "LinearIssues",
      },
      {
        name: "graphql error",
        extra: (request) =>
          request.operation === "LinearIssues"
            ? {
                body: {
                  errors: [
                    {
                      message: `bad ${CLIENT_SECRET} ACCESS_TOKEN_1`,
                      extensions: { code: "INVALID_INPUT" },
                    },
                  ],
                },
              }
            : undefined,
        code: "LINEAR_GRAPHQL_ERROR",
        operation: "LinearIssues",
      },
      {
        name: "malformed json",
        extra: (request) =>
          request.operation === "LinearIssues" ? { raw: `not json ${CLIENT_SECRET}` } : undefined,
        code: "LINEAR_GRAPHQL_ERROR",
        operation: "LinearIssues",
      },
      {
        name: "token unauthorized",
        extra: () => undefined,
        options: { tokenStatus: 401 },
        code: "LINEAR_AUTH_FAILED",
      },
      {
        name: "token server failure",
        extra: () => undefined,
        options: { tokenStatus: 500 },
        code: "LINEAR_HTTP_500",
      },
    ];

    for (const item of cases) {
      const testHarness = harness(
        baseHandler((request) => {
          const value = item.extra(request);
          if (value) return value;
          throw new Error("unexpected " + request.operation);
        }),
        item.options,
      );
      await assert.rejects(
        testHarness.client.fetchIssue("issue-1"),
        (error: unknown) => {
          assert.ok(error instanceof LinearError, item.name);
          assert.equal(error.code, item.code, item.name);
          assert.equal(error.message, item.code, item.name);
          assertSecretFree(error, "ACCESS_TOKEN_1");
          return true;
        },
        item.name,
      );
    }
    assert.equal(consoleCapture.logs.length, 0);
  } finally {
    consoleCapture.restore();
  }
});

test("expired cached token is re-minted before the next request", async () => {
  let now = 1_700_000_000_000;
  const testHarness = harness(
    baseHandler((request) => {
      if (request.operation === "LinearIssues") {
        return {
          body: {
            data: {
              issues: { nodes: [rawIssue()], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        };
      }
      throw new Error("unexpected " + request.operation);
    }),
    { now: () => now },
  );
  await testHarness.client.fetchIssue("issue-1");
  now += 3_600_000;
  await testHarness.client.fetchIssue("issue-1");
  assert.equal(testHarness.tokenCalls, 2);
  const issueCalls = testHarness.requests.filter(
    (request) => request.operation === "LinearIssues",
  );
  assert.deepEqual(
    issueCalls.map((request) => request.authorization),
    ["Bearer ACCESS_TOKEN_1", "Bearer ACCESS_TOKEN_2"],
  );
});
