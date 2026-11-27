// src/core/config-loader.ts

import { parse as parseYaml } from "yaml";
import { isNotFoundError, pathExists as exists } from "../utils/fs-compat.ts";
import { dirname, isAbsolute } from "node:path";
import { createLogger } from "@utils/logger.ts";
import { applyEnvOverrides, getEnvironment } from "@utils/env.ts";
import { createTemplateEngine, renderTemplate } from "./template-renderer.ts";
import type { TemplateVariables } from "../types/template.ts";
import type {
  ChannelConfig,
  Config,
  DashboardConfig,
  DryRunConfig,
  GitBackupConfig,
  GitCredentialConfig,
  IdentityGroupConfig,
  IdleTimeoutConfig,
  MemoryMaintenanceConfig,
  MemoryRecallConfig,
  PlatformsConfig,
  RateLimitConfig,
  RemindersConfig,
  SandboxConfig,
  UserMCPServerConfig,
} from "../types/config.ts";
import { parseChannelId } from "../types/config.ts";
import { isSupportedAgentType, type MCPServerConfig } from "../acp/types.ts";
import { isValidPlatform, VALID_PLATFORMS } from "../types/events.ts";
import { ConfigError, ErrorCode } from "../types/errors.ts";
import { sanitizePathComponent } from "@utils/path-validator.ts";
import { DEFAULT_RECALL_CONFIG } from "./memory-recall/recall-config.ts";
import { DISCORD_WHITELIST_PATTERN } from "../platforms/discord/discord-config.ts";
import { MISSKEY_WHITELIST_PATTERN } from "../platforms/misskey/misskey-config.ts";
import {
  EMAIL_WHITELIST_PATTERN,
  normalizeEmailMailbox,
} from "../platforms/email/email-identity.ts";
import fsp from "node:fs/promises";

const logger = createLogger("ConfigLoader");
export { expandEnvVars };

/** Validate channel ID format */
const MISSKEY_TIMELINE_PATTERN = /^misskey\/timeline\/self$/;

function isValidChannelId(id: string): boolean {
  return (
    DISCORD_WHITELIST_PATTERN.test(id) ||
    MISSKEY_WHITELIST_PATTERN.test(id) ||
    EMAIL_WHITELIST_PATTERN.test(id) ||
    MISSKEY_TIMELINE_PATTERN.test(id)
  );
}

/** Recognized reasoning-effort tokens (the sentinel "default" means "do not configure"). */
export const KNOWN_REASONING_EFFORTS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "default",
] as const;

/**
 * Normalize a single reasoning-effort value (shared by global / per-rule / per-section fields
 * and the AGENT_REASONING_EFFORT env override).
 *
 * - `undefined` stays `undefined` (so the resolution chain can fall through).
 * - Non-strings are coerced to `"default"` with a warning.
 * - Trimmed + lowercased. Empty / whitespace-only becomes `"default"`.
 * - Known tokens are returned as-is; unknown non-empty tokens are preserved as
 *   passthrough with a warning.
 *
 * @param value The raw value (may be undefined)
 * @param fieldLabel A label used in warning logs (e.g. "agent.reasoningEffort")
 */
export function normalizeReasoningEffort(
  value: unknown,
  fieldLabel: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value !== "string") {
    logger.warn("{field} is not a string, treating as default", { field: fieldLabel, value });
    return "default";
  }

  const trimmed = value.trim();
  if (trimmed === "") return "default";

  const lowered = trimmed.toLowerCase();
  if ((KNOWN_REASONING_EFFORTS as readonly string[]).includes(lowered)) {
    return lowered;
  }

  // Preserve agent-specific tokens as passthrough, but warn so typos are visible.
  logger.warn("{field} has a non-standard reasoning effort value (passthrough)", {
    field: fieldLabel,
    value: trimmed,
  });
  return trimmed;
}

/**
 * Normalize a section's `reasoningEffort` field in place.
 * Deletes the field when omitted so the resolution chain can fall through.
 */
function normalizeSectionReasoningEffort(
  section: Record<string, unknown>,
  fieldLabel: string,
): void {
  const normalized = normalizeReasoningEffort(section.reasoningEffort, fieldLabel);
  if (normalized === undefined) {
    delete section.reasoningEffort;
  } else {
    section.reasoningEffort = normalized;
  }
}

/** Bounds and shape of one `memory.recall` key. */
interface RecallKeyRule {
  /** Lower bound; inclusive unless `exclusiveMin` is set. */
  min: number;
  /** Inclusive upper bound. */
  max?: number;
  /** Requires a whole number. */
  integer?: boolean;
  /** Makes the lower bound exclusive. */
  exclusiveMin?: boolean;
  /** Human-readable expectation, used in the error message. */
  expect: string;
}

/**
 * Validates one numeric `memory.recall` key and returns it. Unlike the looser
 * sections, which clamp out-of-range values with a warning, an invalid recall
 * key fails the whole load with a `ConfigError` (Memory Recall v2 design, §10).
 */
function requireRecallNumber(
  section: Record<string, unknown>,
  key: keyof MemoryRecallConfig,
  rule: RecallKeyRule,
): number {
  const value = section[key];
  const label = `memory.recall.${key}`;
  const inRange = typeof value === "number" &&
    Number.isFinite(value) &&
    (rule.exclusiveMin ? value > rule.min : value >= rule.min) &&
    (rule.max === undefined || value <= rule.max) &&
    (rule.integer !== true || Number.isInteger(value));

  if (!inRange) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `${label} must be ${rule.expect}`,
      { field: label, value },
    );
  }
  return value as number;
}

/**
 * Validates one boolean `memory.recall` key and returns it, with the same
 * fail-the-load rule as `requireRecallNumber`. A quoted `"yes"` is a string,
 * not a boolean, so it is rejected rather than coerced.
 */
function requireRecallBoolean(
  section: Record<string, unknown>,
  key: keyof MemoryRecallConfig,
): boolean {
  const value = section[key];
  if (typeof value !== "boolean") {
    const label = `memory.recall.${key}`;
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `${label} must be a boolean`,
      { field: label, value },
    );
  }
  return value;
}

