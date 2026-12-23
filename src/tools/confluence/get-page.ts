import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { jsonResult, errorResult } from "../tool-helpers.js";

const pageIdSchema = z.string().trim().min(1).transform((value, ctx) => {
  if (/^\d+$/.test(value)) return value;
  if (URL.canParse(value)) {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
      const id = url.searchParams.get("pageId")
        ?? url.pathname.match(/\/spaces\/[^/]+\/pages\/(\d+)(?:\/|$)/)?.[1];
      if (id && /^\d+$/.test(id)) return id;
    }
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: "Expected a numeric page ID or Confluence URL with pageId=... or /spaces/{space}/pages/{id}/...; use confluence_search for short links.",
  });
  return z.NEVER;
});

export function registerConfluenceGetPageTool(
  server: McpServer,
  client?: ConfluenceClient,
): void {
  server.registerTool(
    "confluence_get_page",
    {
      title: "Confluence: Get Page",
      annotations: { readOnlyHint: true },
      description:
        "Reads a Confluence Cloud or Data Center page by numeric ID or Jira remote-link URL, returning title, version, canonical URL and body. Use format 'view' for readable rendered HTML or 'storage' for raw XHTML. Requires independent Confluence configuration; supplied URLs are parsed, never fetched.",
      inputSchema: {
        pageId: pageIdSchema.describe("Numeric page ID or full URL containing ?pageId=123456 or /spaces/ENG/pages/123456/...; reads from the configured Confluence site"),
        format: z
          .enum(["storage", "view"])
          .optional()
          .describe(
            "Body representation to return: 'storage' (raw XHTML source, default) or 'view' (server-rendered HTML with macros resolved)",
          ),
      },
    },
    async ({ pageId, format }) => {
      try {
        if (!client) {
          throw new Error("Confluence is not configured. Set CONFLUENCE_BASE_URL and either CONFLUENCE_CLOUD_EMAIL with CONFLUENCE_CLOUD_API_TOKEN or CONFLUENCE_USE_JIRA_CREDENTIALS=true, then restart the MCP server. For Data Center, set CONFLUENCE_DEPLOYMENT=datacenter and CONFLUENCE_PAT or CONFLUENCE_USERNAME with CONFLUENCE_PASSWORD; Jira credential reuse requires matching deployment types.");
        }
        const rep = format ?? "storage";
        const expand = [`body.${rep}`, "version", "space", "history"];
        const page = await client.getPage({ pageId, expand });
        const body =
          rep === "view"
            ? page.body?.view?.value ?? null
            : page.body?.storage?.value ?? null;
        if (body === null || page.version?.number === undefined) {
          throw new Error(`Confluence page ${page.id} response is missing the requested ${rep} body or version.`);
        }
        return jsonResult({
          id: page.id,
          type: page.type,
          title: page.title,
          space: page.space?.key,
          version: page.version?.number,
          updated: page.version?.when,
          format: rep,
          body,
          url: client.getPageUrl(page),
          webui: page._links?.webui ?? null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
