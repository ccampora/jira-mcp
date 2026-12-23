import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { before, test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const serverEntry = path.resolve("dist", "server.js");
const httpAccessToken = "test_access_token_012345678901234567890123456789012345";

before(async () => {
  await promisify(execFile)(process.execPath, [path.resolve("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"]);
});

function serverEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(JIRA_|CONFLUENCE_|MCP_|PORT$|DOTENV_CONFIG_)/i.test(key)) {
      env[key] = value;
    }
  }
  return {
    ...env,
    DOTENV_CONFIG_PATH: path.resolve("test", "nonexistent-test-env"),
    LOG_LEVEL: "error",
    ...overrides,
  };
}

test("stdio starts with Cloud, Data Center, and mixed product configurations", async () => {
  for (const env of [
    { JIRA_BASE_URL: "https://example.atlassian.net",
      JIRA_CLOUD_EMAIL: "stdio@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-stdio-cloud-token" },
    { JIRA_DEPLOYMENT: "cloud", JIRA_BASE_URL: "https://example.atlassian.net",
      JIRA_CLOUD_EMAIL: "stdio@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-stdio-cloud-token" },
    { JIRA_BASE_URL: "https://example.atlassian.net",
      JIRA_CLOUD_EMAIL: "stdio@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-stdio-cloud-token",
      CONFLUENCE_DEPLOYMENT: "cloud", CONFLUENCE_BASE_URL: "https://example.atlassian.net/wiki",
      CONFLUENCE_CLOUD_EMAIL: "wiki@example.com", CONFLUENCE_CLOUD_API_TOKEN: "placeholder-wiki" },
    { JIRA_BASE_URL: "https://example.atlassian.net",
      JIRA_CLOUD_EMAIL: "stdio@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-stdio-cloud-token",
      CONFLUENCE_BASE_URL: "https://example.atlassian.net/wiki", CONFLUENCE_USE_JIRA_CREDENTIALS: "true" },
    { JIRA_DEPLOYMENT: "datacenter", JIRA_BASE_URL: "https://jira.example.com",
      JIRA_PAT: "placeholder-stdio-pat" },
    { JIRA_DEPLOYMENT: "datacenter", JIRA_BASE_URL: "https://jira.example.com",
      JIRA_USERNAME: "stdio-user", JIRA_PASSWORD: "placeholder-password",
      CONFLUENCE_DEPLOYMENT: "datacenter", CONFLUENCE_BASE_URL: "https://wiki.example.com/confluence",
      CONFLUENCE_USE_JIRA_CREDENTIALS: "true" },
    { JIRA_DEPLOYMENT: "datacenter", JIRA_BASE_URL: "https://jira.example.com",
      JIRA_PATS: '["placeholder-first","placeholder-second"]',
      CONFLUENCE_BASE_URL: "https://example.atlassian.net/wiki",
      CONFLUENCE_CLOUD_EMAIL: "wiki@example.com", CONFLUENCE_CLOUD_API_TOKEN: "placeholder-wiki" },
    { JIRA_BASE_URL: "https://example.atlassian.net",
      JIRA_CLOUD_EMAIL: "stdio@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-stdio-cloud-token",
      CONFLUENCE_DEPLOYMENT: "datacenter", CONFLUENCE_BASE_URL: "https://wiki.example.com",
      CONFLUENCE_PAT: "placeholder-wiki-pat" },
  ]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: serverEnv(env),
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-config-test", version: "1" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "get_current_user"));
      assert.ok(tools.some((tool) => tool.name === "search_issues"));
      assert.ok(!tools.some((tool) => tool.name === "import_test_execution"));
      assert.ok(tools.find((tool) => tool.name === "search_issues")?.inputSchema.properties?.startAt);
      assert.ok(tools.some((tool) => tool.name === "confluence_get_page"));
      assert.ok(tools.some((tool) => tool.name === "confluence_search"));
      assert.equal(tools.filter((tool) => tool.name.startsWith("confluence_")).length,
        env.CONFLUENCE_BASE_URL ? 8 : 2);
      if (!env.CONFLUENCE_BASE_URL) {
        for (const [name, args] of [
          ["confluence_get_page", { pageId: "123" }],
          ["confluence_search", { cql: "type = page" }],
        ] as const) {
          const result = await client.callTool({ name, arguments: args });
          assert.equal(result.isError, true);
          assert.match(JSON.stringify(result.content), /Confluence is not configured/);
        }
      }
    } finally {
      await client.close();
    }
  }
});