/** Load and normalize channel configs from raw input */
function loadChannels(rawChannels: unknown[]): ChannelConfig[] {
  const channels: ChannelConfig[] = [];

  for (const raw of rawChannels) {
    if (typeof raw === "string") {
      let normalizedId = raw;
      if (raw.startsWith("email/account/")) {
        try {
          const addr = raw.slice("email/account/".length);
          const { userId } = normalizeEmailMailbox(addr);
          normalizedId = `email/account/${userId}`;
        } catch (err) {
          logger.warn("Invalid email address in channel ID, ignoring", {
            id: raw,
            error: String(err),
          });
          continue;
        }
      } else if (!isValidChannelId(raw)) {
        logger.warn("Invalid channel ID format, ignoring", { id: raw });
        continue;
      }
      channels.push({
        id: normalizedId,
        enabled: true,
        spontaneousPost: false,
        channelLurk: false,
        rateLimitBypass: false,
      });
    } else if (typeof raw === "object" && raw !== null) {
      const obj = raw as Record<string, unknown>;
      const rawId = String(obj.id ?? "");
      let normalizedId = rawId;
      if (rawId.startsWith("email/account/")) {
        try {
          const addr = rawId.slice("email/account/".length);
          const { userId } = normalizeEmailMailbox(addr);
          normalizedId = `email/account/${userId}`;
        } catch (err) {
          logger.warn("Invalid email address in channel ID, ignoring", {
            id: rawId,
            error: String(err),
          });
          continue;
        }
      } else if (!isValidChannelId(rawId)) {
        logger.warn("Invalid channel ID format, ignoring", { id: rawId });
        continue;
      }
      channels.push({
        id: normalizedId,
        enabled: obj.enabled !== false,
        spontaneousPost: obj.spontaneousPost === true,
        channelLurk: obj.channelLurk === true,
        rateLimitBypass: obj.rateLimitBypass === true,
        yolo: obj.yolo === true,
      });
    }
  }

  return channels;
}

/** Canonical email owner id form (`e_` + sha256 hex), accepted as-is. */
const IDENTITY_EMAIL_USER_ID_PATTERN = /^e_[0-9a-f]{64}$/;

/**
 * Error for an unusable identity account entry. The message and context carry
 * only the field path: the raw entry may be an email address and must never
 * appear in a log line or error message.
 */
function identityAccountError(field: string): ConfigError {
  return new ConfigError(
    ErrorCode.CONFIG_INVALID,
    `${field} is not a supported identity account`,
    { field },
  );
}

/**
 * Normalize one configured account entry to the canonical workspace key
 * `{platform}/{userId}` (identity-linked memory design, §3).
 */
function normalizeIdentityAccount(entry: string, field: string): string {
  const value = entry.trim();
  let platform: string;
  let rest: string;

  const parsed = parseChannelId(value);
  if (parsed !== null) {
    // Only `{platform}/account/{id}` may be linked; channels and timelines are not accounts.
    if (parsed.type !== "account") throw identityAccountError(field);
    platform = parsed.platform;
    rest = parsed.value;
  } else if (value.includes("@") && !value.includes("/")) {
    platform = "email";
    rest = value;
  } else if (value.startsWith("email/")) {
    platform = "email";
    rest = value.slice("email/".length);
  } else {
    const slash = value.indexOf("/");
    if (slash < 0) throw identityAccountError(field);
    platform = value.slice(0, slash);
    rest = value.slice(slash + 1);
  }

  if (!isValidPlatform(platform)) throw identityAccountError(field);

  let userId: string;
  if (platform === "email") {
    if (IDENTITY_EMAIL_USER_ID_PATTERN.test(rest)) {
      userId = rest;
    } else {
      try {
        userId = normalizeEmailMailbox(rest).userId;
      } catch {
        // normalizeEmailMailbox embeds the raw address in its error; never propagate it.
        throw identityAccountError(field);
      }
    }
  } else {
    // Sanitization equality keeps the key identical to WorkspaceManager.computeWorkspaceKey()
    // output, so registry lookups cannot miss and two entries cannot collapse to one directory.
    if (
      rest === "" ||
      rest.includes("/") ||
      rest.includes("@") ||
      sanitizePathComponent(rest) !== rest
    ) {
      throw identityAccountError(field);
    }
    userId = rest;
  }

  return `${platform}/${userId}`;
}

/**
 * Validate and normalize the `identities` configuration value (identity-linked memory).
 *
 * Fails fast: a silently dropped account would silently change which memories are
 * readable, so every malformed group or account rejects the whole configuration.
 * Every error names only the field path (never the raw account value).
 */
export function normalizeIdentities(raw: unknown): IdentityGroupConfig[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "identities must be an array",
      { field: "identities" },
    );
  }

  const groups: IdentityGroupConfig[] = [];
  const seenIds = new Set<string>();
  const seenAccounts = new Map<string, string>();

  for (let i = 0; i < raw.length; i++) {
    const groupPath = `identities[${i}]`;
    const rawGroup: unknown = raw[i];
    if (rawGroup === null || typeof rawGroup !== "object" || Array.isArray(rawGroup)) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `${groupPath} must be a mapping`,
        { field: groupPath },
      );
    }

    const group = rawGroup as Record<string, unknown>;
    const id = typeof group.id === "string" ? group.id.trim() : "";
    if (id === "") {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `${groupPath}.id must be a non-empty string`,
        { field: `${groupPath}.id` },
      );
    }
    if (seenIds.has(id)) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `${groupPath}.id duplicates an earlier group id`,
        { field: `${groupPath}.id` },
      );
    }
    seenIds.add(id);

    const rawAccounts = group.accounts;
    if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `${groupPath}.accounts must be a non-empty array`,
        { field: `${groupPath}.accounts` },
      );
    }

    const accounts: string[] = [];
    for (let j = 0; j < rawAccounts.length; j++) {
      const field = `${groupPath}.accounts[${j}]`;
      const entry: unknown = rawAccounts[j];
      if (typeof entry !== "string") {
        throw new ConfigError(
          ErrorCode.CONFIG_INVALID,
          `${field} must be a string`,
          { field },
        );
      }

      const key = normalizeIdentityAccount(entry, field);
      const earlier = seenAccounts.get(key);
      if (earlier !== undefined) {
        throw new ConfigError(
          ErrorCode.CONFIG_INVALID,
          `${field} duplicates ${earlier}`,
          { field, duplicateOf: earlier },
        );
      }
      seenAccounts.set(key, field);
      accounts.push(key);
    }

    groups.push({ id, accounts });
  }

  return groups;
}

/**
 * Default email platform configuration
 */
export const DEFAULT_EMAIL_CONFIG = {
  enabled: false,
  address: "",
  imap: {
    host: "",
    username: "",
    password: "",
  },
  smtp: {
    host: "",
    username: "",
    password: "",
  },
  incomingFolder: "INBOX",
  sentFolder: "Sent",
  pollIntervalMs: 300000,
  receivingAuth: {
    authservId: "",
    attestedStripping: false,
  },
  maxMessageBytes: 26214400,
  maxIncomingAttachments: 10,
  signature: "",
};

/**
 * Default configuration values
 */
