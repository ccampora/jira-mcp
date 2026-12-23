import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { jsonResult, errorResult } from "../tool-helpers.js";

export function registerConfluenceGetPageCommentsTool(
  server: McpServer,
  client: ConfluenceClient,
): void {
  server.registerTool(
    "confluence_get_page_comments",
    {
      title: "Confluence: Get Page Comments",
      description:
        "Returns page comments with bounded pagination: Cloud v2 footer comments (not inline comments), or Data Center REST v1 child comments. Authors use display names when available, otherwise Cloud accountId or Data Center username/userKey.",
      inputSchema: {
        pageId: z.string().min(1).describe("Numeric content/page ID, e.g. '123456'"),
      },
    },
    async ({ pageId }) => {
      try {
        const result = await client.getPageComments(pageId);
        const comments = result.results.map((c) => ({
          id: c.id,
          author: c.version?.by?.displayName ?? c.history?.createdBy?.displayName
            ?? c.version?.by?.accountId ?? c.history?.createdBy?.accountId
            ?? c.version?.by?.username ?? c.history?.createdBy?.username
            ?? c.version?.by?.userKey ?? c.history?.createdBy?.userKey ?? null,
          ...(c.version?.by?.accountId || c.history?.createdBy?.accountId
            ? { accountId: c.version?.by?.accountId ?? c.history?.createdBy?.accountId } : {}),
          ...(c.version?.by?.username || c.history?.createdBy?.username
            ? { username: c.version?.by?.username ?? c.history?.createdBy?.username } : {}),
          ...(c.version?.by?.userKey || c.history?.createdBy?.userKey
            ? { userKey: c.version?.by?.userKey ?? c.history?.createdBy?.userKey } : {}),
          created: c.version?.when ?? c.history?.createdDate ?? null,
          body: c.body?.storage?.value ?? null,
        }));
        return jsonResult({ total: result.size ?? comments.length, comments });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
