import { z } from "zod";

const credential = z.string().trim().min(1).optional();
const patsSchema = z.string().optional().transform((raw, ctx): string[] | undefined => {
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "JIRA_PATS must be a nonempty JSON array of PAT strings." });
    return z.NEVER;
  }
  if (!Array.isArray(value) || !value.length
    || !value.every((token): token is string => typeof token === "string" && token.trim().length > 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "JIRA_PATS must be a nonempty JSON array of PAT strings." });
    return z.NEVER;
  }
  return value.map((token) => token.trim());
});

const envSchema = z.object({
  JIRA_DEPLOYMENT: z.enum(["cloud", "datacenter"]).default("cloud"),
  JIRA_BASE_URL: z.string().url("JIRA_BASE_URL must be a valid URL"),
  JIRA_CLOUD_EMAIL: z.string().email("JIRA_CLOUD_EMAIL must be a valid email address").optional(),
  JIRA_CLOUD_API_TOKEN: credential,
  JIRA_PAT: credential,
  JIRA_PATS: patsSchema,
  JIRA_USERNAME: credential,
  JIRA_PASSWORD: z.string().min(1).optional(),
  JIRA_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  JIRA_TLS_REJECT_UNAUTHORIZED: z.enum(["true", "false"]).default("true")
    .transform((value) => value === "true"),
  CONFLUENCE_DEPLOYMENT: z.enum(["cloud", "datacenter"]).default("cloud"),
  CONFLUENCE_BASE_URL: z.string().url("CONFLUENCE_BASE_URL must be a valid URL").optional(),
  CONFLUENCE_USE_JIRA_CREDENTIALS: z.enum(["true", "false"]).default("false")
    .transform((value) => value === "true"),
  CONFLUENCE_CLOUD_EMAIL: z.string().email("CONFLUENCE_CLOUD_EMAIL must be a valid email address").optional(),
  CONFLUENCE_CLOUD_API_TOKEN: z.string().trim().min(1, "CONFLUENCE_CLOUD_API_TOKEN must not be empty").optional(),
  CONFLUENCE_PAT: credential,
  CONFLUENCE_USERNAME: credential,
  CONFLUENCE_PASSWORD: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
}).superRefine((data, ctx) => {
  const issue = (field: string, message: string): void => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
  };
  const confluenceConfigured = data.CONFLUENCE_BASE_URL !== undefined
    || data.CONFLUENCE_CLOUD_EMAIL !== undefined || data.CONFLUENCE_CLOUD_API_TOKEN !== undefined
    || data.CONFLUENCE_PAT !== undefined || data.CONFLUENCE_USERNAME !== undefined
    || data.CONFLUENCE_PASSWORD !== undefined || data.CONFLUENCE_USE_JIRA_CREDENTIALS;
  for (const product of ["JIRA", "CONFLUENCE"] as const) {
    const deployment = data[`${product}_DEPLOYMENT`];
    const email = data[`${product}_CLOUD_EMAIL`];
    const token = data[`${product}_CLOUD_API_TOKEN`];
    const pat = data[`${product}_PAT`];
    const username = data[`${product}_USERNAME`];
    const password = data[`${product}_PASSWORD`];
    const pats = product === "JIRA" ? data.JIRA_PATS : undefined;
    const reuse = product === "CONFLUENCE" && data.CONFLUENCE_USE_JIRA_CREDENTIALS;
    const enabled = product === "JIRA" || confluenceConfigured;
    if (deployment === "cloud") {
      if (pat !== undefined || pats !== undefined || username !== undefined || password !== undefined) {
        issue(`${product}_PAT`, `Data Center authentication is no longer supported in Cloud mode. Remove ${product}_PAT, ${product}_PATS, ${product}_USERNAME and ${product}_PASSWORD, or explicitly select datacenter.`);
      }
      if (enabled && !(reuse && email === undefined && token === undefined)) {
        if (!email) issue(`${product}_CLOUD_EMAIL`, `${product}_CLOUD_EMAIL is required for ${product} Cloud.`);
        if (!token) issue(`${product}_CLOUD_API_TOKEN`, `${product}_CLOUD_API_TOKEN is required for ${product} Cloud.`);
      }
    } else {
      if (email !== undefined || token !== undefined) {
        issue(`${product}_DEPLOYMENT`, `${product}_CLOUD credentials require cloud deployment.`);
      }
      if ((username !== undefined) !== (password !== undefined)) {
        issue(`${product}_USERNAME`, `${product}_USERNAME and ${product}_PASSWORD must be supplied together.`);
      }
      const methods = Number(pat !== undefined) + Number(pats !== undefined) + Number(username !== undefined);
      if (methods > 1) issue(`${product}_PAT`, `Supply only one ${product} Data Center authentication method.`);
      if (enabled && !reuse && methods === 0) {
        issue(`${product}_PAT`, `${product} Data Center requires a PAT or username/password credentials.`);
      }
    }
    const baseUrl = data[`${product}_BASE_URL`];
    if (baseUrl && URL.canParse(baseUrl)) {
      const url = new URL(baseUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        issue(`${product}_BASE_URL`, `${product}_BASE_URL must use HTTPS without embedded credentials, query, or fragment.`);
      }
    }
  }
  if (data.CONFLUENCE_USE_JIRA_CREDENTIALS && data.JIRA_DEPLOYMENT !== data.CONFLUENCE_DEPLOYMENT) {
    issue("CONFLUENCE_USE_JIRA_CREDENTIALS", "Credential reuse requires matching Jira and Confluence deployments.");
  }
  if (!data.JIRA_TLS_REJECT_UNAUTHORIZED
    && (data.JIRA_DEPLOYMENT === "cloud" || (confluenceConfigured && data.CONFLUENCE_DEPLOYMENT === "cloud"))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["JIRA_TLS_REJECT_UNAUTHORIZED"],
      message: "JIRA_TLS_REJECT_UNAUTHORIZED must be true for Jira and Confluence Cloud.",
    });
  }
  if (confluenceConfigured && !data.CONFLUENCE_BASE_URL) {
    issue("CONFLUENCE_BASE_URL", "CONFLUENCE_BASE_URL is required for Confluence.");
  }
  if (data.CONFLUENCE_DEPLOYMENT === "cloud" && data.CONFLUENCE_BASE_URL && URL.canParse(data.CONFLUENCE_BASE_URL)) {
    const url = new URL(data.CONFLUENCE_BASE_URL);
    if (url.protocol !== "https:" || !url.pathname.replace(/\/+$/, "").endsWith("/wiki")
      || url.search || url.hash || url.username || url.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CONFLUENCE_BASE_URL"],
        message: "Confluence Cloud requires an HTTPS base URL ending in /wiki, without query, fragment, or embedded credentials.",
      });
    }
  }
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(config)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid Jira MCP server configuration:\n${details}`);
  }
  parsed.data.JIRA_BASE_URL = parsed.data.JIRA_BASE_URL.replace(/\/+$/, "");
  if (parsed.data.CONFLUENCE_BASE_URL) {
    parsed.data.CONFLUENCE_BASE_URL = parsed.data.CONFLUENCE_BASE_URL.replace(/\/+$/, "");
  }
  return parsed.data;
}

export function isConfluenceEnabled(config: AppConfig): boolean {
  return !!config.CONFLUENCE_BASE_URL;
}