const DEFAULT_CONFIG: Partial<Config> = {
  memory: {
    recentMessageLimit: 20,
    workingTierLimit: 20,
    recall: { ...DEFAULT_RECALL_CONFIG },
  },
  logging: {
    level: "INFO",
    agentStreamChunks: false,
    gelf: {
      enabled: false,
      endpoint: "",
    },
  },
  health: {
    enabled: false,
    port: 8080,
  },
  skillApi: {
    enabled: true,
    port: 3001,
    host: "127.0.0.1",
  },
  replyPolicy: "channels" as const,
  channels: [],
  identities: [],
  platforms: {
    email: DEFAULT_EMAIL_CONFIG,
  } as unknown as PlatformsConfig,
};

/**
 * Default spontaneous post configuration
 */
const DEFAULT_SPONTANEOUS_POST = {
  enabled: false,
  minIntervalMs: 10800000, // 3 hours
  maxIntervalMs: 43200000, // 12 hours
  contextFetchProbability: 0.5,
};

/**
 * Default channel lurk configuration
 */
const DEFAULT_CHANNEL_LURK = {
  enabled: false,
  intervalMs: 1800000, // 30 minutes
};

/**
 * Default self-research configuration
 */
const DEFAULT_SELF_RESEARCH = {
  enabled: false,
  model: "",
  rssFeeds: [],
  minIntervalMs: 43200000, // 12 hours
  maxIntervalMs: 86400000, // 24 hours
  verifyCompletion: true,
};

/**
 * Default memory maintenance configuration
 */
/**
 * Default rate limit configuration
 */
const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  enabled: false,
  maxRequestsPerWindow: 10,
  windowMs: 600000, // 10 minutes
  cooldownMs: 600000, // 10 minutes
};

const DEFAULT_MEMORY_MAINTENANCE: MemoryMaintenanceConfig = {
  enabled: false,
  model: "gpt-5-mini",
  minMemoryCount: 50,
  intervalMs: 604800000, // 7 days
};

/**
 * Default git backup configuration
 */
const DEFAULT_GIT_BACKUP: GitBackupConfig = {
  enabled: false,
  remoteUrl: "",
  intervalMs: 3600000, // 1 hour
  authorName: "AIr-Friends Backup",
  authorEmail: "airfriends-backup@noreply.github.com",
};

/**
 * Default reminders configuration
 */
const DEFAULT_REMINDERS: RemindersConfig = {
  enabled: false,
  maxRemindersPerUser: 20,
  minIntervalMs: 60000, // 1 minute
  persistPath: "reminders.jsonl",
  checkIntervalMs: 30000, // 30 seconds
};

/**
 * Default dry run configuration
 */
const DEFAULT_DRY_RUN: DryRunConfig = {
  enabled: false,
  outputPath: "./data/dry-run/",
  mockReply: "（Dry run 模式 — 此為測試回覆）",
};

/**
 * Default git credential configuration
 */
const DEFAULT_GIT_CREDENTIAL: GitCredentialConfig = {
  enabled: false,
};

/**
 * Default sandbox configuration
 */
const DEFAULT_SANDBOX: SandboxConfig = {
  filterEnv: true,
  networkIsolation: false,
  allowedEnvVars: [],
  allowedWriteExtensions: [".md", ".txt"],
  // F12 D4: filesystem confinement is OPT-IN (default off). The mechanism (bwrap mounting a
  // fresh /proc to hide the daemon environ) cannot be established inside a doubly-nested user
  // namespace (e.g. rootless podman) and its viability must be verified against the real
  // deployment runtime with scripts/probe-sandbox-caps.sh before enabling. When enabled but
  // unavailable at runtime it fails closed. D1-D3 (the authoritative permission gate) and the
  // F14 egress proxy remain the active default protections.
  filesystemConfinement: false,
  // F14 D1/D2: mediate egress through the validating proxy by default; never open by default.
  egressProxy: true,
  egressProxyPort: 0,
  unrestrictedEgress: false,
  egressAllowHosts: [],
};

/**
 * Default idle timeout configuration
 */
/**
 * Default dashboard configuration
 */
const DEFAULT_DASHBOARD: DashboardConfig = {
  enabled: false,
  port: 8090,
  host: "127.0.0.1",
  passphrase: "",
  behindHttpsProxy: false,
  trustedProxies: [],
};

/** Minimum dashboard passphrase length enforced at load when the dashboard is enabled (F5). */
const MIN_DASHBOARD_PASSPHRASE_LENGTH = 16;

const DEFAULT_IDLE_TIMEOUT: IdleTimeoutConfig = {
  enabled: true,
  timeoutMs: 300000, // 5 minutes
  checkIntervalMs: 30000, // 30 seconds
};

/** Default connect-time ACP handshake timeout (30 seconds), chosen by convention. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30000;

/**
 * Required configuration fields that must be present
 */
const REQUIRED_FIELDS = [
  "agent.model",
  "agent.systemPromptPath",
  "workspace.repoPath",
  "workspace.workspacesDir",
] as const;

/**
 * Expand ${ENV_VAR} references in a string with actual environment variable values.
 * Unresolved references (env var not set) are replaced with empty string.
 */
function expandEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_match, varName) => {
    return process.env[varName] ?? "";
  });
}

/**
 * Validate email platform configuration when enabled.
 * Enforces secure transport (tls/starttls only), port defaults, required credentials,
 * receiving authentication trust declaration, and complete mailbox settings. A missing or
 * insecure setting fails startup explicitly instead of activating a partially configured
 * mailbox.
 */
