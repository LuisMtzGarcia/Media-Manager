const TOKEN_URL = "https://api.linear.app/oauth/token";
const GRAPHQL_URL = "https://api.linear.app/graphql";
const SCOPES = "read,issues:create,comments:create";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export const LINEAR_STATE_NAMES = ["Todo", "In Progress", "Blocked", "Done", "Canceled"] as const;
export type LinearStateName = (typeof LINEAR_STATE_NAMES)[number];

export type LinearErrorCode =
  | "LINEAR_CONFIG_MISSING"
  | "LINEAR_STATE_MISSING"
  | "LINEAR_AUTH_FAILED"
  | "LINEAR_GRAPHQL_ERROR"
  | "LINEAR_RATE_LIMITED"
  | "LINEAR_PAGINATION_LIMIT"
  | `LINEAR_HTTP_${number}`;

export class LinearError extends Error {
  readonly code: LinearErrorCode;
  constructor(code: LinearErrorCode) {
    super(code);
    this.name = "LinearError";
    this.code = code;
  }
}

export interface LinearClientOptions {
  env?: Record<string, string | undefined>;
  http?: typeof fetch;
  now?: () => number;
}

export interface LinearContext {
  actorId: string;
  projectId: string;
  states: Record<LinearStateName, string>;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  archivedAt: string | null;
  state: { id: string; name: string };
  project: { id: string } | null;
  team: { id: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  issueId: string | null;
  parentId: string | null;
  user: { id: string; name: string } | null;
  botActor: { id: string; type: string } | null;
}

export interface LinearIssueUpdate {
  state?: LinearStateName;
  title?: string;
}

interface PageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

interface Connection<T> {
  nodes?: T[];
  pageInfo?: PageInfo;
}

interface RawUser {
  id?: unknown;
  name?: unknown;
}

interface RawIssue {
  id?: unknown;
  identifier?: unknown;
  title?: unknown;
  description?: unknown;
  url?: unknown;
  archivedAt?: unknown;
  state?: { id?: unknown; name?: unknown } | null;
  project?: { id?: unknown } | null;
  team?: { id?: unknown } | null;
  createdAt?: unknown;
  updatedAt?: unknown;
}

interface RawComment {
  id?: unknown;
  body?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  url?: unknown;
  issueId?: unknown;
  parentId?: unknown;
  user?: RawUser | null;
  botActor?: { id?: unknown; type?: unknown } | null;
}

interface RawProject {
  id?: unknown;
  teams?: Connection<{ id?: unknown; states?: Connection<{ id?: unknown; name?: unknown; archivedAt?: unknown }> }>;
}

const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  url
  archivedAt
  state { id name }
  project { id }
  team { id }
  createdAt
  updatedAt
`;

const COMMENT_FIELDS = `
  id
  body
  createdAt
  updatedAt
  url
  issueId
  parentId
  user { id name }
  botActor { id type }
`;

const ISSUES_QUERY = `
  query LinearIssues($filter: IssueFilter!, $first: Int!, $after: String, $includeArchived: Boolean) {
    issues(filter: $filter, first: $first, after: $after, includeArchived: $includeArchived) {
      nodes {${ISSUE_FIELDS}}
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const COMMENTS_QUERY = `
  query LinearComments($filter: CommentFilter!, $first: Int!, $after: String) {
    comments(filter: $filter, first: $first, after: $after) {
      nodes {${COMMENT_FIELDS}}
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const VIEWER_QUERY = `
  query LinearViewer {
    viewer { id name }
  }
`;

const PROJECT_QUERY = `
  query LinearProject($id: String!) {
    projects(filter: { id: { eq: $id } }, first: 1) {
      nodes {
        id
        teams(first: 50) {
          nodes {
            id
            states(first: 250) {
              nodes { id name archivedAt }
            }
          }
        }
      }
    }
  }
`;

const COMMENT_CREATE_MUTATION = `
  mutation LinearCommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment {${COMMENT_FIELDS}}
    }
  }
`;

const ISSUE_UPDATE_MUTATION = `
  mutation LinearIssueUpdate($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue {${ISSUE_FIELDS}}
    }
  }
