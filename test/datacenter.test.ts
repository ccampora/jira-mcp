import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAuthProvider, createConfluenceAuthProvider, RotatingPatAuthProvider } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { JiraApiError, JiraClient } from "../src/jira-client.js";
import { registerAllTools } from "../src/tools/index.js";

const dcEnv = {
  JIRA_DEPLOYMENT: "datacenter",
  JIRA_BASE_URL: "https://jira.example.com/jira",
  JIRA_PAT: "placeholder-dc-token",
};

test("Data Center explicitly selects PAT, rotating PATs or Basic auth, without changing Cloud defaults", () => {
  assert.equal(createAuthProvider(loadConfig(dcEnv)).getAuthHeader(), "Bearer placeholder-dc-token");
  const basic = loadConfig({
    ...dcEnv, JIRA_PAT: undefined, JIRA_USERNAME: "jira-user", JIRA_PASSWORD: "placeholder-password",
  });
  assert.equal(createAuthProvider(basic).getAuthHeader(),
    `Basic ${Buffer.from("jira-user:placeholder-password").toString("base64")}`);
  const rotating = loadConfig({ ...dcEnv, JIRA_PAT: undefined, JIRA_PATS: '["placeholder-a","placeholder-b"]' });
  assert.ok(createAuthProvider(rotating) instanceof RotatingPatAuthProvider);
  for (const overrides of [
    { JIRA_PAT: undefined },
    { JIRA_PATS: '["placeholder-a"]' },
    { JIRA_USERNAME: "jira-user" },
    { JIRA_USERNAME: "jira-user", JIRA_PASSWORD: "placeholder-password" },
    { JIRA_CLOUD_EMAIL: "test@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-cloud" },
    { JIRA_DEPLOYMENT: undefined },
    { JIRA_BASE_URL: "http://jira.example.com" },
    { JIRA_BASE_URL: "https://user:placeholder-password@jira.example.com" },
  ]) {
    assert.throws(() => loadConfig({ ...dcEnv, ...overrides }));
  }
  for (const value of ["not-json", "[]", '[""]', '["placeholder",1]', '["placeholder"," "]']) {
    assert.throws(() => loadConfig({ ...dcEnv, JIRA_PAT: undefined, JIRA_PATS: value }), /JIRA_PATS/);
  }
});

test("Data Center Confluence uses explicit credentials or same-deployment opt-in only", () => {
  const env = {
    ...dcEnv, CONFLUENCE_DEPLOYMENT: "datacenter", CONFLUENCE_BASE_URL: "https://wiki.example.com/confluence",
  };
  assert.throws(() => loadConfig(env), /CONFLUENCE.*requires/);
  const shared = loadConfig({ ...env, CONFLUENCE_USE_JIRA_CREDENTIALS: "true" });
  assert.equal(createConfluenceAuthProvider(shared).getAuthHeader(), "Bearer placeholder-dc-token");
  const explicit = loadConfig({ ...env, CONFLUENCE_USE_JIRA_CREDENTIALS: "true", CONFLUENCE_PAT: "placeholder-wiki" });
  assert.equal(createConfluenceAuthProvider(explicit).getAuthHeader(), "Bearer placeholder-wiki");
  const basic = loadConfig({ ...env, CONFLUENCE_USERNAME: "wiki-user", CONFLUENCE_PASSWORD: "placeholder-password" });
  assert.equal(createConfluenceAuthProvider(basic).getAuthHeader(),
    `Basic ${Buffer.from("wiki-user:placeholder-password").toString("base64")}`);
  assert.throws(() => loadConfig({ ...env, CONFLUENCE_USE_JIRA_CREDENTIALS: "true",
    CONFLUENCE_DEPLOYMENT: "cloud" }), /matching/);
  assert.throws(() => loadConfig({ ...env, CONFLUENCE_PAT: "placeholder-wiki", CONFLUENCE_USERNAME: "partial" }),
    /supplied together/);
  assert.doesNotThrow(() => loadConfig({ ...env, CONFLUENCE_PAT: "placeholder-wiki",
    JIRA_TLS_REJECT_UNAUTHORIZED: "false" }));
});

test("PAT rotation skips rate-limited credentials and waits only when all tokens are cooling down", async () => {
  let now = 0;
  const waits: number[] = [];
  const provider = new RotatingPatAuthProvider(["placeholder-a", "placeholder-b"], {
    now: () => now,
    sleep: async (ms) => { waits.push(ms); now += ms; },
  });
  const first = await provider.acquireAuth();
  first.markRateLimited(100);
  const second = await provider.acquireAuth();
  assert.equal(second.header, "Bearer placeholder-b");
  second.markRateLimited(50);
  assert.equal((await provider.acquireAuth()).header, "Bearer placeholder-b");
  assert.deepEqual(waits, [50]);
  now = 100;
  assert.equal((await provider.acquireAuth()).header, "Bearer placeholder-a");
});