function validateEmailConfig(email: Record<string, unknown>): void {
  if (email.enabled !== true) return;

  if (email.tlsCa !== undefined && typeof email.tlsCa !== "string") {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "platforms.email.tlsCa must be a PEM certificate bundle string",
      { field: "platforms.email.tlsCa" },
    );
  }

  // Address is required when enabled
  if (!email.address || typeof email.address !== "string" || email.address.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.address is required when email platform is enabled",
      { field: "platforms.email.address" },
    );
  }
  try {
    normalizeEmailMailbox(email.address);
  } catch (err) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Invalid platforms.email.address: ${err instanceof Error ? err.message : String(err)}`,
      { field: "platforms.email.address" },
    );
  }

  const imap = (email.imap ?? {}) as Record<string, unknown>;

  // Validate IMAP
  if (!imap.host || typeof imap.host !== "string" || imap.host.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.imap.host is required when email is enabled",
    );
  }
  if (!imap.username || typeof imap.username !== "string" || imap.username.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.imap.username is required when email is enabled",
    );
  }
  if (!imap.password || typeof imap.password !== "string" || imap.password.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.imap.password is required when email is enabled",
    );
  }
  const imapTlsMode = imap.tlsMode ?? "tls";
  if (imapTlsMode !== "tls" && imapTlsMode !== "starttls") {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Invalid platforms.email.imap.tlsMode "${imap.tlsMode}": must be "tls" or "starttls" (plaintext and opportunistic TLS are prohibited)`,
    );
  }
  imap.tlsMode = imapTlsMode;
  if (imap.port === undefined || imap.port === null || imap.port === "") {
    imap.port = imapTlsMode === "tls" ? 993 : 143;
  } else {
    const p = Number(imap.port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `Invalid platforms.email.imap.port: must be an integer between 1 and 65535`,
      );
    }
    imap.port = p;
  }

  // Validate pollIntervalMs
  const pollMs = Number(email.pollIntervalMs ?? 300000);
  if (!Number.isInteger(pollMs) || pollMs <= 0) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Invalid platforms.email.pollIntervalMs: must be a positive integer`,
    );
  }

  // Validate SMTP
  const smtpObj = (email.smtp ?? {}) as Record<string, unknown>;
  if (!smtpObj.host || typeof smtpObj.host !== "string" || smtpObj.host.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.smtp.host is required when email is enabled",
    );
  }
  if (!smtpObj.username || typeof smtpObj.username !== "string" || smtpObj.username.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.smtp.username is required when email is enabled",
    );
  }
  if (!smtpObj.password || typeof smtpObj.password !== "string" || smtpObj.password.trim() === "") {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.smtp.password is required when email is enabled",
    );
  }
  const smtpTlsMode = smtpObj.tlsMode ?? "tls";
  if (smtpTlsMode !== "tls" && smtpTlsMode !== "starttls") {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Invalid platforms.email.smtp.tlsMode "${smtpObj.tlsMode}": must be "tls" or "starttls" (plaintext and opportunistic TLS are prohibited)`,
    );
  }
  smtpObj.tlsMode = smtpTlsMode;
  if (smtpObj.port === undefined || smtpObj.port === null || smtpObj.port === "") {
    smtpObj.port = smtpTlsMode === "tls" ? 465 : 587;
  } else {
    const p = Number(smtpObj.port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `Invalid platforms.email.smtp.port: must be an integer between 1 and 65535`,
      );
    }
    smtpObj.port = p;
  }

  // Validate receivingAuth
  const receivingAuth = (email.receivingAuth ?? {}) as Record<string, unknown>;
  if (
    !receivingAuth.authservId ||
    typeof receivingAuth.authservId !== "string" ||
    receivingAuth.authservId.trim() === ""
  ) {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      "platforms.email.receivingAuth.authservId is required when email is enabled",
    );
  }
  if (receivingAuth.attestedStripping !== true) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "platforms.email.receivingAuth.attestedStripping must be true when email is enabled (requires attested MTA authentication header stripping)",
    );
  }

  // Complete settings surface. The activation composition revalidates the typed config before
  // constructing any client; these checks keep a loaded config from carrying a blank folder or
  // an unusable size bound.
  if (
    typeof email.incomingFolder !== "string" || email.incomingFolder.trim() === "" ||
    typeof email.sentFolder !== "string" || email.sentFolder.trim() === ""
  ) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "platforms.email.incomingFolder and platforms.email.sentFolder must be non-empty strings",
      { field: "platforms.email.incomingFolder" },
    );
  }
  for (const field of ["maxMessageBytes", "maxIncomingAttachments"] as const) {
    const value = Number(email[field]);
    if (!Number.isInteger(value) || value <= 0) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `Invalid platforms.email.${field}: must be a positive integer`,
        { field: `platforms.email.${field}` },
      );
    }
    email[field] = value;
  }
  if (typeof email.signature !== "string") {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "platforms.email.signature must be a string when email is enabled",
      { field: "platforms.email.signature" },
    );
  }
}

/**
 * Validate that all required fields are present
 */
