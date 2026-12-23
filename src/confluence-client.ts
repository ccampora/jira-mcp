import axios, { AxiosInstance, AxiosError, isAxiosError } from "axios";
import https from "node:https";
import type { AuthLease, AuthProvider } from "./auth.js";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";
import type {
  ConfluenceUser,
  ConfluenceContent,
  ConfluenceContentArray,
  ConfluenceSpace,
  ConfluenceSpaceArray,
  ConfluenceErrorResponse,
} from "./confluence-types.js";

const CLOUD_ITEM_LIMIT = 10_000;
const CLOUD_PAGE_LIMIT = 1_000;
const CLOUD_PAGE_SIZE = 100;
const CLOUD_429_RETRIES = 3;
const CLOUD_MAX_RETRY_DELAY_MS = 5_000;
const DC_ITEM_LIMIT = 10_000;
const DC_PAGE_LIMIT = 1_000;
const DC_PAGE_SIZE = 100;
const DC_MAX_RETRY_WAIT_MS = 60_000;

/**
 * Error raised for any non-2xx response (or network failure) from the
 * Confluence REST API. Carries the HTTP status code and Confluence's own
 * error details (when available) so tools can surface actionable messages.
 */
export class ConfluenceApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly confluenceError?: ConfluenceErrorResponse,
  ) {
    super(message);
    this.name = "ConfluenceApiError";
  }
}

function extractConfluenceErrorMessage(
  error: AxiosError<ConfluenceErrorResponse>,
): string {
  const data = error.response?.data;
  const parts: string[] = [];
  if (typeof data?.message === "string") {
    parts.push(data.message);
  }
  const nested = data?.data?.errors;
  if (nested?.length) {
    for (const e of nested) {
      const t = e.message?.translation;
      if (t) parts.push(t);
    }
  }
  if (parts.length > 0) {
    return parts.join("; ");
  }
  return error.message;
}

export interface ConfluenceSearchInput {
  cql: string;
  limit?: number;
  expand?: string[];
}

export interface GetPageInput {
  pageId: string;
  expand?: string[];
}

export interface GetPageByTitleInput {
  spaceKey: string;
  title: string;
  expand?: string[];
}

export interface CreatePageInput {
  spaceKey: string;
  title: string;
  bodyStorage: string;
  parentId?: string;
}

export interface UpdatePageInput {
  pageId: string;
  title: string;
  bodyStorage: string;
  versionNumber: number;
  versionMessage?: string;
}

type JsonObject = Record<string, unknown>;
type V2Collection = {
  results: JsonObject[];
  hasMore: boolean;
  nextCursor?: string;
  nextLink?: string;
};

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordOrUndefined(value: unknown): JsonObject | undefined {
  return isRecord(value) ? value : undefined;
}

function apiError(message: string, statusCode = 200): ConfluenceApiError {
  return new ConfluenceApiError(message, statusCode);
}

function requireRecord(value: unknown, endpoint: string): JsonObject {
  if (!isRecord(value)) {
    throw apiError(`Invalid JSON object returned by Confluence Cloud ${endpoint}.`);
  }
  return value;
}

function requireResults(value: unknown, endpoint: string): JsonObject[] {
  const response = requireRecord(value, endpoint);
  if (!Array.isArray(response.results) || !response.results.every(isRecord)) {
    throw apiError(`Invalid results collection returned by Confluence Cloud ${endpoint}.`);
  }
  return response.results;
}