`;

function mapIssue(raw: RawIssue | null | undefined): LinearIssue {
  if (!raw || typeof raw.id !== "string" || typeof raw.state?.id !== "string") {
    throw new LinearError("LINEAR_GRAPHQL_ERROR");
  }
  return {
    id: raw.id,
    identifier: typeof raw.identifier === "string" ? raw.identifier : raw.id,
    title: typeof raw.title === "string" ? raw.title : "",
    description: typeof raw.description === "string" ? raw.description : null,
    url: typeof raw.url === "string" ? raw.url : "",
    archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : null,
    state: {
      id: raw.state.id,
      name: typeof raw.state.name === "string" ? raw.state.name : "",
    },
    project: typeof raw.project?.id === "string" ? { id: raw.project.id } : null,
    team: typeof raw.team?.id === "string" ? { id: raw.team.id } : null,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

function mapComment(raw: RawComment | null | undefined): LinearComment {
  if (!raw || typeof raw.id !== "string") throw new LinearError("LINEAR_GRAPHQL_ERROR");
  return {
    id: raw.id,
    body: typeof raw.body === "string" ? raw.body : "",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    url: typeof raw.url === "string" ? raw.url : "",
    issueId: typeof raw.issueId === "string" ? raw.issueId : null,
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    user:
      raw.user && typeof raw.user.id === "string"
        ? { id: raw.user.id, name: typeof raw.user.name === "string" ? raw.user.name : "" }
        : null,
    botActor:
      raw.botActor && typeof raw.botActor.id === "string"
        ? { id: raw.botActor.id, type: typeof raw.botActor.type === "string" ? raw.botActor.type : "" }
        : null,
  };
}

export class LinearClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly projectId: string;
  private readonly http: typeof fetch;
  private readonly now: () => number;
  private token?: string;
  private tokenExpiresAt = 0;
  private minting?: Promise<string>;
  private context?: LinearContext;
  private initializing?: Promise<LinearContext>;

  constructor(options: LinearClientOptions = {}) {
    const env = options.env ?? process.env;
    const clientId = env.LINEAR_CLIENT_ID?.trim();
    const clientSecret = env.LINEAR_CLIENT_SECRET?.trim();
    const projectId = env.LINEAR_PROJECT_ID?.trim();
    if (!clientId || !clientSecret || !projectId) throw new LinearError("LINEAR_CONFIG_MISSING");
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.projectId = projectId;
    this.http = options.http ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async initialize(): Promise<LinearContext> {
    if (this.context) return this.context;
    if (this.initializing) return this.initializing;
    this.initializing = this.resolveContext().finally(() => {
      this.initializing = undefined;
    });
    return this.initializing;
  }

  async fetchIssue(issueId: string): Promise<LinearIssue | null> {
    const data = await this.graphql<{ issues?: Connection<RawIssue> }>(ISSUES_QUERY, {
      filter: { id: { eq: issueId } },
      first: 1,
      includeArchived: true,
    });
    const node = data.issues?.nodes?.[0];
    return node ? mapIssue(node) : null;
  }

  async listProjectIssuesByState(state: LinearStateName): Promise<LinearIssue[]> {
    const context = await this.initialize();
    const stateId = context.states[state];
    if (!stateId) throw new LinearError("LINEAR_STATE_MISSING");
    return this.paginate(async (after) => {
      const data = await this.graphql<{ issues?: Connection<RawIssue> }>(ISSUES_QUERY, {
        filter: { project: { id: { eq: context.projectId } }, state: { id: { eq: stateId } } },
        first: PAGE_SIZE,
        after,
      });
      const connection = data.issues;
      return {
        nodes: (connection?.nodes ?? []).map((node) => mapIssue(node)),
        pageInfo: connection?.pageInfo,
      };
    });
  }

  async listIssueComments(issueId: string): Promise<LinearComment[]> {
    return this.paginate(async (after) => {
      const data = await this.graphql<{ comments?: Connection<RawComment> }>(COMMENTS_QUERY, {
        filter: { issue: { id: { eq: issueId } } },
        first: PAGE_SIZE,
        after,
      });
      const connection = data.comments;
      return {
        nodes: (connection?.nodes ?? []).map((node) => mapComment(node)),
        pageInfo: connection?.pageInfo,
      };
    });
  }

  async createComment(issueId: string, body: string): Promise<LinearComment> {
    const data = await this.graphql<{
      commentCreate?: { success?: boolean; comment?: RawComment | null };
    }>(COMMENT_CREATE_MUTATION, { input: { issueId, body } });
    if (data.commentCreate?.success !== true || !data.commentCreate.comment) {
      throw new LinearError("LINEAR_GRAPHQL_ERROR");
    }
    return mapComment(data.commentCreate.comment);
  }

  async updateIssue(issueId: string, update: LinearIssueUpdate): Promise<LinearIssue> {
    const input: { stateId?: string; title?: string } = {};
    if (update.state !== undefined) {
      const context = await this.initialize();
      const stateId = context.states[update.state];
      if (!stateId) throw new LinearError("LINEAR_STATE_MISSING");
      input.stateId = stateId;
    }
    if (update.title !== undefined) input.title = update.title;
    const data = await this.graphql<{
      issueUpdate?: { success?: boolean; issue?: RawIssue | null };
    }>(ISSUE_UPDATE_MUTATION, { id: issueId, input });
    if (data.issueUpdate?.success !== true || !data.issueUpdate.issue) {
      throw new LinearError("LINEAR_GRAPHQL_ERROR");
    }
    return mapIssue(data.issueUpdate.issue);
  }

  private async resolveContext(): Promise<LinearContext> {
    const viewer = await this.graphql<{ viewer?: { id?: unknown } }>(VIEWER_QUERY);
    const actorId = viewer.viewer?.id;
    if (typeof actorId !== "string" || !actorId) throw new LinearError("LINEAR_AUTH_FAILED");

    const projectData = await this.graphql<{ projects?: Connection<RawProject> }>(PROJECT_QUERY, {
      id: this.projectId,
    });
    const project = projectData.projects?.nodes?.[0];
    if (!project || typeof project.id !== "string") throw new LinearError("LINEAR_CONFIG_MISSING");

    const resolved = new Map<string, string>();
    for (const team of project.teams?.nodes ?? []) {
      for (const state of team.states?.nodes ?? []) {
        if (typeof state.id !== "string" || typeof state.name !== "string") continue;
        if (typeof state.archivedAt === "string" && state.archivedAt) continue;
        if (!resolved.has(state.name)) resolved.set(state.name, state.id);
      }
    }
    const states = {} as Record<LinearStateName, string>;
    for (const name of LINEAR_STATE_NAMES) {
      const id = resolved.get(name);
      if (!id) throw new LinearError("LINEAR_STATE_MISSING");
      states[name] = id;
    }
    const context: LinearContext = { actorId, projectId: project.id, states };
    this.context = context;
    return context;
  }

  private async paginate<T>(
    fetchPage: (cursor: string | null) => Promise<{ nodes: T[]; pageInfo?: PageInfo }>,
  ): Promise<T[]> {
    const nodes: T[] = [];
    let cursor: string | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await fetchPage(cursor);
      nodes.push(...result.nodes);
      if (!result.pageInfo?.hasNextPage) return nodes;
      if (page === MAX_PAGES) throw new LinearError("LINEAR_PAGINATION_LIMIT");
      const next = result.pageInfo.endCursor;
      if (typeof next !== "string" || !next) throw new LinearError("LINEAR_GRAPHQL_ERROR");
      cursor = next;
    }
    throw new LinearError("LINEAR_PAGINATION_LIMIT");
  }

  private async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    let token = await this.accessToken();
    let response = await this.send(query, variables, token);
    if (response.status === 401) {
      token = await this.accessToken(true);
      response = await this.send(query, variables, token);
      if (response.status === 401) throw new LinearError("LINEAR_AUTH_FAILED");
    }
    return this.parse<T>(response);
  }

  private async send(
    query: string,
    variables: Record<string, unknown> | undefined,
    token: string,
  ): Promise<Response> {
    try {
      return await this.http(GRAPHQL_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LinearError("LINEAR_HTTP_0");
    }
  }

  private async parse<T>(response: Response): Promise<T> {
    if (response.status === 429) throw new LinearError("LINEAR_RATE_LIMITED");
    if (!response.ok) throw new LinearError(`LINEAR_HTTP_${response.status}`);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new LinearError("LINEAR_GRAPHQL_ERROR");
    }
    if (!payload || typeof payload !== "object") throw new LinearError("LINEAR_GRAPHQL_ERROR");
    const body = payload as {
      data?: unknown;
      errors?: { extensions?: { code?: unknown } }[];
    };
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      const rateLimited = body.errors.some(
        (error) => String(error?.extensions?.code ?? "").toUpperCase() === "RATELIMITED",
      );
      throw new LinearError(rateLimited ? "LINEAR_RATE_LIMITED" : "LINEAR_GRAPHQL_ERROR");
    }
    if (!body.data || typeof body.data !== "object") throw new LinearError("LINEAR_GRAPHQL_ERROR");
    return body.data as T;
  }

  private async accessToken(force = false): Promise<string> {
    if (force) {
      this.token = undefined;
      this.tokenExpiresAt = 0;
    } else if (this.token && this.now() < this.tokenExpiresAt - REFRESH_SKEW_MS) {
      return this.token;
    }
    if (!force && this.minting) return this.minting;
    const minting = this.mint().finally(() => {
      if (this.minting === minting) this.minting = undefined;
    });
    this.minting = minting;
    return minting;
  }

  private async mint(): Promise<string> {
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      scope: SCOPES,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    let response: Response;
    try {
      response = await this.http(TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LinearError("LINEAR_HTTP_0");
    }
    if (response.status === 429) throw new LinearError("LINEAR_RATE_LIMITED");
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new LinearError("LINEAR_AUTH_FAILED");
    }
    if (!response.ok) throw new LinearError(`LINEAR_HTTP_${response.status}`);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new LinearError("LINEAR_AUTH_FAILED");
    }
    if (!payload || typeof payload !== "object") throw new LinearError("LINEAR_AUTH_FAILED");
    const body = payload as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || !body.access_token) {
      throw new LinearError("LINEAR_AUTH_FAILED");
    }
    const expiresIn =
      typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
        ? body.expires_in
        : 3600;
    this.token = body.access_token;
    this.tokenExpiresAt = this.now() + expiresIn * 1000;
    return this.token;
  }
}
