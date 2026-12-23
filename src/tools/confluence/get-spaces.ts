import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../../confluence-client.js";
import { jsonResult, errorResult } from "../tool-helpers.js";

export function registerConfluenceGetSpacesTool(
  server: McpServer,
  client: ConfluenceClient,
): void {
  server.registerTool(
    "confluence_get_spaces",
    {
      title: "Confluence: Get Spaces",
      description:
        "Lists visible Confluence spaces using Cloud v2 cursor pagination or Data Center REST v1 offset pagination, up to the requested limit (Data Center safety maximum 10,000).",
      inputSchema: {
        limit: z
          .number()
          .int()
          .positive()
          .max(200)
          .optional()
          .describe("Max spaces to return (default 25)"),
      },
    },
    async ({ limit }) => {
      try {
        const result = await client.getSpaces(limit ?? 25);
        const spaces = result.results.map((s) => ({
          key: s.key,
          name: s.name,
          type: s.type,
          webui: s._links?.webui ?? null,
        }));
        return jsonResult({ total: result.size ?? spaces.length, spaces });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