function rawLinks(value: unknown): ConfluenceContent["_links"] {
  const links = recordOrUndefined(value);
  if (!links) return undefined;
  return Object.fromEntries(
    Object.entries(links).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function normalizedUser(value: unknown): ConfluenceUser | undefined {
  const user = recordOrUndefined(value);
  if (!user) return undefined;
  return {
    type: stringValue(user.type),
    accountId: stringValue(user.accountId),
    accountType: stringValue(user.accountType),
    displayName: stringValue(user.displayName),
    publicName: stringValue(user.publicName),
    email: stringValue(user.email),
  };
}

function normalizedSpace(value: unknown): ConfluenceSpace | undefined {
  const space = recordOrUndefined(value);
  if (!space) return undefined;
  return {
    id: typeof space.id === "string" || typeof space.id === "number" ? space.id : undefined,
    key: stringValue(space.key),
    name: stringValue(space.name),
    type: stringValue(space.type),
    status: stringValue(space.status),
    _links: rawLinks(space._links),
  };
}

function normalizedDataCenterUser(value: unknown): ConfluenceUser | undefined {
  const raw = recordOrUndefined(value);
  const user = normalizedUser(raw);
  if (!raw || !user) return undefined;
  return {
    ...user,
    username: stringValue(raw.username),
    userKey: stringValue(raw.userKey),
    emailAddress: stringValue(raw.emailAddress),
    email: user.email ?? stringValue(raw.emailAddress),
  };
}

function requireCloudSpace(value: unknown, endpoint: string): ConfluenceSpace {
  const space = normalizedSpace(value);
  if (!space || space.id === undefined || !space.key) {
    throw apiError(`Invalid space returned by Confluence Cloud ${endpoint}.`);
  }
  return space;
}

function requireCloudPage(value: JsonObject, endpoint: string): ConfluenceContent {
  const id = stringValue(value.id);
  const title = stringValue(value.title);
  if (!id || !title) {
    throw apiError(`Invalid page returned by Confluence Cloud ${endpoint}.`);
  }
  return normalizedContent(value);
}

function normalizedBody(value: unknown, defaultFormat: "storage" | "view"): ConfluenceContent["body"] {
  const body = recordOrUndefined(value);
  if (!body) return undefined;

  const result: NonNullable<ConfluenceContent["body"]> = {};
  for (const representation of ["storage", "view"] as const) {
    const nested = recordOrUndefined(body[representation]);
    if (nested) {
      result[representation] = {
        value: stringValue(nested.value),
        representation: stringValue(nested.representation) ?? representation,
      };
    }
  }

  if (typeof body.value === "string") {
    result[defaultFormat] = {
      value: body.value,
      representation: stringValue(body.representation) ?? defaultFormat,
    };
  }
  return result;
}

function normalizedContent(
  value: JsonObject,
  defaultBodyFormat: "storage" | "view" = "storage",
  knownSpace?: ConfluenceSpace,
): ConfluenceContent {
  const version = recordOrUndefined(value.version);
  const history = recordOrUndefined(value.history);
  const versionAuthor = stringValue(version?.authorId);
  const contentAuthor = stringValue(value.authorId);
  const createdAt = stringValue(version?.createdAt) ?? stringValue(value.createdAt);
  const versionBy = normalizedUser(version?.by)
    ?? ((versionAuthor ?? contentAuthor) ? { accountId: versionAuthor ?? contentAuthor } : undefined);
  const historyAuthor = normalizedUser(history?.createdBy)
    ?? (contentAuthor ? { accountId: contentAuthor } : undefined);
  const rawSpace = normalizedSpace(value.space);
  const spaceId = value.spaceId;
  const space = rawSpace ?? knownSpace ?? (
    typeof spaceId === "string" || typeof spaceId === "number" ? { id: spaceId } : undefined
  );
  const rawVersionNumber = version?.number;
  const normalizedVersion = version || versionAuthor || contentAuthor || createdAt ? {
    number: numberValue(rawVersionNumber),
    when: stringValue(version?.when) ?? createdAt,
    createdAt,
    authorId: versionAuthor,
    by: versionBy,
    message: stringValue(version?.message),
  } : undefined;

  return {
    id: stringValue(value.id),
    type: stringValue(value.type) ?? (value.spaceId !== undefined ? "page" : undefined),
    status: stringValue(value.status),
    title: stringValue(value.title),
    space,
    version: normalizedVersion,
    body: normalizedBody(value.body, defaultBodyFormat),
    history: history || contentAuthor || createdAt ? {
      createdBy: historyAuthor,
      createdDate: stringValue(history?.createdDate) ?? createdAt,
    } : undefined,
    _links: rawLinks(value._links),
  };
}

function normalizedCollection(
  results: JsonObject[],
  response: JsonObject,
): ConfluenceContentArray {
  if (results.some((result) => !stringValue(result.id) || !stringValue(result.title))) {
    throw apiError("Invalid content result returned by Confluence Cloud content/search.");
  }
  const links = rawLinks(response._links);
  return {
    results: results.map((result) => normalizedContent(result)),
    start: numberValue(response.start),
    limit: numberValue(response.limit),
    size: results.length,
    _links: links ? { base: links.base, next: links.next } : undefined,
  };
}

function parseRetryAfter(value: unknown, maximumMs = CLOUD_MAX_RETRY_DELAY_MS): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value).trim();
  const seconds = Number(raw);
  if (raw && Number.isFinite(seconds)) {
    return Math.max(0, Math.min(maximumMs, seconds * 1_000));
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.min(maximumMs, timestamp - Date.now()));
}