test("HTTP startup fails without an access token", async () => {
  const child = spawn(process.execPath, [serverEntry], {
    env: serverEnv({ MCP_TRANSPORT: "http" }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /MCP_HTTP_ACCESS_TOKEN/);
});

for (const deployment of ["cloud", "datacenter"] as const) {
test(`HTTP health and MCP discovery work with request-scoped ${deployment} configurations`, async () => {
  const portServer = createServer();
  await new Promise<void>((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const { port } = portServer.address() as AddressInfo;
  await new Promise<void>((resolve) => portServer.close(() => resolve()));

  const child = spawn(process.execPath, [serverEntry], {
    env: serverEnv({ MCP_TRANSPORT: "http", PORT: String(port), MCP_HTTP_ACCESS_TOKEN: httpAccessToken,
      JIRA_DEPLOYMENT: deployment, CONFLUENCE_DEPLOYMENT: deployment,
      ...(deployment === "cloud" ? {
        JIRA_BASE_URL: "https://example.atlassian.net",
        JIRA_CLOUD_EMAIL: "shared@example.com", JIRA_CLOUD_API_TOKEN: "placeholder-shared-token",
        CONFLUENCE_BASE_URL: "https://example.atlassian.net/wiki",
        CONFLUENCE_CLOUD_EMAIL: "wiki@example.com", CONFLUENCE_CLOUD_API_TOKEN: "placeholder-wiki",
      } : {
        JIRA_BASE_URL: "https://jira.example.com",
        CONFLUENCE_BASE_URL: "https://wiki.example.com/confluence",
      }),
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let responsive = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(`${baseUrl}/healthz`);
        if (response.ok) {
          assert.deepEqual(await response.json(), { status: "ok" });
          responsive = true;
          break;
        }
      } catch (error) {
        if (!(error instanceof TypeError && error.message === "fetch failed")) throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(responsive, `HTTP server did not become responsive: ${stderr}`);
    for (const token of [undefined, "wrong-token"]) {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { "X-MCP-Access-Token": token } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(response.status, 401);
    }
    const requestHeaders: Record<string, string>[] = deployment === "cloud" ? [
      { "X-Atlassian-Credentials": "http@example.com,placeholder-http-cloud-token",
        "X-Confluence-Credentials": "wiki@example.com,placeholder-wiki" },
      { "X-Jira-Cloud-Email": "http@example.com", "X-Jira-Cloud-Api-Token": "placeholder-http-cloud-token" },
      { "X-Jira-Deployment": "cloud",
        "X-Jira-Cloud-Email": "http@example.com", "X-Jira-Cloud-Api-Token": "placeholder-http-cloud-token",
        "X-Confluence-Deployment": "cloud",
        "X-Confluence-Cloud-Email": "wiki@example.com", "X-Confluence-Cloud-Api-Token": "placeholder-wiki" },
    ] : [
      { "X-Jira-Pat": "placeholder-alice", "X-Confluence-Pat": "placeholder-alice-wiki" },
      { "X-Jira-Pat": "placeholder-bob", "X-Confluence-Pat": "placeholder-bob-wiki",
        "X-Jira-Deployment": "datacenter", "X-Confluence-Deployment": "datacenter" },
    ];
    for (const headers of requestHeaders) {
      const client = new Client({ name: "http-config-test", version: "1" });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
          requestInit: { headers: { ...headers, "X-MCP-Access-Token": httpAccessToken } },
        }));
        const { tools } = await client.listTools();
        assert.ok(tools.some((tool) => tool.name === "create_issue"));
        assert.equal(tools.filter((tool) => tool.name.startsWith("confluence_")).length, 8);
      } finally {
        await client.close();
      }
    }
    const rejected = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MCP-Access-Token": httpAccessToken,
        ...(deployment === "cloud" ? { "X-Jira-Pat": "invalid-cloud-secret" }
          : { "X-Jira-Cloud-Api-Token": "invalid-cloud-secret" }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(rejected.status, 400);
    const rejection = await rejected.text();
    assert.match(rejection, /no longer supported|Cloud credential headers/);
    assert.ok(!rejection.includes("invalid-cloud-secret"));
    const malformed = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MCP-Access-Token": httpAccessToken, "X-Atlassian-Credentials": "invalid-combined-secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(malformed.status, 400);
    assert.ok(!(await malformed.text()).includes("invalid-combined-secret"));
    assert.ok(!stderr.includes("invalid-combined-secret"));
    for (const header of ["X-Jira-Base-Url", "X-Confluence-Base-Url"]) {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-MCP-Access-Token": httpAccessToken,
          "X-Atlassian-Credentials": "http@example.com,placeholder-http-cloud-token",
          [header]: "https://attacker.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Base URL overrides are not allowed/);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
});
}
