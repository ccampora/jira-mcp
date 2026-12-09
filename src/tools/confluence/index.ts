import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConfluenceClient } from "../../confluence-client.js";

import { registerConfluenceCurrentUserTool } from "./get-current-user.js";
import { registerConfluenceGetPageTool } from "./get-page.js";
import { registerConfluenceGetPageByTitleTool } from "./get-page-by-title.js";
import { registerConfluenceSearchTool } from "./search.js";
import { registerConfluenceGetSpacesTool } from "./get-spaces.js";
import { registerConfluenceGetPageCommentsTool } from "./get-page-comments.js";
import { registerConfluenceCreatePageTool } from "./create-page.js";
import { registerConfluenceUpdatePageTool } from "./update-page.js";

/**
 * Always advertises page retrieval and search. Other existing tools require a
 * configured connection.
 */
export function registerConfluenceTools(
  server: McpServer,
  client?: ConfluenceClient,
): void {
  registerConfluenceSearchTool(server, client);
  registerConfluenceGetPageTool(server, client);
  if (!client) return;
  registerConfluenceCurrentUserTool(server, client);
  registerConfluenceGetSpacesTool(server, client);
  registerConfluenceGetPageByTitleTool(server, client);
  registerConfluenceGetPageCommentsTool(server, client);
  registerConfluenceCreatePageTool(server, client);
  registerConfluenceUpdatePageTool(server, client);
}
