# Jira and Confluence MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server connecting
**Jira Cloud or Data Center** and optionally **Confluence Cloud or Data Center** to MCP-compatible clients.
Built with TypeScript, the official MCP SDK, Axios, and Zod.

Cloud remains the default. Select `JIRA_DEPLOYMENT=datacenter` and/or
`CONFLUENCE_DEPLOYMENT=datacenter` explicitly for on-premises deployments.
Cloud uses email/API-token Basic authentication; Data Center uses PATs or
username/password Basic authentication. Jira credentials are reused for
Confluence only with an explicit opt-in and matching deployment types.

## Features

- 22 Jira tools for identity, search, bulk retrieval/creation/updates, comments,
  attachments, labels, transitions, projects, links, field metadata, and turning
  requirements into backlog items.
- Confluence page retrieval and CQL search are always discoverable, with explicit
  configuration errors until connected. Six additional existing tools for identity,
  spaces, title lookup, footer comments, and page creation/update require configuration.
- Jira REST v3, enhanced JQL search, ADF rich text, and `accountId` identities.
- Confluence v2 pages/spaces/footer comments and v1 identity/CQL APIs.
- Data Center Jira REST v2 with offset search, wiki text and username/key identities;
  Confluence REST v1 content/spaces, CQL, comments and page writes.
- Bounded pagination and rate-limit retries, normalized errors, credential
  redaction, and logging to stderr.
- Stdio and stateless Streamable HTTP transports.

## Setup

Requires Node.js >= 18 and a Jira account with the permissions (and, for Cloud,
token scopes) required by the tools you use.

### Run a release without cloning

