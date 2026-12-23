import assert from "node:assert/strict";
import { test } from "node:test";
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BasicAuthProvider, type AuthProvider } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { ConfluenceApiError, ConfluenceClient } from "../src/confluence-client.js";
import { registerConfluenceTools } from "../src/tools/confluence/index.js";

const BASE = "https://wiki.example.com/confluence";
const SECRET = "placeholder-datacenter-secret";
const AUTHORIZATION = `Basic ${Buffer.from(`dc-user:${SECRET}`).toString("base64")}`;

function clientWithAdapter(
  handler: (request: InternalAxiosRequestConfig) => unknown | Promise<unknown>,
  baseUrl = BASE,
  authProvider: AuthProvider = new BasicAuthProvider("dc-user", SECRET),
): ConfluenceClient {
  const config = loadConfig({
    JIRA_BASE_URL: "https://jira.example.com",
    JIRA_CLOUD_EMAIL: "jira@example.com",
    JIRA_CLOUD_API_TOKEN: "placeholder-jira-token",
  });
  const previous = axios.defaults.adapter;
  const adapter: AxiosAdapter = async (request) => ({
    data: await handler(request),
    status: 200,
    statusText: "OK",
    headers: {},
    config: request,
  });
  axios.defaults.adapter = adapter;
  try {
    return new ConfluenceClient({
      ...config, CONFLUENCE_DEPLOYMENT: "datacenter", CONFLUENCE_BASE_URL: baseUrl,
    }, authProvider);
  } finally {
    axios.defaults.adapter = previous;
  }
}

function payload(request: InternalAxiosRequestConfig): Record<string, unknown> {
  return JSON.parse(request.data as string) as Record<string, unknown>;
}

test("Data Center routes all operations through REST v1 and preserves page metadata", async () => {
  for (const baseUrl of [BASE, "https://wiki.example.com"]) {
    const calls: string[] = [];
    const page = {
      id: "123", type: "page", title: "Page", space: { key: "ENG", name: "Engineering" },
      body: { storage: { value: "<p>Storage excerpt</p>", representation: "storage" } },
      version: { number: 7, by: { username: "editor", displayName: "Editor" }, when: "2026-01-01" },
      history: { createdBy: { userKey: "creator-key", displayName: "Creator" }, createdDate: "2025-01-01" },
      _links: { webui: "/display/ENG/Page", base: baseUrl },
    };
    const client = clientWithAdapter((request) => {
      assert.equal(request.baseURL, `${baseUrl}/rest/api`);
      assert.equal(request.headers.Authorization, AUTHORIZATION);
      assert.equal(request.maxRedirects, 0);
      calls.push(`${request.method} ${request.url}`);
      switch (`${request.method} ${request.url}`) {
        case "get /user/current":
          return { username: "dc-user", userKey: "dc-key", displayName: "DC User", emailAddress: "dc@example.com" };
        case "get space":
          return { results: [{ id: 1, key: "ENG", name: "Engineering" }] };
        case "get content/search":
          assert.equal(request.params.cql, "space = ENG");
          assert.equal(request.params.expand, "space,version");
          return { results: [page], _links: { base: baseUrl } };
        case "get content/123":
          assert.equal(request.params.expand, "body.storage,version,space,history");
          return page;
        case "get content":
          assert.equal(request.params.spaceKey, "ENG");
          assert.equal(request.params.title, "Page");
          assert.equal(request.params.type, "page");
          assert.equal(request.params.expand, "body.storage,version,space");
          return { results: [page] };
        case "get content/123/child/comment":
          assert.equal(request.params.expand, "body.storage,version");
          return { results: [{ id: "comment-1", type: "comment",
            body: page.body, version: page.version }] };
        case "post content":
          assert.deepEqual(payload(request), {
            type: "page", title: "New", space: { key: "ENG" },
            ancestors: [{ id: "parent-1" }],
            body: { storage: { value: "<p>New</p>", representation: "storage" } },
          });
          return { ...page, title: "New" };
        case "put content/123":
          assert.deepEqual(payload(request), {
            type: "page", title: "Updated", version: { number: 8, message: "Saved" },
            body: { storage: { value: "<p>Updated</p>", representation: "storage" } },
          });
          return { ...page, title: "Updated", version: { ...page.version, number: 8 } };
        default:
          assert.fail(`Unexpected operation ${request.method} ${request.url}`);
      }
    }, baseUrl);
    const user = await client.getCurrentUser();
    assert.equal(user.username, "dc-user");
    assert.equal(user.userKey, "dc-key");
    assert.equal(user.email, "dc@example.com");
    assert.equal((await client.getSpaces()).results[0].key, "ENG");
    const search = await client.search({ cql: "space = ENG" });
    assert.equal(search.results[0].body?.storage?.value, "<p>Storage excerpt</p>");
    assert.equal(client.getPageUrl(search.results[0], search._links?.base), `${baseUrl}/display/ENG/Page`);
    const content = await client.getPage({ pageId: "123" });
    assert.equal(content.version?.by?.username, "editor");
    assert.equal(content.history?.createdBy?.userKey, "creator-key");
    assert.equal(content.space?.key, "ENG");
    assert.equal(content.version?.when, "2026-01-01");
    assert.equal((await client.getPageByTitle({ spaceKey: "ENG", title: "Page" })).size, 1);
    const comments = await client.getPageComments("123");
    assert.equal(comments.results[0].id, "comment-1");
    assert.equal(comments.results[0].version?.by?.username, "editor");
    assert.equal((await client.createPage({
      spaceKey: "ENG", title: "New", bodyStorage: "<p>New</p>", parentId: "parent-1",
    })).title, "New");
    assert.equal((await client.updatePage({
      pageId: "123", title: "Updated", bodyStorage: "<p>Updated</p>",
      versionNumber: 8, versionMessage: "Saved",
    })).version?.number, 8);
    assert.equal(calls.length, 8);
    assert.equal(client.getPageUrl({ id: "123" }), `${baseUrl}/pages/viewpage.action?pageId=123`);
  }
});

