import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JiraClient } from "../jira-client.js";
import { jsonResult, errorResult } from "./tool-helpers.js";

export function registerExecuteJqlTool(server: McpServer, client: JiraClient): void {
  server.registerTool(
    "execute_jql",
    {
      title: "Execute Arbitrary JQL",
      description:
        "Runs arbitrary JQL and returns raw issue data for the requested fields. Cloud uses ADF and nextPageToken; Data Center uses wiki text and startAt offsets.",
      inputSchema: {
        jql: z.string().min(1).describe("JQL query string"),
        maxResults: z.number().int().positive().max(1000).optional().describe("Default 50"),
        nextPageToken: z.string().min(1).optional().describe("Cloud only: continuation token from a previous search with the same JQL"),
        startAt: z.number().int().nonnegative().optional().describe("Data Center only: offset (default 0)"),
        fields: z
          .array(z.string())
          .optional()
          .describe("Jira field names to return, e.g. ['summary','status','priority']"),
      },
    },
    async ({ jql, maxResults, fields, nextPageToken, startAt }) => {
      try {
        const result = await client.searchIssues({ jql, maxResults, fields, nextPageToken, startAt });
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