function json(res: ServerResponse, data: unknown, status = 200, headers = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function withApi(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  run: (client: JiraClient) => Promise<void>,
  env: NodeJS.ProcessEnv = dcEnv,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve().then(() => handler(req, res)).catch((error: unknown) =>
      json(res, { errorMessages: [String(error)] }, 500));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const config = loadConfig(env);
  const client = new JiraClient({ ...config, JIRA_BASE_URL: `http://127.0.0.1:${port}/jira` },
    createAuthProvider(config));
  try {
    await run(client);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("Data Center routes reads/writes/attachments through v2 and preserves wiki text and name-based identities", async () => {
  const seen: string[] = [];
  await withApi(async (req, res) => {
    const path = new URL(req.url ?? "", "http://localhost").pathname;
    assert.equal(req.headers.authorization, "Bearer placeholder-dc-token");
    assert.ok(path.startsWith("/jira/rest/api/2/"));
    seen.push(`${req.method} ${path}`);
    const endpoint = path.replace("/jira/rest/api/2", "");
    switch (endpoint) {
      case "/myself":
        json(res, { name: "dc-user", key: "JIRAUSER1", displayName: "DC User" });
        break;
      case "/serverInfo":
        json(res, { deploymentType: "Data Center" });
        break;
      case "/project":
        json(res, [{ id: "1", key: "DC", name: "Data Center" }]);
        break;
      case "/issue":
      case "/issue/bulk": {
        const fields = { project: { key: "DC" }, issuetype: { name: "Task" },
          summary: "Example", description: "*Wiki*\nsecond line" };
        assert.deepEqual(await body(req), endpoint.endsWith("/bulk") ? { issueUpdates: [{ fields }] } : { fields });
        json(res, endpoint.endsWith("/bulk") ? { issues: [{ id: "1", key: "DC-1" }] } : { id: "1", key: "DC-1" });
        break;
      }
      case "/issue/DC-1":
        if (req.method === "PUT") {
          assert.deepEqual(await body(req), { fields: {
            description: "*Updated*", environment: "DC", customfield_1: "Wiki field", assignee: { name: "dc-user" },
          } });
          res.writeHead(204).end();
        } else {
          json(res, { id: "1", key: "DC-1", fields: { description: "*Wiki*" } });
        }
        break;
      case "/issue/DC-1/comment":
        assert.deepEqual(await body(req), { body: "*Comment*" });
        json(res, { id: "1", body: "*Comment*" });
        break;
      case "/issueLink":
        assert.deepEqual(await body(req), { type: { name: "Blocks" }, inwardIssue: { key: "DC-2" },
          outwardIssue: { key: "DC-1" }, comment: { body: "*Link*" } });
        json(res, {});
        break;
      case "/attachment/meta":
        json(res, { enabled: true, uploadLimit: 1024 });
        break;
      case "/issue/DC-1/attachments":
        assert.equal(req.headers["x-atlassian-token"], "no-check");
        assert.match(req.headers["content-type"] ?? "", /^multipart\/form-data/);
        for await (const _chunk of req) { /* drain multipart body */ }
        json(res, [{ id: "1", filename: "dc.txt" }]);
        break;
      default:
        json(res, { errorMessages: ["Unexpected endpoint"] }, 404);
    }
  }, async (client) => {
    assert.equal((await client.getMyself()).name, "dc-user");
    assert.equal((await client.getServerInfo()).deploymentType, "Data Center");
    assert.equal((await client.getProjects())[0].key, "DC");
    assert.equal((await client.getIssue("DC-1")).fields.description, "*Wiki*");
    const input = { projectKey: "DC", issueType: "Task", summary: "Example", description: "*Wiki*\nsecond line" };
    await client.createIssue(input);
    assert.equal((await client.createIssuesBulk([input]))[0].issue?.key, "DC-1");
    await client.updateIssue({ issueKey: "DC-1", fields: {
      description: "*Updated*", environment: "DC", customfield_1: "Wiki field", assignee: { name: "dc-user" },
    } });
    await client.addComment("DC-1", "*Comment*");
    await client.linkIssues({ linkType: "Blocks", inwardIssueKey: "DC-2", outwardIssueKey: "DC-1", comment: "*Link*" });
    await client.addAttachment({ issueKey: "DC-1", filename: "dc.txt", mimeType: "text/plain",
      contentBase64: Buffer.from("data").toString("base64") });
  });
  assert.equal(seen.length, 11);
});

test("Data Center search and bulk reads follow capped offset pages and expose exact totals", async () => {
  const offsets: number[] = [];
  await withApi(async (req, res) => {
    assert.equal(req.url, "/jira/rest/api/2/search");
    const input = await body(req);
    const offset = Number(input.startAt);
    offsets.push(offset);
    json(res, { startAt: offset, maxResults: 1, total: 3,
      issues: [{ id: String(offset + 1), key: `DC-${offset + 1}`, fields: { summary: "Issue" } }] });
  }, async (client) => {
    const page = await client.searchIssues({ jql: "project = DC", maxResults: 2 });
    assert.equal(page.total, 3);
    assert.equal(page.isLast, false);
    assert.deepEqual(page.issues.map((issue) => issue.key), ["DC-1", "DC-2"]);
    const last = await client.searchIssues({ jql: "project = DC", startAt: 2, maxResults: 2 });
    assert.equal(last.isLast, true);
    assert.equal(last.startAt, 2);
    const bulk = await client.getIssuesBulk(["DC-1", "DC-2", "DC-3"]);
    assert.equal(bulk.issues.length, 3);
    await assert.rejects(client.searchIssues({ jql: "", nextPageToken: "cloud-token" }), /startAt/);
  });
  assert.deepEqual(offsets, [0, 1, 2, 0, 1, 2]);
});

test("Data Center search fails explicitly on repeated/empty/oversized pages", async () => {
  for (const mode of ["offset", "empty", "oversized"]) {
    await withApi(async (req, res) => {
      const input = await body(req);
      json(res, { startAt: mode === "offset" ? 9 : input.startAt, maxResults: 1, total: 3,
        issues: mode === "empty" ? [] : Array.from({ length: mode === "oversized" ? 3 : 1 },
          (_, index) => ({ id: String(index), key: `DC-${index}`, fields: {} })) });
    }, async (client) => {
      await assert.rejects(client.searchIssues({ jql: "project = DC", maxResults: 2 }), JiraApiError);
    });
  }
});

test("Data Center rotates a throttled PAT on retry without a global credential cooldown", async () => {
  const tokens: Array<string | undefined> = [];
  await withApi((req, res) => {
    tokens.push(req.headers.authorization);
    if (tokens.length === 1) json(res, {}, 429, { "Retry-After": "60" });
    else json(res, { name: "dc-user" });
  }, async (client) => {
    assert.equal((await client.getMyself()).name, "dc-user");
  }, { ...dcEnv, JIRA_PAT: undefined, JIRA_PATS: '["placeholder-a","placeholder-b"]' });
  assert.deepEqual(tokens, ["Bearer placeholder-a", "Bearer placeholder-b"]);
});

test("Data Center errors retain HTTP status and redact PAT credentials", async () => {
  await withApi((_req, res) => {
    json(res, { errorMessages: ["Denied Bearer placeholder-dc-token"] }, 403);
  }, async (client) => {
    await assert.rejects(client.getMyself(), (error: unknown) => {
      assert.ok(error instanceof JiraApiError);
      assert.equal(error.statusCode, 403);
      assert.ok(!JSON.stringify(error).includes("placeholder-dc-token"));
      assert.ok(!error.message.includes("placeholder-dc-token"));
      return true;
    });
  });
});

test("Data Center MCP tools expose username/key and usable search offsets", async () => {
  await withApi(async (req, res) => {
    if (req.url?.includes("/myself")) json(res, { name: "dc-user", key: "JIRAUSER1" });
    else {
      const input = await body(req);
      assert.equal(input.startAt, 4);
      json(res, { startAt: 4, maxResults: 1, total: 5, issues: [{ id: "5", key: "DC-5", fields: {} }] });
    }
  }, async (jira) => {
    const server = new McpServer({ name: "dc-test", version: "1" });
    registerAllTools(server, jira);
    const client = new Client({ name: "dc-test-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const me = await client.callTool({ name: "get_current_user", arguments: {} });
      assert.match(JSON.stringify(me.content), /dc-user/);
      assert.match(JSON.stringify(me.content), /JIRAUSER1/);
      const page = await client.callTool({ name: "search_issues", arguments: { jql: "project = DC", startAt: 4, maxResults: 1 } });
      assert.equal(page.isError, undefined);
      assert.match(JSON.stringify(page.content), /startAt/);
      assert.match(JSON.stringify(page.content), /DC-5/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