test("Data Center honors custom expansions, encoded page IDs, and optional write fields", async () => {
  const client = clientWithAdapter((request) => {
    if (request.method === "get") {
      assert.equal(request.url, "content/a%2Fb%3Fid%3D1");
      assert.equal(request.params.expand, "body.view");
      return { id: "a/b?id=1", title: "Rendered", body: { view: { value: "<p>View</p>" } } };
    }
    const body = payload(request);
    assert.equal(body.ancestors, undefined);
    assert.equal((body.version as Record<string, unknown> | undefined)?.message, undefined);
    return { id: "123", title: "Page" };
  });
  assert.equal((await client.getPage({ pageId: "a/b?id=1", expand: ["body.view"] })).body?.view?.value, "<p>View</p>");
  await client.createPage({ spaceKey: "ENG", title: "Page", bodyStorage: "" });
  await client.updatePage({ pageId: "123", title: "Page", bodyStorage: "", versionNumber: 2 });
  assert.equal(client.getPageUrl({ _links: { webui: "/confluence/display/ENG/Page" } }),
    `${BASE}/display/ENG/Page`);
});

test("Data Center pagination copies only offsets into fixed routes and retains original filters", async () => {
  for (const endpoint of ["space", "content", "content/search", "content/123/child/comment"]) {
    const offsets: number[] = [];
    const client = clientWithAdapter((request) => {
      assert.equal(request.url, endpoint);
      assert.equal(request.baseURL, `${BASE}/rest/api`);
      assert.ok(request.params.limit <= 100);
      if (endpoint === "content/search") assert.equal(request.params.cql, "space = ENG");
      if (endpoint === "content") {
        assert.equal(request.params.spaceKey, "ENG");
        assert.equal(request.params.title, "Page");
      }
      offsets.push(request.params.start);
      const start = request.params.start as number;
      return {
        results: [{ id: String(start), key: `S${start}`, title: "Page" }],
        _links: start === 0
          ? { next: `/rest/api/${endpoint}?start=1&limit=999999&cql=attacker`, base: BASE }
          : start === 1
            ? { next: `${BASE}/rest/api/${endpoint}?start=2`, base: BASE }
            : { base: BASE },
      };
    });
    const result = endpoint === "space" ? await client.getSpaces(3)
      : endpoint === "content" ? await client.getPageByTitle({ spaceKey: "ENG", title: "Page" })
        : endpoint === "content/search" ? await client.search({ cql: "space = ENG", limit: 3 })
          : await client.getPageComments("123");
    assert.equal(result.size, 3);
    assert.deepEqual(offsets, [0, 1, 2]);
  }
});

test("Data Center rejects unsafe, malformed and non-increasing pagination continuations", async () => {
  for (const next of [
    "https://evil.example/rest/api/content/search?start=1",
    "//evil.example/rest/api/content/search?start=1",
    `${BASE}/rest/api/space?start=1`,
    `${BASE}/rest/api/content/search/extra?start=1`,
    "http://wiki.example.com/confluence/rest/api/content/search?start=1",
    "https://user:password@wiki.example.com/confluence/rest/api/content/search?start=1",
    "?start=1#fragment", "?start=-1", "?start=1.5", "?start=9007199254740992",
    "?start=1&start=2", "?cursor=unsupported", "?start=0",
  ]) {
    let requests = 0;
    const client = clientWithAdapter(() => {
      requests++;
      return { results: [{ id: "1", title: "Page" }], _links: { next } };
    });
    await assert.rejects(client.search({ cql: "type = page", limit: 1 }), ConfluenceApiError, next);
    assert.equal(requests, 1, next);
  }
  let requests = 0;
  const client = clientWithAdapter(() => ({
    results: [{ id: String(++requests), title: "Page" }], _links: { next: "?start=2" },
  }));
  await assert.rejects(client.getPageComments("123"), /non-increasing pagination offset/);
  assert.equal(requests, 2);
});