function validateConfig(config: Record<string, unknown>): void {
  const missing: string[] = [];

  for (const field of REQUIRED_FIELDS) {
    const parts = field.split(".");
    let current: unknown = config;

    for (const part of parts) {
      if (current === null || typeof current !== "object") {
        missing.push(field);
        break;
      }
      current = (current as Record<string, unknown>)[part];
    }

    if (current === undefined || current === "") {
      missing.push(field);
    }
  }

  // Conditional platform requirements: discord.token required if discord is enabled
  const platforms = config.platforms as
    | Record<string, { enabled?: boolean; token?: string }>
    | undefined;
  if (platforms?.discord?.enabled === true) {
    if (!platforms.discord.token || platforms.discord.token.trim() === "") {
      missing.push("platforms.discord.token");
    }
  }

  // Special case: at least one platform must be enabled
  const hasEnabledPlatform = platforms &&
    Object.values(platforms).some((p) => p?.enabled === true);

  if (!hasEnabledPlatform) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "At least one platform must be enabled",
      { platforms: Object.keys(platforms ?? {}) },
    );
  }

  if (missing.length > 0) {
    throw new ConfigError(
      ErrorCode.CONFIG_MISSING_FIELD,
      `Missing required configuration fields: ${missing.join(", ")}`,
      { missingFields: missing },
    );
  }

  // Expand credentials in email config if references are used, keeping signature untouched
  const emailCfg = (platforms as Record<string, unknown>)?.email as
    | Record<string, unknown>
    | undefined;
  if (emailCfg) {
    const imap = emailCfg.imap as Record<string, unknown> | undefined;
    if (imap && typeof imap.password === "string") {
      imap.password = expandEnvVars(imap.password);
    }
    const smtp = emailCfg.smtp as Record<string, unknown> | undefined;
    if (smtp && typeof smtp.password === "string") {
      smtp.password = expandEnvVars(smtp.password);
    }
  }

  // Validate email platform configuration
  if (emailCfg) {
    validateEmailConfig(emailCfg);
  }

  // Validate replyPolicy value
  if (config.replyPolicy !== undefined) {
    const validReplyPolicies = ["all", "public", "channels"];
    if (!validReplyPolicies.includes(String(config.replyPolicy))) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `Invalid replyPolicy value: "${config.replyPolicy}". Must be one of: ${
          validReplyPolicies.join(", ")
        }`,
        { replyPolicy: config.replyPolicy, validValues: validReplyPolicies },
      );
    }
  }

  // Validate agent.defaultAgentType value
  const agent = config.agent as Record<string, unknown> | undefined;
  if (agent?.defaultAgentType !== undefined) {
    const defaultAgentType = agent.defaultAgentType;
    if (!isSupportedAgentType(defaultAgentType)) {
      const rawValue = String(defaultAgentType);
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `Invalid agent.defaultAgentType value: "${rawValue}". Must be one of: opencode, omp`,
        { field: "agent.defaultAgentType", value: defaultAgentType },
      );
    }
  }

  // Validate and normalize channels configuration
  if (config.channels && Array.isArray(config.channels)) {
    config.channels = loadChannels(config.channels as unknown[]);
  } else {
    config.channels = [];
  }

  // Validate and normalize identity groups (a YAML `identities:` left empty merges as null)
  config.identities = config.identities == null ? [] : normalizeIdentities(config.identities);

  // Validate spontaneous post config for each platform
  for (const platformName of VALID_PLATFORMS) {
    const platformConfig = (config.platforms as Record<string, Record<string, unknown>>)?.[
      platformName
    ];
    if (!platformConfig) continue;

    // Apply default spontaneous post config if not set
    if (!platformConfig.spontaneousPost) {
      platformConfig.spontaneousPost = { ...DEFAULT_SPONTANEOUS_POST };
    } else {
      // Merge with defaults for missing fields
      platformConfig.spontaneousPost = {
        ...DEFAULT_SPONTANEOUS_POST,
        ...(platformConfig.spontaneousPost as Record<string, unknown>),
      };
    }

    const sp = platformConfig.spontaneousPost as Record<string, unknown>;

    if (sp.minIntervalMs !== undefined && sp.maxIntervalMs !== undefined) {
      if ((sp.minIntervalMs as number) > (sp.maxIntervalMs as number)) {
        logger.warn("spontaneousPost.minIntervalMs > maxIntervalMs, swapping values", {
          platform: platformName,
        });
        [sp.minIntervalMs, sp.maxIntervalMs] = [sp.maxIntervalMs, sp.minIntervalMs];
      }
      if ((sp.minIntervalMs as number) < 60000) {
        logger.warn("spontaneousPost.minIntervalMs < 1 minute, clamping to 60000", {
          platform: platformName,
        });
        sp.minIntervalMs = 60000;
      }
    }
    if (sp.contextFetchProbability !== undefined) {
      if (
        (sp.contextFetchProbability as number) < 0 ||
        (sp.contextFetchProbability as number) > 1
      ) {
        logger.warn("spontaneousPost.contextFetchProbability out of range [0, 1], clamping", {
          platform: platformName,
        });
        sp.contextFetchProbability = Math.max(
          0,
          Math.min(1, sp.contextFetchProbability as number),
        );
      }
    }
  }

  // Apply default channel lurk config for Discord only
  {
    const discordConfig = (config.platforms as Record<string, Record<string, unknown>>)?.discord;
    if (discordConfig) {
      if (!discordConfig.channelLurk) {
        discordConfig.channelLurk = { ...DEFAULT_CHANNEL_LURK };
      } else {
        discordConfig.channelLurk = {
          ...DEFAULT_CHANNEL_LURK,
          ...(discordConfig.channelLurk as Record<string, unknown>),
        };
      }

      const cl = discordConfig.channelLurk as Record<string, unknown>;
      if ((cl.intervalMs as number) < 60000) {
        logger.warn("channelLurk.intervalMs < 1 minute, clamping to 60000");
        cl.intervalMs = 60000;
      }
    }
  }

  // Validate selfResearch config
  if (!config.selfResearch) {
    config.selfResearch = { ...DEFAULT_SELF_RESEARCH };
  } else {
    config.selfResearch = {
      ...DEFAULT_SELF_RESEARCH,
      ...(config.selfResearch as Record<string, unknown>),
    };
  }

  const sr = config.selfResearch as Record<string, unknown>;

  // Normalize section reasoning effort (omitted stays undefined to allow fallthrough).
  normalizeSectionReasoningEffort(sr, "selfResearch.reasoningEffort");

  if (sr.enabled === true) {
    // Disable if rssFeeds is empty
    if (!Array.isArray(sr.rssFeeds) || (sr.rssFeeds as unknown[]).length === 0) {
      logger.warn("selfResearch.enabled but rssFeeds is empty, disabling");
      sr.enabled = false;
    }
    // Disable if model is empty
    if (!sr.model || (sr.model as string).trim() === "") {
      logger.warn("selfResearch.enabled but model is empty, disabling");
      sr.enabled = false;
    }
    // Filter out RSS feeds with empty url
    if (Array.isArray(sr.rssFeeds)) {
      sr.rssFeeds = (sr.rssFeeds as { url?: string }[]).filter((f) => f.url && f.url.trim() !== "");
    }
  }

  if (sr.minIntervalMs !== undefined && sr.maxIntervalMs !== undefined) {
    if ((sr.minIntervalMs as number) < 3600000) {
      logger.warn("selfResearch.minIntervalMs < 1 hour, clamping to 3600000");
      sr.minIntervalMs = 3600000;
    }
    if ((sr.minIntervalMs as number) > (sr.maxIntervalMs as number)) {
      logger.warn("selfResearch.minIntervalMs > maxIntervalMs, swapping values");
      [sr.minIntervalMs, sr.maxIntervalMs] = [sr.maxIntervalMs, sr.minIntervalMs];
    }
  }

  // Memory recall selection defaults and validation
  const memorySection = typeof config.memory === "object" && config.memory !== null
    ? config.memory as Record<string, unknown>
    : {};
  const rawRecall = memorySection.recall;
  if (
    rawRecall !== undefined &&
    (typeof rawRecall !== "object" || rawRecall === null || Array.isArray(rawRecall))
  ) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "memory.recall must be a mapping",
      { field: "memory.recall", value: rawRecall },
    );
  }

  const recallValues: Record<string, unknown> = {
    ...DEFAULT_RECALL_CONFIG,
    ...(rawRecall as Record<string, unknown> | undefined),
  };
  const recall: MemoryRecallConfig = {
    fastRecallEnabled: requireRecallBoolean(recallValues, "fastRecallEnabled"),
    fastRecallMaxResults: requireRecallNumber(recallValues, "fastRecallMaxResults", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    fastRecallMaxTokens: requireRecallNumber(recallValues, "fastRecallMaxTokens", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    fastRecallNoteMaxResults: requireRecallNumber(recallValues, "fastRecallNoteMaxResults", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    fastRecallNoteMaxTokens: requireRecallNumber(recallValues, "fastRecallNoteMaxTokens", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    coreMaxTokens: requireRecallNumber(recallValues, "coreMaxTokens", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    workingMaxItems: requireRecallNumber(recallValues, "workingMaxItems", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    workingMaxTokens: requireRecallNumber(recallValues, "workingMaxTokens", {
      min: 0,
      integer: true,
      expect: "an integer >= 0",
    }),
    minRecallScore: requireRecallNumber(recallValues, "minRecallScore", {
      min: 0,
      expect: "a number >= 0",
    }),
    secondRecallScore: requireRecallNumber(recallValues, "secondRecallScore", {
      min: 0,
      expect: "a number >= 0",
    }),
    noteMinRecallScore: requireRecallNumber(recallValues, "noteMinRecallScore", {
      min: 0,
      expect: "a number >= 0",
    }),
    secondNoteRecallScore: requireRecallNumber(recallValues, "secondNoteRecallScore", {
      min: 0,
      expect: "a number >= 0",
    }),
    secondResultRatio: requireRecallNumber(recallValues, "secondResultRatio", {
      min: 0,
      max: 1,
      expect: "a number between 0 and 1",
    }),
    deepRecallMaxTokens: requireRecallNumber(recallValues, "deepRecallMaxTokens", {
      min: 0,
      integer: true,
      exclusiveMin: true,
      expect: "an integer greater than 0",
    }),
    deepMinRecallScore: requireRecallNumber(recallValues, "deepMinRecallScore", {
      min: 0,
      expect: "a number >= 0",
    }),
  };
  memorySection.recall = recall;
  config.memory = memorySection;

  // Memory Maintenance defaults and validation
  if (!config.memoryMaintenance) {
    config.memoryMaintenance = { ...DEFAULT_MEMORY_MAINTENANCE };
  } else {
    config.memoryMaintenance = {
      ...DEFAULT_MEMORY_MAINTENANCE,
      ...(config.memoryMaintenance as Record<string, unknown>),
    };
  }

  const mm = config.memoryMaintenance as Record<string, unknown>;

  normalizeSectionReasoningEffort(mm, "memoryMaintenance.reasoningEffort");

  if ((mm.intervalMs as number) < 3600000) {
    logger.warn("memoryMaintenance.intervalMs too small, clamping to 1 hour");
    mm.intervalMs = 3600000;
  }

  if ((mm.minMemoryCount as number) < 10) {
    logger.warn("memoryMaintenance.minMemoryCount too small, clamping to 10");
    mm.minMemoryCount = 10;
  }

  if (mm.enabled === true && (!mm.model || String(mm.model).trim() === "")) {
    logger.warn("memoryMaintenance enabled but no model specified, disabling");
    mm.enabled = false;
  }

  // Metrics defaults
  if (!config.metrics) {
    config.metrics = { enabled: false, path: "/metrics" };
  }
  (config.metrics as Record<string, unknown>).path =
    (config.metrics as Record<string, unknown>).path ?? "/metrics";

  // Rate limit defaults
  if (!config.rateLimit) {
    config.rateLimit = { ...DEFAULT_RATE_LIMIT };
  } else {
    config.rateLimit = {
      ...DEFAULT_RATE_LIMIT,
      ...(config.rateLimit as Record<string, unknown>),
    };
  }

  // Git backup defaults
  if (!config.gitBackup) {
    config.gitBackup = { ...DEFAULT_GIT_BACKUP };
  } else {
    config.gitBackup = {
      ...DEFAULT_GIT_BACKUP,
      ...(config.gitBackup as Record<string, unknown>),
    };
  }

  // Reminders defaults and validation
  if (!config.reminders) {
    config.reminders = { ...DEFAULT_REMINDERS };
  } else {
    config.reminders = {
      ...DEFAULT_REMINDERS,
      ...(config.reminders as Record<string, unknown>),
    };
  }

  const rem = config.reminders as Record<string, unknown>;
  if ((rem.minIntervalMs as number) < 10000) {
    logger.warn("reminders.minIntervalMs too small, clamping to 10000");
    rem.minIntervalMs = 10000;
  }
  if ((rem.checkIntervalMs as number) < 5000) {
    logger.warn("reminders.checkIntervalMs too small, clamping to 5000");
    rem.checkIntervalMs = 5000;
  }
  if ((rem.maxRemindersPerUser as number) < 1) {
    logger.warn("reminders.maxRemindersPerUser too small, clamping to 1");
    rem.maxRemindersPerUser = 1;
  }

  // Dashboard defaults and validation
  if (!config.dashboard) {
    config.dashboard = { ...DEFAULT_DASHBOARD };
  } else {
    config.dashboard = {
      ...DEFAULT_DASHBOARD,
      ...(config.dashboard as Record<string, unknown>),
    };
  }

  const dash = config.dashboard as Record<string, unknown>;
  if (dash.enabled === true && (!dash.passphrase || String(dash.passphrase).trim() === "")) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "dashboard.passphrase is required when dashboard is enabled",
      { field: "dashboard.passphrase" },
    );
  }
  // F5: enforce minimum passphrase strength when the dashboard is enabled.
  if (
    dash.enabled === true &&
    String(dash.passphrase).length < MIN_DASHBOARD_PASSPHRASE_LENGTH
  ) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `dashboard.passphrase must be at least ${MIN_DASHBOARD_PASSPHRASE_LENGTH} characters when the dashboard is enabled`,
      { field: "dashboard.passphrase" },
    );
  }
  // Normalize trustedProxies to a string array.
  if (!Array.isArray(dash.trustedProxies)) {
    dash.trustedProxies = [];
  }

  // Conversation summary defaults
  if (!config.conversationSummary) {
    config.conversationSummary = { enabled: true };
  } else {
    const cs = config.conversationSummary as Record<string, unknown>;
    if (cs.enabled === undefined) cs.enabled = true;
    normalizeSectionReasoningEffort(cs, "conversationSummary.reasoningEffort");
  }

  const agentConfig = config.agent as Record<string, unknown>;

  // Global reasoning effort: default to "default" (do not configure) and normalize.
  agentConfig.reasoningEffort = normalizeReasoningEffort(
    agentConfig.reasoningEffort,
    "agent.reasoningEffort",
  ) ?? "default";

  // Model routing defaults and validation
  if (!agentConfig.modelRouting) {
    agentConfig.modelRouting = { enabled: false, rules: [] };
  } else {
    const mr = agentConfig.modelRouting as Record<string, unknown>;
    if (mr.enabled === undefined) mr.enabled = false;
    if (!Array.isArray(mr.rules)) mr.rules = [];

    if (mr.enabled === true) {
      const validSessionTypes = [
        "message",
        "spontaneous",
        "self-research",
        "memory-maintenance",
        "reminder",
        "channelLurk",
      ];

      const validRules: unknown[] = [];

      for (const rule of mr.rules as Record<string, unknown>[]) {
        const match = rule.match as Record<string, unknown> | undefined;
        const model = rule.model;

        // Validate basic structure
        if (!match || typeof model !== "string" || model.trim() === "") {
          logger.warn("Invalid model routing rule (missing match or model), skipping", { rule });
          continue;
        }

        // Validate at least one condition
        const matchKeys = Object.keys(match).filter((k) =>
          match[k] !== undefined && match[k] !== null
        );
        if (matchKeys.length === 0) {
          logger.warn("Model routing rule match must have at least one field, skipping", { match });
          continue;
        }

        // Validate channel format
        if (match.channel !== undefined) {
          if (typeof match.channel !== "string" || !isValidChannelId(match.channel)) {
            logger.warn("Invalid channel format in model routing rule, skipping", {
              channel: match.channel,
            });
            continue;
          }
        }

        // Validate sessionType
        if (match.sessionType !== undefined) {
          if (!validSessionTypes.includes(match.sessionType as string)) {
            logger.warn("Invalid sessionType in model routing rule, skipping", {
              sessionType: match.sessionType,
              validValues: validSessionTypes,
            });
            continue;
          }
        }

        // Validate contentKeywords
        if (match.contentKeywords !== undefined) {
          if (!Array.isArray(match.contentKeywords)) {
            logger.warn("contentKeywords must be an array in model routing rule, skipping", {
              contentKeywords: match.contentKeywords,
            });
            continue;
          }
          const validKeywords = (match.contentKeywords as unknown[]).filter(
            (kw): kw is string => typeof kw === "string" && kw.trim() !== "",
          );
          if (validKeywords.length === 0 && match.contentKeywords.length > 0) {
            logger.warn("contentKeywords contains no valid keywords, removing field", {
              contentKeywords: match.contentKeywords,
            });
            delete match.contentKeywords;
          } else {
            match.contentKeywords = validKeywords;
          }
        }

        // Normalize per-rule reasoning effort (passthrough preserved; never drops the rule).
        // Omitted field stays undefined so resolution can fall through to section/global.
        const normalizedEffort = normalizeReasoningEffort(
          rule.reasoningEffort,
          "modelRouting.rule.reasoningEffort",
        );
        if (normalizedEffort === undefined) {
          delete rule.reasoningEffort;
        } else {
          rule.reasoningEffort = normalizedEffort;
        }

        validRules.push(rule);
      }

      mr.rules = validRules;
    }
  }

  // Dry run defaults
  if (!agentConfig.dryRun) {
    agentConfig.dryRun = { ...DEFAULT_DRY_RUN };
  } else {
    agentConfig.dryRun = { ...DEFAULT_DRY_RUN, ...(agentConfig.dryRun as Record<string, unknown>) };
  }

  // Git credential defaults
  if (!agentConfig.gitCredential) {
    agentConfig.gitCredential = { ...DEFAULT_GIT_CREDENTIAL };
  } else {
    agentConfig.gitCredential = {
      ...DEFAULT_GIT_CREDENTIAL,
      ...(agentConfig.gitCredential as Record<string, unknown>),
    };
  }

  // Sandbox defaults
  if (!agentConfig.sandbox) {
    agentConfig.sandbox = { ...DEFAULT_SANDBOX };
  } else {
    agentConfig.sandbox = {
      ...DEFAULT_SANDBOX,
      ...(agentConfig.sandbox as Record<string, unknown>),
    };
  }

  // Validate allowedWriteExtensions: must be an array of strings starting with "."
  const sandbox = agentConfig.sandbox as SandboxConfig;
  if (sandbox.allowedWriteExtensions) {
    if (!Array.isArray(sandbox.allowedWriteExtensions)) {
      sandbox.allowedWriteExtensions = [...DEFAULT_SANDBOX.allowedWriteExtensions];
    } else {
      sandbox.allowedWriteExtensions = sandbox.allowedWriteExtensions
        .filter((ext: unknown): ext is string => typeof ext === "string" && ext.startsWith("."));
    }
  }

  // Validate egressAllowHosts: must be an array of non-empty strings (fall back to [])
  if (!Array.isArray(sandbox.egressAllowHosts)) {
    sandbox.egressAllowHosts = [];
  } else {
    sandbox.egressAllowHosts = sandbox.egressAllowHosts
      .filter((host: unknown): host is string =>
        typeof host === "string" && host.trim().length > 0
      );
  }

  // Idle timeout defaults
  if (!agentConfig.idleTimeout) {
    agentConfig.idleTimeout = { ...DEFAULT_IDLE_TIMEOUT };
  } else {
    agentConfig.idleTimeout = {
      ...DEFAULT_IDLE_TIMEOUT,
      ...(agentConfig.idleTimeout as Record<string, unknown>),
    };
  }

  // Connect-time handshake timeout default
  if (typeof agentConfig.connectTimeoutMs !== "number") {
    agentConfig.connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS;
  }

  // MCP Servers validation
  const mcpServers = agentConfig.mcpServers as unknown[] | undefined;

  // External skills validation
  if (agentConfig.externalSkills && Array.isArray(agentConfig.externalSkills)) {
    const validSkills: unknown[] = [];
    for (const skill of agentConfig.externalSkills as Record<string, unknown>[]) {
      if (
        typeof skill.repo !== "string" || skill.repo.trim() === "" ||
        typeof skill.skill !== "string" || skill.skill.trim() === ""
      ) {
        logger.warn("Invalid externalSkills entry (missing repo or skill), skipping", { skill });
        continue;
      }
      validSkills.push(skill);
    }
    agentConfig.externalSkills = validSkills;
  } else {
    agentConfig.externalSkills = [];
  }

  // Auto-approve skills validation
  if (agentConfig.autoApproveSkills && Array.isArray(agentConfig.autoApproveSkills)) {
    agentConfig.autoApproveSkills = (agentConfig.autoApproveSkills as unknown[]).filter(
      (s: unknown) => typeof s === "string" && (s as string).trim() !== "",
    );
    if ((agentConfig.autoApproveSkills as string[]).length === 0) {
      delete agentConfig.autoApproveSkills;
    }
  } else {
    delete agentConfig.autoApproveSkills;
  }

  if (mcpServers && Array.isArray(mcpServers)) {
    const validServers: unknown[] = [];
    const seenNames = new Set<string>();

    for (const server of mcpServers as Record<string, unknown>[]) {
      // Validate name (required, unique)
      if (typeof server.name !== "string" || server.name.trim() === "") {
        logger.warn("MCP server config missing name, skipping", { server });
        continue;
      }
      if (seenNames.has(server.name)) {
        logger.warn("Duplicate MCP server name, skipping", { name: server.name });
        continue;
      }

      const transport = (server.transport as string) ?? "stdio";

      // Expand environment variables before validation
      if (server.env && typeof server.env === "object" && !Array.isArray(server.env)) {
        const expandedEnv: Record<string, string> = {};
        for (const [key, val] of Object.entries(server.env as Record<string, unknown>)) {
          expandedEnv[key] = expandEnvVars(String(val));
        }
        server.env = expandedEnv;
      }
      if (server.headers && typeof server.headers === "object" && !Array.isArray(server.headers)) {
        const expandedHeaders: Record<string, string> = {};
        for (const [key, val] of Object.entries(server.headers as Record<string, unknown>)) {
          expandedHeaders[key] = expandEnvVars(String(val));
        }
        server.headers = expandedHeaders;
      }
      if (server.url && typeof server.url === "string") {
        server.url = expandEnvVars(server.url);
      }

      if (transport === "stdio") {
        // Validate stdio: command is required
        if (typeof server.command !== "string" || server.command.trim() === "") {
          logger.warn("Stdio MCP server missing command, skipping", { name: server.name });
          continue;
        }
        if (!Array.isArray(server.args)) {
          server.args = [];
        }
      } else if (transport === "http" || transport === "sse") {
        // Validate http/sse: url is required
        if (typeof server.url !== "string" || server.url.trim() === "") {
          logger.warn("{transport} MCP server missing url, skipping", {
            transport,
            name: server.name,
          });
          continue;
        }
      } else {
        logger.warn("Unknown MCP server transport, skipping", {
          transport,
          name: server.name,
        });
        continue;
      }

      seenNames.add(server.name as string);
      validServers.push(server);
    }

    agentConfig.mcpServers = validServers;

    if (validServers.length > 0) {
      logger.info("Validated {count} MCP server(s)", { count: validServers.length });
    }
  }

  validateOutboundLintConfig(config.skills);
}

/**
 * Validate the optional `skills.outboundLint` section.
 *
 * Never probes the filesystem: a checker that disappears is a delivery-time
 * `SKILL_OUTBOUND_LINT_UNAVAILABLE`, not a startup failure. The array order is
 * preserved because it defines the reported exit code and diagnostic order.
 */
function validateOutboundLintConfig(skills: unknown): void {
  if (skills === undefined || skills === null) return;
  if (typeof skills !== "object" || Array.isArray(skills)) return;

  const section = (skills as Record<string, unknown>).outboundLint;
  if (section === undefined) return;
  if (typeof section !== "object" || section === null || Array.isArray(section)) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "skills.outboundLint must be a mapping",
      { field: "skills.outboundLint" },
    );
  }

  const checks = (section as Record<string, unknown>).checks;
  if (checks === undefined) return;
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      "skills.outboundLint.checks must be a non-empty array",
      { field: "skills.outboundLint.checks" },
    );
  }

  checks.forEach((value, index) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.includes("\0") ||
      !isAbsolute(value)
    ) {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        `skills.outboundLint.checks[${index}] must be a non-empty absolute path without NUL`,
        { field: "skills.outboundLint.checks", index },
      );
    }
  });
}