Download and extract `jira-mcp-1.0.2.zip` from the
[v1.0.2 release](https://github.com/ccampora/jira-mcp/releases/tag/v1.0.2).
The archive includes the compiled server and production dependencies. Configure
`JIRA_BASE_URL`, `JIRA_CLOUD_EMAIL`, and `JIRA_CLOUD_API_TOKEN` through your
host's approved secret mechanism, then run `node dist/server.js` from the
extracted directory. The default transport is stdio. Never commit credentials.

The published v1.0.2 archive is Cloud-only. For restored Data Center support,
build this source revision; do not use that older archive.

### Build from source

```powershell
npm install
Copy-Item .env.example .env
# Edit .env with your deployment type, URL and credentials.
npm run build
npm start
```

For local iteration, use `npm run dev`. Run the automated tests with `npm test`.
`npm run smoke-test` uses real configured credentials for read-only API calls.

### Deploy to Azure App Service

Use [scripts/deploy-webapp.ps1](scripts/deploy-webapp.ps1) to package the server
and deploy it to an existing Linux App Service plan (B1 or higher). The script
accepts your Azure resource names and Jira URL as parameters; it does not upload
your local `.env` or store Atlassian credentials.

See the [Azure Web App deployment guide](docs/AZURE_WEBAPP_DEPLOYMENT.md) for
prerequisites, device-code login, deployment, updates, and verification. Then
follow the [Copilot Studio setup guide](docs/COPILOT_STUDIO_SETUP.md) to connect
the deployed `/mcp` endpoint.

## Jira Cloud Configuration

For an unscoped API token:

```dotenv
JIRA_BASE_URL=https://example.atlassian.net
JIRA_CLOUD_EMAIL=jira-mcp@example.com
JIRA_CLOUD_API_TOKEN=<api-token>
JIRA_TLS_REJECT_UNAUTHORIZED=true
```

For a scoped API token, use the site's Cloud ID:

```dotenv
JIRA_BASE_URL=https://api.atlassian.com/ex/jira/<cloudId>
```

Do not append `/rest/api/3`; the client appends it, including for attachments.
Tokens use Basic auth with email/token, not bearer PATs or account passwords.
HTTPS and certificate verification are mandatory. OAuth 2.0 (3LO) is not
implemented.

`JIRA_DEPLOYMENT` and `CONFLUENCE_DEPLOYMENT` default independently to `cloud`.
Set either to `datacenter` for the corresponding on-premises product.

## Data Center / on-premises configuration

```dotenv
JIRA_DEPLOYMENT=datacenter
JIRA_BASE_URL=https://jira.example.com/jira
JIRA_PAT=<personal-access-token>

# Optional Confluence Data Center (context paths are supported):
CONFLUENCE_DEPLOYMENT=datacenter
CONFLUENCE_BASE_URL=https://wiki.example.com/confluence
CONFLUENCE_PAT=<confluence-personal-access-token>
```

Remove Cloud email/token variables for products set to Data Center. Select
exactly one Jira authentication method: `JIRA_PAT`, `JIRA_PATS` (a nonempty JSON
array of PAT strings), or `JIRA_USERNAME` with `JIRA_PASSWORD`. Rotating PATs
are used round-robin; a 429 cools down the affected token while other tokens
remain available. Do not mix authentication methods or incomplete pairs.
Confluence accepts `CONFLUENCE_PAT` or a complete `CONFLUENCE_USERNAME` /
`CONFLUENCE_PASSWORD` pair.

To share credentials, omit Confluence credentials and set
`CONFLUENCE_USE_JIRA_CREDENTIALS=true`; both deployment selectors must match.
There is no implicit credential fallback. Mixed Cloud/Data Center connections
are supported with independent credentials.

HTTPS is required. Prefer trusting your internal CA via `NODE_EXTRA_CA_CERTS`.
`JIRA_TLS_REJECT_UNAUTHORIZED=false` is available only when all connected
products are Data Center; it disables certificate verification and should not
be used in production.

Jira uses REST v2, wiki-text descriptions/comments and username/key identities.
Search accepts `startAt`, returns an exact `total` and `isLast`, and collects
server-capped pages up to `maxResults`. Continue at `startAt + issues.length`.
Cloud-only `nextPageToken` is rejected in Data Center, and Cloud rejects
`startAt`. Projects use `GET /project`; comments are collected with bounded
offset pagination. Attachments, bulk operations, transitions, labels, links and
edit metadata use the selected Jira API version.

Use the existing stdio or authenticated HTTP transport. Base URLs and deployment
types are fixed server-side in HTTP mode. `X-Jira-Pat` and `X-Confluence-Pat`
can override the respective Data Center credentials per request, including a
configured rotating pool or Basic pair. Cloud credential headers are not
accepted for Data Center; PAT headers are not accepted for Cloud. The separate
`X-MCP-Access-Token` remains required.

The package/MCP identity remains `jira-cloud-mcp-server` for compatibility;
the executable remains `jira-mcp-server`. Xray `import_test_execution` is not
implemented in this build. Legacy end-of-life Jira/Confluence Server releases
are not certified; validate against the customer's Data Center versions before
deployment. Re-discover site-specific IDs rather than copying Cloud IDs.

See the [migration assessment](docs/JIRA_CLOUD_API_MIGRATION.md) for historical
API differences and operational migration considerations.

## Confluence Cloud Configuration

The Confluence connection is optional. `confluence_get_page` and
`confluence_search` are always advertised by MCP `tools/list`; without a
connection their calls return `isError: true` and name the missing configuration.
Set the URL and credentials below to connect (and expose the six other existing
tools), or use the shared-token option that follows:

```dotenv
CONFLUENCE_BASE_URL=https://example.atlassian.net/wiki
CONFLUENCE_CLOUD_EMAIL=wiki-mcp@example.com
CONFLUENCE_CLOUD_API_TOKEN=<api-token>
```

For scoped tokens, use
`https://api.atlassian.com/ex/confluence/<cloudId>/wiki` with Confluence scopes.
Keep `/wiki` in the base URL; do not append `/api/v2` or `/rest/api`.
By default, Confluence credentials must be explicit, even when intentionally
using the same account as Jira. A Jira-only scoped token cannot access Confluence.

### Reuse one Jira/Confluence token

If the Jira account/token is authorized for both products, set
`CONFLUENCE_USE_JIRA_CREDENTIALS=true` and omit **both**
`CONFLUENCE_CLOUD_EMAIL` and `CONFLUENCE_CLOUD_API_TOKEN`. Keep the Confluence
base URL explicit. For example, add these entries to the existing MCP server's
`env` object (keeping its existing Jira credentials):

```json
{
  "CONFLUENCE_USE_JIRA_CREDENTIALS": "true",
  "CONFLUENCE_BASE_URL": "https://example.atlassian.net/wiki"
}
```

Keep an existing working `JIRA_BASE_URL=https://example.atlassian.net` unchanged.
Credential reuse does not require the API gateway or a cloud ID. For scoped
tokens, use `https://api.atlassian.com/ex/jira/<cloudId>` for Jira and
`https://api.atlassian.com/ex/confluence/<cloudId>/wiki` for Confluence instead.
Find the site's `cloudId` at
`https://example.atlassian.net/_edge/tenant_info`; Jira and Confluence on the
same site share it. See [Atlassian's cloud ID instructions](https://support.atlassian.com/jira/kb/retrieve-my-atlassian-sites-cloud-id/).

This setting defaults to `false` and accepts only `true` or `false`. A complete
explicit Confluence credential pair always takes precedence; a partial or
invalid pair fails validation rather than mixing credentials or falling back.
There is no automatic access detection, credential probing, or destination
inference. HTTP callers cannot enable this flag through a request header.

In HTTP mode, reuse uses the **effective Jira credentials for that request**,
including `X-Atlassian-Credentials` or paired Jira credential-header overrides.
Explicit Confluence environment credentials or request overrides still take
precedence. To preserve each caller's identity when sharing a token, do not set
a shared Confluence credential pair on the server. With reuse disabled, existing
separate-credential behavior is unchanged.

Both clients reuse the same email/API-token authentication implementation.
The account needs Confluence product access and
permission to view the intended spaces/pages. Tokens must have the Confluence
read scopes for the APIs used: v2 pages, v2 spaces (page metadata), and v1
content/CQL search. See the [Confluence API scope reference](https://developer.atlassian.com/cloud/confluence/scopes-for-oauth-2-3LO-and-forge-apps/).
Jira success or a missing tool in a cached catalog is not proof of Confluence
authorization or denial.

Page retrieval supports `format: "view"` (readable, server-rendered HTML) and
`format: "storage"` (the default, raw XHTML), not Markdown or Jira ADF. Responses
include `id`, `title`, `version`, `format`, `body`, and an absolute browser `url`;
the existing relative `webui` field is preserved. If a gateway response omits
site URL metadata, `url` is explicitly `null`, never a fabricated gateway UI URL.

`confluence_search` accepts CQL and `limit` (default 25, maximum 100). It follows
cursor or offset pages within that limit, rejects repeated/unsafe continuations,
and returns page identities, titles, browser URLs and up to 500 characters of
text excerpt from rendered content. `total` is the number returned, not the
site-wide match count; `hasMore` indicates more results may exist. Unavailable
excerpts/URLs are `null`; results only include content visible to the account.
For pages only, include `type = page` in CQL. Neither read tool makes writes.
Existing create/update tools are unchanged; this is not a server-wide read-only mode.

Errors distinguish missing configuration, HTTP 401 authentication failures,
HTTP 403 forbidden access, and HTTP 404 missing or permission-hidden resources.
Partially supplied configuration fails validation explicitly at startup/request
loading. Legacy `CONFLUENCE_PAT` is unsupported; migrate it manually using the
Cloud settings above, never by copying a PAT into an API-token field.

For the existing write tools:
Before updating a page, fetch its current version and pass that version plus
one. Updates replace the full body; conflicts are surfaced without replaying
the write. Footer comments do not include inline comments. Author account IDs
may be returned instead of display names.

## Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `JIRA_BASE_URL` | Yes | HTTPS site URL or scoped-token API gateway URL |
| `JIRA_CLOUD_EMAIL` | Cloud | Atlassian account email |
| `JIRA_CLOUD_API_TOKEN` | Cloud | Atlassian API token |
| `JIRA_DEPLOYMENT` | No | `cloud` (default) or `datacenter` |
| `JIRA_PAT` / `JIRA_PATS` | Data Center alternative | Single PAT or nonempty JSON array; do not mix |
| `JIRA_USERNAME` / `JIRA_PASSWORD` | Data Center alternative | Complete Basic auth pair instead of PATs |
| `CONFLUENCE_BASE_URL` | With Confluence | HTTPS base URL; Cloud requires `/wiki` |
| `CONFLUENCE_CLOUD_EMAIL` | Cloud unless reusing Jira credentials | Explicit Confluence account email; supply with token |
| `CONFLUENCE_CLOUD_API_TOKEN` | Cloud unless reusing Jira credentials | Token with Confluence access; supply with email |
| `CONFLUENCE_PAT` | Data Center alternative | Explicit Confluence PAT |
| `CONFLUENCE_USERNAME` / `CONFLUENCE_PASSWORD` | Data Center alternative | Complete Basic auth pair |
| `CONFLUENCE_USE_JIRA_CREDENTIALS` | No | `true` to reuse effective Jira credentials when no explicit Confluence pair exists; default `false` |
| `CONFLUENCE_DEPLOYMENT` | No | `cloud` (default) or `datacenter` |
| `JIRA_TIMEOUT_MS` | No | Request timeout; default `15000` |
| `JIRA_TLS_REJECT_UNAUTHORIZED` | No | Default `true`; `false` permitted only for Data Center-only connections |
| `LOG_LEVEL` | No | `debug`, `info`, `warn`, or `error`; default `info` |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http` |
| `MCP_HTTP_ACCESS_TOKEN` | HTTP only | Required separate high-entropy base64url token, at least 43 characters |
| `PORT` | HTTP only | Listen port; default `8787` |

## HTTP Transport

```powershell
$env:MCP_TRANSPORT = "http"
$env:PORT = "8787"
node dist\server.js
```

Configure `MCP_HTTP_ACCESS_TOKEN` securely before starting HTTP mode. Generate a
fresh random token using `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
Send it in `X-MCP-Access-Token` on every `/mcp` request; missing, incorrect, or
duplicate headers return 401. The token grants access to the full server: store it
outside source control, rotate it when exposed, and use TLS and network restrictions.
The MCP endpoint is `http://localhost:8787/mcp`. `GET /healthz` returns
`200 {"status":"ok"}` without contacting Jira.

Callers can override connections on every MCP request:

| Header | Description |
| --- | --- |
| `X-Atlassian-Credentials` | Jira `email,api-token` in a single secret header; requires server-side `JIRA_BASE_URL` |
| `X-Confluence-Credentials` | Independent Confluence `email,api-token`; requires server-side `CONFLUENCE_BASE_URL` |
| `X-Jira-Cloud-Email` | Atlassian email; send with token header |
| `X-Jira-Cloud-Api-Token` | API token; send with email header |
| `X-Confluence-Cloud-Email` | Confluence email; send with token header |
| `X-Confluence-Cloud-Api-Token` | Confluence token; send with email header |
| `X-Jira-Deployment` / `X-Confluence-Deployment` | Optional; must match the server-side deployment |
| `X-Jira-Pat` / `X-Confluence-Pat` | Per-request PAT; Data Center only |

Jira and Confluence base URLs must be configured on the server. Requests containing
`X-Jira-Base-Url` or `X-Confluence-Base-Url` are rejected, regardless of credential
source. Missing credential overrides fall back to environment settings. Credential overrides must
be supplied as complete email/token pairs, even when environment credentials
exist. Without environment credentials, send the credential pair on every MCP
request, including initialization and tool discovery.

Page retrieval and search are always advertised. Other Confluence tools require
the server environment `CONFLUENCE_BASE_URL`; a header alone does not enable
them. HTTP mode can start without credentials for health probes; MCP requests
still require valid configuration. When Confluence is configured, supply its
credentials on every request or through its independent environment settings,
unless the server opts in to reusing effective Jira credentials.

### Copilot Studio: single-header API key

**Compatibility change:** the standard one-header Copilot Studio MCP wizard cannot
supply both the required `X-MCP-Access-Token` and `X-Atlassian-Credentials`.
Use an approved connector or gateway that securely supplies both headers, or
configure a server-side Jira identity and use the wizard for the MCP token.
Do not expose a server-side Jira identity to users who should not share it.

Follow the [Copilot Studio setup and authorization guide](docs/COPILOT_STUDIO_SETUP.md)
for step-by-step MCP onboarding, a manual custom connector definition,
connection identity, token handling, verification, and troubleshooting.

Configure the MCP tool with:

| Setting | Value |
| --- | --- |
| Server URL | `https://<your-host>/mcp` |
| Authentication | API key |
| Type | Header |
| Header name | `X-MCP-Access-Token` |
| Connection API-key value | The separate MCP server access token |

Set `JIRA_BASE_URL` on the server (use the Atlassian gateway URL for scoped
tokens). Jira email/token environment variables are not required only when
every request also supplies separate Atlassian credential headers through a
compatible connector. Use an Atlassian Cloud API token, not a Data Center PAT
or account password.

The value is split at the first comma; surrounding whitespace is trimmed.
The server constructs Basic authentication for Atlassian in request memory.
It does not persist the credential or require Key Vault, OAuth endpoints, or
refresh-token storage. Copilot Studio holds the secret in its connection.
Users must replace expired or revoked API tokens themselves.

Combined credentials take precedence over that product's environment
credentials. Malformed values, duplicate headers, and mixing combined and
separate credentials for the same product fail explicitly without fallback.
Base URL override headers for either product are always rejected; use
server-configured destinations.

`X-Atlassian-Credentials` configures Jira. By default Confluence credentials are
not inherited: use `X-Confluence-Credentials` separately, or explicit server-side
Confluence credentials. Alternatively, the server can set
`CONFLUENCE_USE_JIRA_CREDENTIALS=true` with a Confluence base URL and no explicit
Confluence pair to reuse that request's Jira identity. The token must have the
required access to both products. This does not remove the separate
`X-MCP-Access-Token` requirement or change the MCP wizard's one-header limitation.

Use end-user connections for individual Jira identity. A shared maker
connection executes as the credential owner. Test `get_current_user` to
confirm which account is used.

### Copilot Studio and endpoint authentication

The HTTP server requires the separate `X-MCP-Access-Token` on all MCP requests.
Cloud credential headers configure outbound Atlassian access and are not an
independent access control to MCP.

For production, place it behind an authenticated HTTPS gateway, restrict
upstream base URLs, and never log credential headers. Authenticate the
connector to that gateway separately from Jira/Confluence authentication.
An Entra token does not automatically become a Jira token or establish the
chatting user's Jira identity. Server-side credentials mean a shared Jira
identity; per-user access requires each user's downstream credentials or a
future Atlassian OAuth implementation.

The single-header option above supplies both downstream values without OAuth.
Configuring only `X-Jira-Cloud-Api-Token` still requires its separate email
header. These credentials are validated by Atlassian on a tool's API call,
not independently during MCP initialization or tool discovery. Use HTTPS,
redact all credential headers at gateways/APM systems, and never put them in
URLs or tool arguments. The MCP access token is independent of Jira credentials.

## Jira Tools

Cloud routes below are relative to `/rest/api/3`. Data Center uses `/rest/api/2`,
`POST /search` instead of `/search/jql`, and `GET /project` instead of
`/project/search`.

| Tool | REST call | Description |
| --- | --- | --- |
| `get_current_user` | `GET /myself` | Current account identity |
| `server_info` | `GET /serverInfo` | Site information |
| `search_issues` | `POST /search/jql` | Enhanced JQL search |
| `execute_jql` | `POST /search/jql` | JQL with requested fields |
| `get_issue` | `GET /issue/{key}` | Issue details and readable rich text |
| `get_issues_bulk` | `POST /search/jql` | Key-in query with pagination |
| `create_issue` | `POST /issue` | Create an issue |
| `create_issues_bulk` | `POST /issue/bulk` | Create in batches of up to 50 |
| `add_comment` | `POST /issue/{key}/comment` | Add a comment |
| `add_attachment` | `POST /issue/{key}/attachments` | Upload a base64 file as multipart |
| `add_issue_labels` | `PUT /issue/{key}` | Add labels without removing existing ones |
| `update_issue` | `PUT /issue/{key}` | Combined field and label updates |
| `update_issues_bulk` | `PUT /issue/{key}` per item | Updates with bounded concurrency |
| `transition_issue` | `POST /issue/{key}/transitions` | Move through a workflow |
| `get_projects` | `GET /project/search` | Paginated visible projects |
| `get_transitions` | `GET /issue/{key}/transitions` | Available transitions |
| `get_issue_comments` | `GET /issue/{key}/comment` | Paginated comments |
| `get_issue_remote_links` | `GET /issue/{key}/remotelink` | Linked pages and web links |
| `get_issue_link_types` | `GET /issueLinkType` | Link types and direction wording |
| `get_issue_edit_meta` | `GET /issue/{key}/editmeta` | Editable field schemas and options |
| `create_issue_link` | `POST /issueLink` | Link two issues |
| `create_jira_story_from_requirements` | `POST /issue/bulk` | Parse notes into backlog items |

### Rich text, pagination, and retries

- String descriptions/comments are converted to ADF. Generic updates also
  convert `environment` and textarea custom fields identified by edit metadata.
  Supplied ADF and null values are preserved. Use `{ "accountId": "..." }` for
  user fields.
- `get_issue` and `get_issue_comments` return readable text plus raw
  `descriptionAdf`/`bodyAdf`. Search/bulk results retain raw ADF.
- Search follows page-size caps up to `maxResults` (default 50; maximum 1000).
  There is no exact `total`: use `isLast` and `nextPageToken`, keeping JQL and
  fields unchanged for continuation.
- Project/comment lists have safety limits of 10000 items and 1000 requests.
  Exceeding a limit fails explicitly, rather than returning incomplete success.
- 429 retries honor `Retry-After`, or exponential backoff with jitter, up to
  five retries with the same credential. Network/5xx failures are not replayed.
  Cooldown is client-local, not shared globally across HTTP requests.

### Option-backed custom fields

Creation and update tools accept `customFieldOptions`. Discover actual field
and option IDs with edit metadata rather than guessing:

```json
{
  "issueKey": "ABC-123",
  "customFieldOptions": [
    { "fieldKey": "customfield_12402", "optionId": "22300" }
  ]
}
```

For bulk operations, include this structure on the appropriate item in
`issues` or `updates`.

### Requirements to backlog

`create_jira_story_from_requirements` accepts raw `notes` or an `items` array
with `{ type, summary, description?, acceptanceCriteria? }`. Explicit items take
precedence. Parsing recognizes `Story:`, `Task:`, `Bug:`, user-story wording,
and bullet/numbered lists. Set `dryRun: true` to preview before creating.
Partial creation failures are reported separately from successes.

## Confluence Tools

Routes below assume a site base URL ending in `/wiki`.

| Tool | REST call |
| --- | --- |
| `confluence_get_current_user` | `GET /wiki/rest/api/user/current` |
| `confluence_get_spaces` | `GET /wiki/api/v2/spaces` |
| `confluence_search` | `GET /wiki/rest/api/content/search` |
| `confluence_get_page` | `GET /wiki/api/v2/pages/{id}` |
| `confluence_get_page_by_title` | Resolve space ID, then `GET /wiki/api/v2/pages` |
| `confluence_get_page_comments` | `GET /wiki/api/v2/pages/{id}/footer-comments` |
| `confluence_create_page` | `POST /wiki/api/v2/pages` |
| `confluence_update_page` | `PUT /wiki/api/v2/pages/{id}` |

Linked Confluence pages are not Jira issue fields. Call
`get_issue_remote_links`, then pass the numeric page ID or the full
`/wiki/spaces/<key>/pages/<pageId>/...` or `viewpage.action?pageId=...` URL
as `pageId` to `confluence_get_page`. URLs are only parsed for IDs; requests
always target the configured Confluence site, so use links for that site.
Short `/x/...` links without IDs must be resolved through CQL search.
Use `format: "view"` for rendered HTML or `"storage"` for storage-format XHTML.

### Discover tools after building or changing configuration

1. Run `npm run build` in the server checkout. The transport tests
   (`node --import tsx --test test\transports.test.ts`) also compile and launch
   the **built** server, initialize MCP, and call `tools/list`, verifying both
   read-tool names with and without Confluence configuration.
2. Ensure the existing connection launches this checkout's `dist\server.js`
   (not an older release or another installed copy). Provide configuration
   through your approved secret mechanism; this project does not edit MCP
   connection settings automatically. Dotenv reads from the process working
   directory, which may differ from the checkout when launched by a host.
3. In the intended VS Code Copilot session, open the Command Palette
   (`Ctrl+Shift+P`), run **MCP: List Servers**, and select this Jira server.
   Choose **Stop Server**, then select it again and choose **Start Server**.
   Copilot runtime servers require stop/start; **Restart Server** can affect
   only an editor-managed connection. Check that the selected entry belongs to
   the intended session/harness.
4. Open the chat tool picker and enable `confluence_get_page` and
   `confluence_search` if tool filtering is in use. Start a **new chat/session**
   to discard an existing session's cached tool catalog. If still stale, run
   **Developer: Reload Window**, reopen the server controls, and start it again.
5. For HTTP, first rebuild/deploy and restart the actual hosted server process,
   then stop/start the client connection and open a new chat. A local build
   cannot change an already-deployed endpoint.

See [VS Code MCP server controls](https://code.visualstudio.com/docs/agents/run/manage-mcp-servers).
Tool discovery is not an authentication smoke test. Against an already-approved
non-production connection, call `confluence_search` with `cql: "type = page"`
and `limit: 1`, then retrieve a returned ID with `format: "view"` and `"storage"`.
Do not publish content or change credentials to perform this check.

## VS Code MCP Configuration

This example uses one unscoped token for Jira and Confluence on the same site.
For Jira only, omit both `CONFLUENCE_*` entries. For separate Confluence
credentials, omit the reuse flag and supply the explicit Confluence email/token
pair through your host's secret mechanism instead.

```json
{
  "servers": {
    "jira-cloud": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/dist/server.js"],
      "env": {
        "JIRA_BASE_URL": "https://example.atlassian.net",
        "JIRA_CLOUD_EMAIL": "jira-mcp@example.com",
        "JIRA_CLOUD_API_TOKEN": "${input:jiraCloudToken}",
        "CONFLUENCE_BASE_URL": "https://example.atlassian.net/wiki",
        "CONFLUENCE_USE_JIRA_CREDENTIALS": "true"
      }
    }
  },
  "inputs": [
    {
      "id": "jiraCloudToken",
      "type": "promptString",
      "description": "Jira Cloud API token",
      "password": true
    }
  ]
}
```

The executable `jira-mcp-server` can also be used after a global install.
Remove inherited legacy credentials, including those in `.env`.

## Error Handling

API errors preserve HTTP status and API details while redacting configured
credentials. MCP tool failures return `isError: true`. Configuration errors
name the invalid settings without including credential values.