test("Data Center bounded collections reject excessive items and pages", async () => {
  let itemRequests = 0;
  const items = clientWithAdapter(() => {
    itemRequests++;
    return {
      results: Array.from({ length: 100 }, (_, index) => ({ id: `${itemRequests}-${index}` })),
      _links: { next: `?start=${itemRequests * 100}` },
    };
  });
  await assert.rejects(items.getPageComments("123"), /10000-item safety limit/);
  assert.equal(itemRequests, 100);

  let pageRequests = 0;
  const pages = clientWithAdapter(() => ({
    results: [], _links: { next: `?start=${++pageRequests}` },
  }));
  await assert.rejects(pages.getPageByTitle({ spaceKey: "ENG", title: "Page" }), /1000-page safety limit/);
  assert.equal(pageRequests, 1000);
});

test("Data Center truncates bounded search and spaces and validates response shapes", async () => {
  let requests = 0;
  const client = clientWithAdapter(() => {
    requests++;
    return {
      results: Array.from({ length: 4 }, (_, index) => ({ id: String(index), title: "Page", key: `S${index}` })),
      _links: { next: "?start=4" },
    };
  });
  assert.equal((await client.search({ cql: "type = page", limit: 2 })).size, 2);
  assert.equal((await client.getSpaces(2)).size, 2);
  assert.equal(requests, 2);
  for (const invalid of [0, -1, 1.5, 101]) {
    await assert.rejects(client.search({ cql: "", limit: invalid }), /integer between 1 and 100/);
  }
  await assert.rejects(client.getSpaces(0), /positive integer/);
  for (const response of [null, {}, { results: [null] }, { results: [], _links: { next: 7 } }]) {
    const malformed = clientWithAdapter(() => response);
    await assert.rejects(malformed.getPageComments("123"), ConfluenceApiError);
  }
  await assert.rejects(clientWithAdapter(() => ({ results: [{}] })).getSpaces(), /Invalid space/);
  await assert.rejects(clientWithAdapter(() => ({})).getCurrentUser(), /Invalid current-user/);
  await assert.rejects(clientWithAdapter(() => ({})).getPage({ pageId: "123" }), /Invalid content/);
});

test("Data Center errors retain status and redact provider credentials", async () => {
  const client = clientWithAdapter((request) => {
    throw new AxiosError("Unauthorized", "ERR_BAD_REQUEST", request, undefined, {
      status: 401, statusText: "Unauthorized", headers: {}, config: request,
      data: { message: `Rejected ${SECRET} ${AUTHORIZATION}`, reason: SECRET },
    });
  });

  await assert.rejects(client.getCurrentUser(), (error: unknown) => {
    assert.ok(error instanceof ConfluenceApiError);
    assert.equal(error.statusCode, 401);
    assert.match(error.message, /CONFLUENCE_PAT or username and password/);
    assert.ok(!error.message.includes(SECRET));
    assert.ok(!JSON.stringify(error.confluenceError).includes(SECRET));
    assert.ok(!error.message.includes(AUTHORIZATION));
    return true;
  });

});

test("Data Center rate limits mark the failed lease and reacquire auth for every retry", async () => {
  const headers: string[] = [];
  const cooldowns: [number, number][] = [];
  let leases = 0;
  const authProvider: AuthProvider = {
    scheme: "basic",
    getAuthHeader: () => AUTHORIZATION,
    getSensitiveValues: () => [SECRET, AUTHORIZATION],
    acquireAuth: async () => {
      const index = ++leases;
      return {
        header: `Basic leased-${index}`,
        markRateLimited: (delay) => { cooldowns.push([index, delay]); },
      };
    },
  };
  const client = clientWithAdapter((request) => {
    headers.push(String(request.headers.Authorization));
    if (headers.length === 1) {
      throw new AxiosError("Rate limited", "ERR_BAD_REQUEST", request, undefined, {
        status: 429, statusText: "Too Many Requests", headers: { "retry-after": "0" },
        config: request, data: { message: "Rate limited" },
      });
    }
    return { username: "dc-user" };
  }, BASE, authProvider);
  assert.equal((await client.getCurrentUser()).username, "dc-user");
  assert.deepEqual(headers, ["Basic leased-1", "Basic leased-2"]);
  assert.deepEqual(cooldowns, [[1, 0]]);
  assert.equal(leases, 2);

  const exhausted = clientWithAdapter((request) => {
    throw new AxiosError("Rate limited", "ERR_BAD_REQUEST", request, undefined, {
      status: 429, statusText: "Too Many Requests",
      headers: { "retry-after": leases === 6 ? "999999" : "0" },
      config: request, data: { message: "Rate limited" },
    });
  }, BASE, authProvider);
  await assert.rejects(exhausted.getCurrentUser(), (error: unknown) =>
    error instanceof ConfluenceApiError && error.statusCode === 429);
  assert.equal(leases, 6);
  assert.deepEqual(cooldowns.slice(1), [[3, 0], [4, 0], [5, 0], [6, 999_999_000]]);
});