/**
 * Convert user-facing MCP server config to internal MCPServerConfig format.
 * User format uses explicit "transport" field and Record for env/headers.
 * Internal format uses union type discrimination (type field presence) and Array<{name, value}>.
 */
export function convertUserMCPServerConfigs(
  userConfigs: UserMCPServerConfig[],
): MCPServerConfig[] {
  return userConfigs.map((cfg) => {
    const transport = cfg.transport ?? "stdio";

    if (transport === "stdio") {
      return {
        name: cfg.name,
        command: cfg.command!,
        args: cfg.args ?? [],
        env: cfg.env
          ? Object.entries(cfg.env).map(([name, value]) => ({ name, value }))
          : undefined,
      };
    }

    if (transport === "http") {
      return {
        type: "http" as const,
        name: cfg.name,
        url: cfg.url!,
        headers: cfg.headers
          ? Object.entries(cfg.headers).map(([name, value]) => ({ name, value }))
          : undefined,
      };
    }

    // sse
    return {
      type: "sse" as const,
      name: cfg.name,
      url: cfg.url!,
      headers: cfg.headers
        ? Object.entries(cfg.headers).map(([name, value]) => ({ name, value }))
        : undefined,
    };
  });
}

/**
 * Deep merge two objects
 */
function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...target };

  for (const key of Object.keys(source)) {
    if (
      source[key] !== null &&
      typeof source[key] === "object" &&
      !Array.isArray(source[key])
    ) {
      result[key] = deepMerge(
        (result[key] as Record<string, unknown>) ?? {},
        source[key] as Record<string, unknown>,
      );
    } else {
      result[key] = source[key];
    }
  }

  return result;
}

