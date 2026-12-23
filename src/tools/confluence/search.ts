import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { jsonResult, errorResult } from "../tool-helpers.js";

export function registerConfluenceSearchTool(
  server: McpServer,
  client?: ConfluenceClient,
): void {
  server.registerTool(
    "confluence_search",
    {
      title: "Confluence: Search (CQL)",
      annotations: { readOnlyHint: true },
      description:
        "Read-only Confluence Cloud or Data Center CQL search (not JQL), e.g. \"space = ENG AND type = page\". Returns identities, titles, canonical URLs and text excerpts, following bounded pagination up to limit (maximum 100). hasMore indicates incomplete results. Requires independent Confluence configuration.",
      inputSchema: {
        cql: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Confluence Query Language (CQL) expression, e.g. \"space = ENG AND type = page ORDER BY lastmodified DESC\"",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe("Max results to return (default 25)"),
      },
    },
    async ({ cql, limit }) => {
      try {
        if (!client) {
          throw new Error("Confluence is not configured. Set CONFLUENCE_BASE_URL and either CONFLUENCE_CLOUD_EMAIL with CONFLUENCE_CLOUD_API_TOKEN or CONFLUENCE_USE_JIRA_CREDENTIALS=true, then restart the MCP server. For Data Center, set CONFLUENCE_DEPLOYMENT=datacenter and CONFLUENCE_PAT or CONFLUENCE_USERNAME with CONFLUENCE_PASSWORD; Jira credential reuse requires matching deployment types.");
        }
        const result = await client.search({ cql, limit, expand: ["space", "version", "body.view"] });
        const items = result.results.map((c) => ({
          id: c.id,
          type: c.type,
          title: c.title,
          space: c.space?.key,
          version: c.version?.number,
          updated: c.version?.when,
          webui: c._links?.webui ?? null,
          url: client.getPageUrl(c, result._links?.base),
          excerpt: c.body?.view?.value === undefined ? null
            : c.body.view.value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500),
        }));
        return jsonResult({ total: result.size ?? items.length, hasMore: result.hasMore, results: items });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