test("Data Center refuses long Retry-After waits without shortening the lease cooldown", async () => {
  let requests = 0;
  const cooldowns: number[] = [];
  const authProvider: AuthProvider = {
    scheme: "basic",
    getAuthHeader: () => AUTHORIZATION,
    getSensitiveValues: () => [SECRET, AUTHORIZATION],
    acquireAuth: async () => ({
      header: AUTHORIZATION,
      markRateLimited: (delay) => { cooldowns.push(delay); },
    }),
  };
  const client = clientWithAdapter((request) => {
    requests++;
    throw new AxiosError("Rate limited", "ERR_BAD_REQUEST", request, undefined, {
      status: 429, statusText: "Too Many Requests", headers: { "retry-after": "120" },
      config: request, data: { message: "Rate limited" },
    });
  }, BASE, authProvider);
  await assert.rejects(client.getCurrentUser(), (error: unknown) =>
    error instanceof ConfluenceApiError && error.statusCode === 429
      && /Retry-After exceeds.*safety wait bound; no retry was attempted/.test(error.message));
  assert.equal(requests, 1);
  assert.deepEqual(cooldowns, [120_000]);
});

test("unconfigured Confluence read tools include Data Center credential guidance", async () => {
  const server = new McpServer({ name: "unconfigured-datacenter", version: "1" });
  registerConfluenceTools(server);
  const client = new Client({ name: "unconfigured-datacenter-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    for (const [name, args] of [
      ["confluence_get_page", { pageId: "123" }],
      ["confluence_search", { cql: "type = page" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content),
        /CONFLUENCE_DEPLOYMENT=datacenter.*CONFLUENCE_PAT.*CONFLUENCE_USERNAME.*CONFLUENCE_PASSWORD/);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("Data Center MCP tools expose server identities, browser URLs and search excerpts", async () => {
  const confluence = clientWithAdapter((request) => {
    if (request.url === "/user/current") {
      return { username: "dc-user", userKey: "dc-key", displayName: "DC User", emailAddress: "dc@example.com" };
    }
    if (request.url === "content/123/child/comment") {
      return { results: [{ id: "c1", type: "comment",
        version: { number: 1, when: "2026-01-01", by: { username: "editor", userKey: "editor-key" } },
        body: { storage: { value: "<p>Comment</p>" } } }] };
    }
    assert.equal(request.url, "content/search");
    assert.equal(request.params.expand, "space,version,body.view");
    return { results: [{ id: "c1", type: "comment", title: "", space: { key: "ENG" },
      body: { view: { value: "<p>Rendered <b>excerpt</b></p>" } },
      _links: { webui: "/confluence/pages/viewpage.action?pageId=123" } }],
    _links: { base: BASE } };
  });
  const server = new McpServer({ name: "confluence-datacenter-test", version: "1" });
  registerConfluenceTools(server, confluence);
  const client = new Client({ name: "wiki-datacenter-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    assert.equal((await client.listTools()).tools.length, 8);
    async function call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result));
      assert.ok(Array.isArray(result.content));
      return JSON.parse(String(result.content[0].text)) as Record<string, unknown>;
    }
    assert.deepEqual(await call("confluence_get_current_user"), {
      username: "dc-user", userKey: "dc-key", displayName: "DC User", email: "dc@example.com",
    });
    assert.deepEqual((await call("confluence_get_page_comments", { pageId: "123" })).comments, [{
      id: "c1", author: "editor", username: "editor", userKey: "editor-key",
      created: "2026-01-01", body: "<p>Comment</p>",
    }]);
    const search = await call("confluence_search", { cql: "type = comment" });
    assert.equal(search.hasMore, false);
    assert.deepEqual((search.results as Record<string, unknown>[]).map(({ url, excerpt }) => ({ url, excerpt })), [{
      url: `${BASE}/pages/viewpage.action?pageId=123`, excerpt: "Rendered excerpt",
    }]);
  } finally {
    await client.close();
    await server.close();
  }
});
