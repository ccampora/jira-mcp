import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { loadConfig, type AppConfig } from "./config.js";

const combinedCredentialsSchema = z.object({
  email: z.string().email(),
  token: z.string().min(1).regex(/^[^\s\x00-\x1f\x7f]+$/),
});

function combinedCredentials(
  req: IncomingMessage,
  name: string,
): { email: string; token: string } | undefined {
  const value = req.headers[name];
  if (value === undefined) return undefined;
  const occurrences = req.rawHeaders?.filter((_, index) =>
    index % 2 === 0 && req.rawHeaders[index].toLowerCase() === name).length ?? 1;
  if (Array.isArray(value) || occurrences !== 1) {
    throw new Error(`${name} must be supplied exactly once.`);
  }
  const separator = value.indexOf(",");
  const parsed = combinedCredentialsSchema.safeParse({
    email: separator < 0 ? "" : value.slice(0, separator).trim(),
    token: separator < 0 ? "" : value.slice(separator + 1).trim(),
  });
  if (!parsed.success) {
    throw new Error(`${name} must contain a valid email and nonempty API token separated by a comma.`);
  }
  return parsed.data;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  const occurrences = req.rawHeaders?.filter((_, index) =>
    index % 2 === 0 && req.rawHeaders[index].toLowerCase() === name).length ?? 1;
  if (Array.isArray(value) || (value !== undefined && occurrences !== 1)) {
    throw new Error(`${name} must be supplied exactly once.`);
  }
  return value;
}

export function loadRequestConfig(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): AppConfig {
  for (const product of ["jira", "confluence"]) {
    if (headerValue(req, `x-${product}-base-url`) !== undefined) {
      throw new Error("Base URL overrides are not allowed; configure server-side URLs.");
    }
  }
  const overrides: NodeJS.ProcessEnv = {};
  const jiraCredentials = combinedCredentials(req, "x-atlassian-credentials");
  const confluenceCredentials = combinedCredentials(req, "x-confluence-credentials");
  for (const product of ["jira", "confluence"]) {
    const prefix = product.toUpperCase();
    const deployment = env[`${prefix}_DEPLOYMENT`] ?? "cloud";
    const requestedDeployment = headerValue(req, `x-${product}-deployment`);
    if (requestedDeployment !== undefined && requestedDeployment !== deployment) {
      throw new Error(`${product} deployment is fixed server-side to ${deployment}.`);
    }
    const credentials = product === "jira" ? jiraCredentials : confluenceCredentials;
    const email = headerValue(req, `x-${product}-cloud-email`);
    const token = headerValue(req, `x-${product}-cloud-api-token`);
    const pat = headerValue(req, `x-${product}-pat`);
    if (pat !== undefined) {
      if (deployment !== "datacenter") {
        throw new Error(`x-${product}-pat is no longer supported in Cloud mode; supply Cloud email/API-token headers.`);
      }
      if (credentials || email !== undefined || token !== undefined) {
        throw new Error(`Supply either a ${product} PAT or Cloud credentials, not both.`);
      }
      if (!pat.trim() || /[\s\x00-\x1f\x7f]/.test(pat)) {
        throw new Error(`x-${product}-pat must contain a nonempty PAT without whitespace.`);
      }
      overrides[`${prefix}_PAT`] = pat;
      overrides[`${prefix}_USERNAME`] = undefined;
      overrides[`${prefix}_PASSWORD`] = undefined;
      if (product === "jira") overrides.JIRA_PATS = undefined;
    }
    if (deployment === "datacenter" && (credentials || email !== undefined || token !== undefined)) {
      throw new Error(`Cloud credential headers require ${product} cloud deployment.`);
    }
    if (credentials && (email !== undefined || token !== undefined)) {
      throw new Error(`Supply either combined credentials or separate ${product} credential headers, not both.`);
    }
    if (credentials && !env[`${product.toUpperCase()}_BASE_URL`]) {
      throw new Error(`${product.toUpperCase()}_BASE_URL must be configured server-side for combined credentials.`);
    }
    if ((email !== undefined) !== (token !== undefined)) {
      throw new Error(`X-${product}-Cloud-Email and X-${product}-Cloud-Api-Token must be supplied together`);
    }
    for (const suffix of ["cloud-email", "cloud-api-token"]) {
      const value = headerValue(req, `x-${product}-${suffix}`);
      if (value !== undefined) {
        overrides[`${product}-${suffix}`.replaceAll("-", "_").toUpperCase()] = value;
      }
    }
    if (credentials) {
      overrides[`${product.toUpperCase()}_CLOUD_EMAIL`] = credentials.email;
      overrides[`${product.toUpperCase()}_CLOUD_API_TOKEN`] = credentials.token;
    }
  }
  return loadConfig({ ...env, ...overrides });
}
