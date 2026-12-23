import type { AppConfig } from "./config.js";

export interface AuthProvider {
  readonly scheme: "basic" | "pat";
  getAuthHeader(): string;
  acquireAuth(): Promise<AuthLease>;
  getSensitiveValues(): readonly string[];
}

export interface AuthLease {
  readonly header: string;
  markRateLimited(retryAfterMs: number): void;
}

export class PatAuthProvider implements AuthProvider {
  readonly scheme = "pat" as const;

  constructor(private readonly token: string) {
    if (!token) throw new Error("PatAuthProvider requires a non-empty token");
  }

  getAuthHeader(): string {
    return `Bearer ${this.token}`;
  }

  async acquireAuth(): Promise<AuthLease> {
    return { header: this.getAuthHeader(), markRateLimited: () => undefined };
  }

  getSensitiveValues(): readonly string[] {
    return [this.token, this.getAuthHeader()];
  }
}

export class RotatingPatAuthProvider implements AuthProvider {
  readonly scheme = "pat" as const;
  private readonly cooldownUntil: number[];
  private nextIndex = 0;

  constructor(
    private readonly tokens: readonly string[],
    private readonly options: {
      now?: () => number;
      sleep?: (milliseconds: number) => Promise<void>;
    } = {},
  ) {
    if (!tokens.length || tokens.some((token) => !token)) {
      throw new Error("RotatingPatAuthProvider requires non-empty tokens");
    }
    this.cooldownUntil = tokens.map(() => 0);
  }

  getAuthHeader(): string {
    return `Bearer ${this.tokens[0]}`;
  }

  getSensitiveValues(): readonly string[] {
    return this.tokens.flatMap((token) => [token, `Bearer ${token}`]);
  }

  async acquireAuth(): Promise<AuthLease> {
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(ms, 2147483647))));
    while (true) {
      for (let offset = 0; offset < this.tokens.length; offset++) {
        const index = (this.nextIndex + offset) % this.tokens.length;
        if (this.cooldownUntil[index] <= now()) {
          this.nextIndex = (index + 1) % this.tokens.length;
          return {
            header: `Bearer ${this.tokens[index]}`,
            markRateLimited: (ms) => {
              this.cooldownUntil[index] = Math.max(this.cooldownUntil[index], now() + Math.max(0, ms));
            },
          };
        }
      }
      await sleep(Math.max(0, Math.min(...this.cooldownUntil) - now()));
    }
  }
}

export class BasicAuthProvider implements AuthProvider {
  readonly scheme = "basic" as const;

  constructor(
    private readonly email: string,
    private readonly apiToken: string,
  ) {
    if (!email || !apiToken) {
      throw new Error("BasicAuthProvider requires both an email and API token");
    }
  }

  getAuthHeader(): string {
    const encoded = Buffer.from(`${this.email}:${this.apiToken}`, "utf-8").toString("base64");
    return `Basic ${encoded}`;
  }

  async acquireAuth(): Promise<AuthLease> {
    return { header: this.getAuthHeader(), markRateLimited: () => undefined };
  }

  getSensitiveValues(): readonly string[] {
    const encoded = Buffer.from(`${this.email}:${this.apiToken}`, "utf-8").toString("base64");
    return [this.email, this.apiToken, encoded, `Basic ${encoded}`];
  }
}

export function createAuthProvider(config: AppConfig): AuthProvider {
  if (config.JIRA_DEPLOYMENT === "datacenter") {
    if (config.JIRA_PATS?.length) return new RotatingPatAuthProvider(config.JIRA_PATS);
    if (config.JIRA_PAT) return new PatAuthProvider(config.JIRA_PAT);
    if (config.JIRA_USERNAME && config.JIRA_PASSWORD) {
      return new BasicAuthProvider(config.JIRA_USERNAME, config.JIRA_PASSWORD);
    }
    throw new Error("Jira Data Center requires a PAT or username/password credentials.");
  }
  if (!config.JIRA_CLOUD_EMAIL || !config.JIRA_CLOUD_API_TOKEN) {
    throw new Error("Jira Cloud requires both JIRA_CLOUD_EMAIL and JIRA_CLOUD_API_TOKEN.");
  }
  return new BasicAuthProvider(config.JIRA_CLOUD_EMAIL, config.JIRA_CLOUD_API_TOKEN);
}

export function createConfluenceAuthProvider(config: AppConfig): AuthProvider {
  if (config.CONFLUENCE_DEPLOYMENT === "datacenter") {
    if (config.CONFLUENCE_PAT) return new PatAuthProvider(config.CONFLUENCE_PAT);
    if (config.CONFLUENCE_USERNAME !== undefined || config.CONFLUENCE_PASSWORD !== undefined) {
      if (!config.CONFLUENCE_USERNAME || !config.CONFLUENCE_PASSWORD) {
        throw new Error("Confluence Data Center requires username and password together.");
      }
      return new BasicAuthProvider(config.CONFLUENCE_USERNAME, config.CONFLUENCE_PASSWORD);
    }
    if (config.CONFLUENCE_USE_JIRA_CREDENTIALS && config.JIRA_DEPLOYMENT === "datacenter") {
      return createAuthProvider(config);
    }
    throw new Error("Confluence Data Center requires explicit credentials or same-deployment Jira credential reuse.");
  }
  if (config.CONFLUENCE_CLOUD_EMAIL !== undefined || config.CONFLUENCE_CLOUD_API_TOKEN !== undefined) {
    if (!config.CONFLUENCE_CLOUD_EMAIL || !config.CONFLUENCE_CLOUD_API_TOKEN) {
      throw new Error("Confluence Cloud requires CONFLUENCE_CLOUD_EMAIL and CONFLUENCE_CLOUD_API_TOKEN together.");
    }
    return new BasicAuthProvider(config.CONFLUENCE_CLOUD_EMAIL, config.CONFLUENCE_CLOUD_API_TOKEN);
  }
  if (config.CONFLUENCE_USE_JIRA_CREDENTIALS) {
    return createAuthProvider(config);
  }
  throw new Error("Confluence Cloud requires CONFLUENCE_CLOUD_EMAIL and CONFLUENCE_CLOUD_API_TOKEN, or opt in with CONFLUENCE_USE_JIRA_CREDENTIALS=true.");
}