/**
 * Thin, typed wrapper around the Confluence Cloud and Data Center REST APIs.
 * Cloud v2 serves pages, spaces and footer comments; v1 serves the current user
 * and CQL search.
 */
export class ConfluenceClient {
  private readonly baseUrl: string;
  private readonly cloudV1: AxiosInstance;
  private readonly cloudV2: AxiosInstance;
  private readonly sensitiveValues: readonly string[];
  private readonly dataCenter: boolean;
  private readonly authLeases = new WeakMap<object, AuthLease>();

  constructor(config: AppConfig, authProvider: AuthProvider) {
    if (!config.CONFLUENCE_BASE_URL) {
      throw new Error("ConfluenceClient requires CONFLUENCE_BASE_URL to be set");
    }

    this.sensitiveValues = [...authProvider.getSensitiveValues()].filter(Boolean);
    this.dataCenter = config.CONFLUENCE_DEPLOYMENT === "datacenter";

    const commonOptions = {
      timeout: config.JIRA_TIMEOUT_MS,
      headers: {
        Authorization: authProvider.getAuthHeader(),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      httpsAgent: new https.Agent({
        rejectUnauthorized: config.JIRA_TLS_REJECT_UNAUTHORIZED,
      }),
      validateStatus: (status: number) => status >= 200 && status < 300,
    };
    const baseUrl = config.CONFLUENCE_BASE_URL.replace(/\/+$/, "");
    this.baseUrl = baseUrl;

    this.cloudV1 = axios.create({
      ...commonOptions,
      baseURL: `${baseUrl}/rest/api`,
      ...(this.dataCenter ? { maxRedirects: 0 } : {}),
    });
    this.cloudV2 = axios.create({
      ...commonOptions,
      baseURL: `${baseUrl}/api/v2`,
    });
    for (const client of [this.cloudV1, this.cloudV2]) {
      client.interceptors.request.use((req) => {
        logger.debug(`-> ${req.method?.toUpperCase()} ${this.redact(req.url ?? "")}`);
        return req;
      });
    }
    if (this.dataCenter) {
      this.cloudV1.interceptors.request.use(async (req) => {
        const lease = await authProvider.acquireAuth();
        req.headers.set("Authorization", lease.header);
        this.authLeases.set(req, lease);
        return req;
      });
    }
  }

  private redact(text: string): string {
    return [...this.sensitiveValues]
      .sort((left, right) => right.length - left.length)
      .reduce((redacted, value) => redacted.split(value).join("[REDACTED]"), text);
  }

  private async cloudRequest<T>(fn: () => Promise<{ data: T }>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await fn();
        return data;
      } catch (err) {
        if (!isAxiosError(err)) throw err;
        const axiosErr = err as AxiosError<ConfluenceErrorResponse>;
        const message = this.redact(extractConfluenceErrorMessage(axiosErr));
        const responseData = axiosErr.response?.data;
        const safeData = this.redactUnknown(responseData) as ConfluenceErrorResponse | undefined;
        logger.error(`Confluence ${this.dataCenter ? "Data Center" : "Cloud"} API error: ${message}`, {
          status: axiosErr.response?.status,
          url: this.redact(axiosErr.config?.url ?? ""),
        });
        if (this.dataCenter && axiosErr.response?.status === 429) {
          const cooldown = parseRetryAfter(axiosErr.response.headers?.["retry-after"], Infinity);
          if (axiosErr.config) this.authLeases.get(axiosErr.config)?.markRateLimited(cooldown ?? 1_000);
          if (cooldown !== undefined && cooldown > DC_MAX_RETRY_WAIT_MS) {
            throw new ConfluenceApiError(
              `Confluence Data Center rate limited (HTTP 429). Retry-After exceeds the ${DC_MAX_RETRY_WAIT_MS}ms safety wait bound; no retry was attempted. ${message}`,
              429,
              safeData,
            );
          }
        }

        if (axiosErr.response?.status === 429 && attempt < CLOUD_429_RETRIES) {
          const retryAfter = parseRetryAfter(axiosErr.response.headers?.["retry-after"],
            this.dataCenter ? DC_MAX_RETRY_WAIT_MS : CLOUD_MAX_RETRY_DELAY_MS);
          const fallback = Math.random() * Math.min(1_000, 100 * 2 ** attempt);
          await new Promise((resolve) => setTimeout(resolve, retryAfter ?? fallback));
          continue;
        }

        const status = axiosErr.response?.status;
        const guidance = status === 401
          ? this.dataCenter
            ? "Confluence authentication failed (HTTP 401). Check CONFLUENCE_PAT or username and password (CONFLUENCE_USERNAME and CONFLUENCE_PASSWORD)."
            : "Confluence authentication failed (HTTP 401). Check the configured Confluence email and API token."
          : status === 403
            ? this.dataCenter
              ? "Confluence access forbidden (HTTP 403). Check Confluence access and space/page permissions for the configured PAT or user; Jira access does not imply Confluence access."
              : "Confluence access forbidden (HTTP 403). Check Confluence product access, token scopes and space/page permissions; Jira access does not imply Confluence access."
            : status === 404
              ? "Confluence resource not found (HTTP 404). The page may be missing or hidden by permissions."
              : `Confluence request failed${status ? ` (HTTP ${status})` : ""}.`;
        throw new ConfluenceApiError(`${guidance} ${message}`, status, safeData);
      }
    }
  }

  private redactUnknown(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (Array.isArray(value)) return value.map((entry) => this.redactUnknown(entry));
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, this.redactUnknown(entry)]),
    );
  }

  private getV1(): AxiosInstance {
    return this.cloudV1;
  }

  private getV2(): AxiosInstance {
    return this.cloudV2;
  }

  private dataCenterRecord(value: unknown, endpoint: string): JsonObject {
    if (!isRecord(value)) {
      throw apiError(`Invalid JSON object returned by Confluence Data Center ${endpoint}.`);
    }
    return value;
  }

  private dataCenterContent(value: unknown, endpoint: string, comment = false): ConfluenceContent {
    const raw = this.dataCenterRecord(value, endpoint);
    if (!stringValue(raw.id) || (!comment && !stringValue(raw.title))) {
      throw apiError(`Invalid content returned by Confluence Data Center ${endpoint}.`);
    }
    const content = normalizedContent(raw);
    const version = recordOrUndefined(raw.version);
    const history = recordOrUndefined(raw.history);
    if (content.version && version?.by) content.version.by = normalizedDataCenterUser(version.by);
    if (content.history && history?.createdBy) {
      content.history.createdBy = normalizedDataCenterUser(history.createdBy);
    }
    return content;
  }

  private dataCenterOffset(endpoint: string, nextLink: string): number {
    const expected = new URL(`${this.getV1().defaults.baseURL}/${endpoint}`);
    let candidate: URL;
    try {
      candidate = new URL(nextLink, expected);
    } catch {
      throw apiError(`Confluence Data Center ${endpoint} returned an invalid pagination link.`);
    }
    // Data Center may omit its context path in _links.next. Never request that
    // URL: only copy a validated offset into the original, fixed endpoint.
    if (
      candidate.origin !== expected.origin
      || (candidate.pathname !== expected.pathname && candidate.pathname !== `/rest/api/${endpoint}`)
      || candidate.username || candidate.password || candidate.hash
    ) {
      throw apiError(`Confluence Data Center ${endpoint} returned an unsafe pagination link.`);
    }
    const offsets = candidate.searchParams.getAll("start");
    const start = offsets[0];
    if (offsets.length !== 1 || !/^\d+$/.test(start) || !Number.isSafeInteger(Number(start))) {
      throw apiError(`Confluence Data Center ${endpoint} returned an invalid pagination offset.`);
    }
    return Number(start);
  }

  private async dataCenterCollection(
    endpoint: string,
    params: Record<string, string | number>,
    maximumItems: number,
    stopAtMaximum: boolean,
  ): Promise<{ results: JsonObject[]; base?: string; hasMore: boolean }> {
    const results: JsonObject[] = [];
    let start = 0;
    let base: string | undefined;
    for (let page = 0; page < DC_PAGE_LIMIT; page++) {
      const limit = Math.min(DC_PAGE_SIZE, maximumItems - results.length);
      const value = await this.cloudRequest(() => this.getV1().get<unknown>(endpoint, {
        params: { ...params, start, limit },
      }));
      const response = this.dataCenterRecord(value, endpoint);
      if (!Array.isArray(response.results) || !response.results.every(isRecord)) {
        throw apiError(`Invalid results collection returned by Confluence Data Center ${endpoint}.`);
      }
      const entries = response.results as JsonObject[];
      const links = recordOrUndefined(response._links);
      base ??= stringValue(links?.base);
      const nextLink = stringValue(links?.next);
      if (links?.next !== undefined && typeof links.next !== "string") {
        throw apiError(`Confluence Data Center ${endpoint} returned an invalid pagination link.`);
      }
      const nextStart = nextLink ? this.dataCenterOffset(endpoint, nextLink) : undefined;
      if (nextStart !== undefined && nextStart <= start) {
        throw apiError(`Confluence Data Center ${endpoint} returned a repeated or non-increasing pagination offset.`);
      }
      if (!stopAtMaximum && results.length + entries.length > maximumItems) {
        throw apiError(`Confluence Data Center ${endpoint} exceeded the ${DC_ITEM_LIMIT}-item safety limit.`);
      }
      results.push(...entries.slice(0, maximumItems - results.length));
      const hasMore = nextStart !== undefined;
      if (stopAtMaximum && results.length >= maximumItems) return { results, base, hasMore };
      if (!hasMore) return { results, base, hasMore: false };
      if (results.length >= maximumItems) {
        throw apiError(`Confluence Data Center ${endpoint} exceeded the ${DC_ITEM_LIMIT}-item safety limit.`);
      }
      start = nextStart;
    }
    throw apiError(`Confluence Data Center ${endpoint} exceeded the ${DC_PAGE_LIMIT}-page safety limit.`);
  }

  private async dataCenterContents(
    endpoint: string,
    params: Record<string, string | number>,
    maximumItems = DC_ITEM_LIMIT,
    stopAtMaximum = false,
    comment = false,
  ): Promise<ConfluenceContentArray> {
    const collection = await this.dataCenterCollection(endpoint, params, maximumItems, stopAtMaximum);
    return {
      results: collection.results.map((entry) => this.dataCenterContent(entry, endpoint, comment)),
      size: collection.results.length,
      hasMore: collection.hasMore,
      _links: { base: collection.base },
    };
  }

  private async getV2Collection(
    endpoint: string,
    params: Record<string, string | number>,
    maximumItems: number,
    stopAtMaximum: boolean,
  ): Promise<JsonObject[]> {
    const client = this.getV2();
    const results: JsonObject[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < CLOUD_PAGE_LIMIT; page++) {
      const pageSize = Math.min(CLOUD_PAGE_SIZE, maximumItems - results.length);
      if (pageSize <= 0) {
        throw apiError(`Confluence Cloud ${endpoint} exceeded the ${CLOUD_ITEM_LIMIT}-item safety limit.`);
      }
      const responseValue = await this.cloudRequest(() =>
        client.get<unknown>(endpoint, {
          params: { ...params, limit: pageSize, ...(cursor ? { cursor } : {}) },
        }),
      );
      const response = requireRecord(responseValue, endpoint);
      const pageResults = requireResults(responseValue, endpoint);
      if (results.length + pageResults.length > maximumItems) {
        if (!stopAtMaximum) {
          throw apiError(`Confluence Cloud ${endpoint} exceeded the ${CLOUD_ITEM_LIMIT}-item safety limit.`);
        }
      }
      results.push(...pageResults.slice(0, maximumItems - results.length));
      const meta = recordOrUndefined(response.meta);
      const nextLink = stringValue(recordOrUndefined(response._links)?.next);
      const hasMore = typeof meta?.hasMore === "boolean"
        ? meta.hasMore
        : Boolean(stringValue(meta?.cursor) || nextLink);
      if (stopAtMaximum && results.length >= maximumItems) return results;
      if (!hasMore) return results;
      if (results.length >= maximumItems) {
        throw apiError(`Confluence Cloud ${endpoint} exceeded the ${CLOUD_ITEM_LIMIT}-item safety limit.`);
      }

      const nextCursor = stringValue(meta?.cursor)
        ?? (nextLink ? this.extractV2Cursor(endpoint, nextLink) : undefined);
      if (!nextCursor) {
        throw apiError(`Confluence Cloud ${endpoint} indicated more results without a cursor.`);
      }
      if (seenCursors.has(nextCursor)) {
        throw apiError(`Confluence Cloud ${endpoint} returned a repeated cursor.`);
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    throw apiError(`Confluence Cloud ${endpoint} exceeded the ${CLOUD_PAGE_LIMIT}-page safety limit.`);
  }

  private extractV2Cursor(endpoint: string, nextLink: string): string | undefined {
    const expected = new URL(`${this.getV2().defaults.baseURL}/${endpoint.replace(/^\/+/, "")}`);
    let candidate: URL;
    try {
      candidate = new URL(nextLink, expected);
    } catch {
      throw apiError(`Confluence Cloud ${endpoint} returned an invalid pagination link.`);
    }
    if (
      candidate.origin !== expected.origin
      || candidate.pathname !== expected.pathname
      || candidate.username
      || candidate.password
      || candidate.hash
    ) {
      throw apiError(`Confluence Cloud ${endpoint} returned an unsafe pagination link.`);
    }
    return candidate.searchParams.get("cursor") ?? undefined;
  }

  private extractV1Continuation(endpoint: string, nextLink: string): { start?: number; cursor?: string } {
    const expected = new URL(`${this.getV1().defaults.baseURL}/${endpoint.replace(/^\/+/, "")}`);
    let candidate: URL;
    try {
      candidate = new URL(nextLink, expected);
    } catch {
      throw apiError(`Confluence Cloud ${endpoint} returned an invalid pagination link.`);
    }
    if (
      candidate.origin !== expected.origin
      || candidate.pathname !== expected.pathname
      || candidate.username
      || candidate.password
      || candidate.hash
    ) {
      throw apiError(`Confluence Cloud ${endpoint} returned an unsafe pagination link.`);
    }
    const cursor = candidate.searchParams.get("cursor");
    if (cursor) return { cursor };
    const start = candidate.searchParams.get("start");
    if (start === null || !/^\d+$/.test(start) || !Number.isSafeInteger(Number(start))) {
      throw apiError(`Confluence Cloud ${endpoint} returned an invalid pagination offset.`);
    }
    return { start: Number(start) };
  }

  getPageUrl(content: ConfluenceContent, collectionBase?: string): string | null {
    const webui = content._links?.webui;
    if (webui && URL.canParse(webui)) {
      const url = new URL(webui);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
        ? url.href : null;
    }
    const base = content._links?.base ?? collectionBase ?? this.baseUrl;
    const baseUrl = new URL(base);
    // Gateway API URLs are not browser page URLs; only use a site base supplied by Confluence.
    if (baseUrl.hostname === "api.atlassian.com") return null;
    if (webui) {
      if (this.dataCenter && !webui.startsWith("//")
        && webui.startsWith(`${baseUrl.pathname.replace(/\/+$/, "")}/`)) {
        return new URL(webui, baseUrl.origin).href;
      }
      return webui.startsWith("/wiki/")
        ? new URL(webui, baseUrl.origin).href
        : `${base.replace(/\/+$/, "")}/${webui.replace(/^\/+/, "")}`;
    }
    return content.id ? `${base.replace(/\/+$/, "")}/pages/viewpage.action?pageId=${encodeURIComponent(content.id)}` : null;
  }

  private async getCloudSpaceById(spaceId: string | number): Promise<ConfluenceSpace | undefined> {
    const endpoint = `spaces/${encodeURIComponent(String(spaceId))}`;
    const value = await this.cloudRequest(() => this.getV2().get<unknown>(endpoint));
    const response = requireRecord(value, endpoint);
    return requireCloudSpace(response, endpoint);
  }

  private async getCloudSpacesByKey(spaceKey: string): Promise<ConfluenceSpace[]> {
    const spaces = await this.getV2Collection("spaces", { keys: spaceKey }, CLOUD_ITEM_LIMIT, false);
    return spaces
      .map((space) => requireCloudSpace(space, "spaces"))
      .filter((space) => space.key?.toLocaleLowerCase() === spaceKey.toLocaleLowerCase());
  }

  private async createCloudPage(input: CreatePageInput): Promise<ConfluenceContent> {
    const spaces = await this.getCloudSpacesByKey(input.spaceKey);
    const space = spaces.find((entry) => entry.id !== undefined);
    if (space?.id === undefined || space.id === "") {
      throw new ConfluenceApiError(
        `Confluence Cloud space "${input.spaceKey}" was not found; the page was not created.`,
        404,
      );
    }
    const body = {
      spaceId: String(space.id),
      status: "current",
      title: input.title,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      body: { representation: "storage", value: input.bodyStorage },
    };
    const responseValue = await this.cloudRequest(() =>
      this.getV2().post<unknown>("pages", body),
    );
    const response = requireRecord(responseValue, "pages");
    const page = requireCloudPage(response, "pages");
    page.space = space;
    return page;
  }

  async getCurrentUser(): Promise<ConfluenceUser> {
    const value = await this.cloudRequest(() =>
      this.getV1().get<unknown>("/user/current"),
    );
    if (this.dataCenter) {
      const user = normalizedDataCenterUser(this.dataCenterRecord(value, "/user/current"));
      if (!user?.username && !user?.userKey && !user?.accountId && user?.type !== "anonymous") {
        throw apiError("Invalid current-user response returned by Confluence Data Center /user/current.");
      }
      return user;
    }
    const user = normalizedUser(requireRecord(value, "/user/current"));
    if (!user?.accountId) {
      throw apiError("Invalid current-user response returned by Confluence Cloud /user/current.");
    }
    return user;
  }

  async getPage(input: GetPageInput): Promise<ConfluenceContent> {
    if (this.dataCenter) {
      const endpoint = `content/${encodeURIComponent(input.pageId)}`;
      const expand = input.expand ?? ["body.storage", "version", "space", "history"];
      const value = await this.cloudRequest(() => this.getV1().get<unknown>(endpoint, {
        params: { expand: expand.join(",") },
      }));
      return this.dataCenterContent(value, endpoint);
    }
    const bodyFormat = input.expand?.some((part) => part === "body.view") ? "view" : "storage";
    const endpoint = `pages/${encodeURIComponent(input.pageId)}`;
    const value = await this.cloudRequest(() =>
      this.getV2().get<unknown>(endpoint, { params: { "body-format": bodyFormat } }),
    );
    const raw = requireRecord(value, endpoint);
    const content = requireCloudPage(raw, endpoint);
    content.body = normalizedBody(raw.body, bodyFormat);
    if (!content.space?.key && content.space?.id !== undefined) {
      content.space = await this.getCloudSpaceById(content.space.id);
    }
    return content;
  }

  async getPageByTitle(input: GetPageByTitleInput): Promise<ConfluenceContentArray> {
    if (this.dataCenter) {
      return this.dataCenterContents("content", {
        type: "page", spaceKey: input.spaceKey, title: input.title,
        expand: (input.expand ?? ["body.storage", "version", "space"]).join(","),
      });
    }
    const spaces = await this.getCloudSpacesByKey(input.spaceKey);
    const space = spaces.find((entry) => entry.id !== undefined);
    if (space?.id === undefined || space.id === "") return { results: [], size: 0 };
    const rawPages = await this.getV2Collection(
      "pages",
      { "space-id": String(space.id), title: input.title, "body-format": "storage" },
      CLOUD_ITEM_LIMIT,
      false,
    );
    return {
      results: rawPages.map((page) => {
        const normalized = requireCloudPage(page, "pages");
        normalized.body = normalizedBody(page.body, "storage");
        normalized.space = space;
        return normalized;
      }),
      size: rawPages.length,
    };
  }

  async createPage(input: CreatePageInput): Promise<ConfluenceContent> {
    if (this.dataCenter) {
      const value = await this.cloudRequest(() => this.getV1().post<unknown>("content", {
        type: "page",
        title: input.title,
        space: { key: input.spaceKey },
        ...(input.parentId ? { ancestors: [{ id: input.parentId }] } : {}),
        body: { storage: { value: input.bodyStorage, representation: "storage" } },
      }));
      return this.dataCenterContent(value, "content");
    }
    return this.createCloudPage(input);
  }

  async updatePage(input: UpdatePageInput): Promise<ConfluenceContent> {
    if (this.dataCenter) {
      const endpoint = `content/${encodeURIComponent(input.pageId)}`;
      const value = await this.cloudRequest(() => this.getV1().put<unknown>(endpoint, {
        type: "page",
        title: input.title,
        version: {
          number: input.versionNumber,
          ...(input.versionMessage ? { message: input.versionMessage } : {}),
        },
        body: { storage: { value: input.bodyStorage, representation: "storage" } },
      }));
      return this.dataCenterContent(value, endpoint);
    }
    const endpoint = `pages/${encodeURIComponent(input.pageId)}`;
    const responseValue = await this.cloudRequest(() =>
      this.getV2().put<unknown>(endpoint, {
        id: input.pageId,
        status: "current",
        title: input.title,
        body: { representation: "storage", value: input.bodyStorage },
        version: {
          number: input.versionNumber,
          ...(input.versionMessage ? { message: input.versionMessage } : {}),
        },
      }),
    );
    return requireCloudPage(requireRecord(responseValue, endpoint), endpoint);
  }

  async search(input: ConfluenceSearchInput): Promise<ConfluenceContentArray> {
    const requestedLimit = input.limit ?? 25;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
      throw new Error("Confluence search limit must be an integer between 1 and 100.");
    }
    if (this.dataCenter) {
      return this.dataCenterContents("content/search", {
        cql: input.cql, expand: (input.expand ?? ["space", "version"]).join(","),
      }, requestedLimit, true, true);
    }
    const expand = input.expand ?? ["space", "version"];
    const endpoint = "content/search";
    const collected: JsonObject[] = [];
    let continuation: { start?: number; cursor?: string } = { start: 0 };
    let lastResponse: JsonObject | undefined;
    let collectionBase: string | undefined;
    let hasMore = false;
    const visited = new Set<string>([JSON.stringify(continuation)]);

    for (let page = 0; page < CLOUD_PAGE_LIMIT && collected.length < requestedLimit; page++) {
      const pageLimit = Math.min(CLOUD_PAGE_SIZE, requestedLimit - collected.length);
      const value = await this.cloudRequest(() =>
        this.getV1().get<unknown>(endpoint, {
          params: { cql: input.cql, limit: pageLimit, ...continuation, expand: expand.join(",") },
        }),
      );
      const response = requireRecord(value, endpoint);
      const results = requireResults(value, endpoint);
      lastResponse = response;
      collectionBase ??= stringValue(recordOrUndefined(response._links)?.base);
      collected.push(...results.slice(0, requestedLimit - collected.length));
      const nextLink = stringValue(recordOrUndefined(response._links)?.next);
      hasMore = Boolean(nextLink) || (!continuation.cursor && results.length >= pageLimit);
      if (collected.length >= requestedLimit || !hasMore) break;
      const next = nextLink
        ? this.extractV1Continuation(endpoint, nextLink)
        : { start: (continuation.start ?? 0) + results.length };
      const key = JSON.stringify(next);
      if (visited.has(key)) {
        throw apiError(`Confluence Cloud ${endpoint} returned a repeated pagination offset or cursor.`);
      }
      visited.add(key);
      continuation = next;
    }
    if (collected.length < requestedLimit && visited.size >= CLOUD_PAGE_LIMIT) {
      throw apiError(`Confluence Cloud ${endpoint} exceeded the ${CLOUD_PAGE_LIMIT}-page safety limit.`);
    }
    const result = normalizedCollection(collected, lastResponse ?? { results: [] });
    result._links = { ...result._links, base: collectionBase };
    return { ...result, hasMore };
  }

  async getSpaces(limit = 25): Promise<ConfluenceSpaceArray> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("Confluence spaces limit must be a positive integer.");
    }
    if (this.dataCenter) {
      const collection = await this.dataCenterCollection("space", {}, Math.min(limit, DC_ITEM_LIMIT), true);
      const spaces = collection.results.map((entry) => {
        const space = normalizedSpace(entry);
        if (!space?.key) throw apiError("Invalid space returned by Confluence Data Center space.");
        return space;
      });
      return { results: spaces, size: spaces.length };
    }
    const results = await this.getV2Collection("spaces", {}, limit, true);
    const spaces = results.map((space) => requireCloudSpace(space, "spaces"));
    return { results: spaces, size: spaces.length };
  }

  async getPageComments(pageId: string): Promise<ConfluenceContentArray> {
    if (this.dataCenter) {
      return this.dataCenterContents(
        `content/${encodeURIComponent(pageId)}/child/comment`,
        { expand: "body.storage,version" },
        DC_ITEM_LIMIT, false, true,
      );
    }
    const endpoint = `pages/${encodeURIComponent(pageId)}/footer-comments`;
    const comments = await this.getV2Collection(
      endpoint,
      { "body-format": "storage" },
      CLOUD_ITEM_LIMIT,
      false,
    );
    return {
      results: comments.map((comment) => {
        if (!stringValue(comment.id)) {
          throw apiError(`Invalid comment returned by Confluence Cloud ${endpoint}.`);
        }
        return normalizedContent(comment);
      }),
      size: comments.length,
    };
  }
}