/**
 * Load configuration from YAML file
 */
async function loadYamlFile(path: string): Promise<Record<string, unknown>> {
  try {
    const content = await fsp.readFile(path, "utf8");
    const parsed = parseYaml(content);

    if (parsed === null || typeof parsed !== "object") {
      throw new ConfigError(
        ErrorCode.CONFIG_INVALID,
        "Configuration file must be a YAML object",
        { path },
      );
    }

    return parsed as Record<string, unknown>;
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new ConfigError(
        ErrorCode.CONFIG_NOT_FOUND,
        `Configuration file not found: ${path}`,
        { path },
      );
    }
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Failed to parse configuration file: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { path },
    );
  }
}

/**
 * Load and validate configuration
 *
 * Loading order (later overrides earlier):
 * 1. Default configuration
 * 2. Base config file (config.yaml)
 * 3. Environment-specific config (config.{env}.yaml)
 * 4. Environment variables
 */
export async function loadConfig(basePath: string = "."): Promise<Config> {
  const env = getEnvironment();
  logger.info("Loading configuration", { environment: env, basePath });

  // Start with defaults
  let config = deepMerge({}, DEFAULT_CONFIG as Record<string, unknown>);

  // Load base config
  const baseConfigPath = `${basePath}/config.yaml`;
  if (await exists(baseConfigPath)) {
    logger.debug("Loading base config", { path: baseConfigPath });
    const baseConfig = await loadYamlFile(baseConfigPath);
    config = deepMerge(config, baseConfig);
  } else {
    logger.warn("Base config file not found", { path: baseConfigPath });
  }

  // Load environment-specific config
  const envConfigPath = `${basePath}/config.${env}.yaml`;
  if (await exists(envConfigPath)) {
    logger.debug("Loading environment config", { path: envConfigPath, environment: env });
    const envConfig = await loadYamlFile(envConfigPath);
    config = deepMerge(config, envConfig);
  }

  // Apply environment variable overrides
  applyEnvOverrides(config);

  // Validate final configuration
  validateConfig(config);

  logger.info("Configuration loaded successfully", {
    enabledPlatforms: Object.entries(
      (config.platforms as Record<string, { enabled?: boolean }>) ?? {},
    )
      .filter(([, v]) => v?.enabled)
      .map(([k]) => k),
  });

  return config as unknown as Config;
}

/**
 * Load system prompt from file, rendering it with Vento template engine.
 *
 * Template files can use Vento syntax including {{ include }}, {{ if }},
 * {{ set }}, and variable interpolation with {{ variableName }}.
 */
export async function loadSystemPrompt(
  path: string,
  variables: TemplateVariables,
): Promise<string> {
  try {
    await fsp.stat(path);
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new ConfigError(
        ErrorCode.CONFIG_NOT_FOUND,
        `System prompt file not found: ${path}`,
        { path },
      );
    }
    throw new ConfigError(
      ErrorCode.CONFIG_INVALID,
      `Failed to read system prompt: ${error instanceof Error ? error.message : String(error)}`,
      { path },
    );
  }

  const promptDir = dirname(path);
  const env = createTemplateEngine(promptDir);
  return await renderTemplate(env, path, variables as unknown as Record<string, unknown>);
}
