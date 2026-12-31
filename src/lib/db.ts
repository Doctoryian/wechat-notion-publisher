import crypto from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getDataDir,
  getEnvFallbackWechatCredentials,
  isIsolatedTestMode,
} from "./env-isolation";
import {
  BUILTIN_AI_PERSONAS,
  getBuiltinAiPersona,
  isBuiltinPersonaId,
} from "./ai-personas-builtin";
import { DEFAULT_CREATOR_PREFERENCES, mergePreferences } from "./creator-preferences";
import { maskSecret } from "./security";
import { deleteSecret, getSecret, hasSecret, saveSecret } from "./secret-store";
import type {
  AiChatMessageRecord,
  AiPersonaRecord,
  AiProviderPublic,
  AiProviderRecord,
  AssetRecord,
  AssetUploadResult,
  CustomThemeRecord,
  DraftSearch,
  DraftSelection,
  DraftSourceRef,
  DraftSourceType,
  DraftSummaryPage,
  DraftWarning,
  EditMode,
  ImportedDraftLink,
  LocalDraft,
  NotionFieldMapping,
  NotionSourcePublic,
  NotionSourceRecord,
  PublishOperationRecord,
  PublishOperationStatus,
  PublishSnapshot,
  ReconciliationAction,
  ThemeId,
  WechatAccountPublic,
  WechatReadCheckCategory,
  WechatReadCheckStage,
  WechatReadCheckView,
  WritebackStatus,
} from "./types";

let cachedDb: DatabaseSync | null = null;
let cachedDbPath: string | null = null;

function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(10).toString("hex")}`;
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS wechat_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      app_id TEXT NOT NULL,
      default_author TEXT NOT NULL DEFAULT '',
      secret_ref TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      credential_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wechat_account_checks (
      account_id TEXT PRIMARY KEY,
      credential_version TEXT NOT NULL,
      latest_request_id TEXT NOT NULL,
      latest_request_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      checked_at TEXT,
      draft_count_at_check INTEGER,
      error_stage TEXT,
      error_category TEXT,
      errcode INTEGER,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS notion_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      database_id TEXT NOT NULL DEFAULT '',
      data_source_id TEXT NOT NULL DEFAULT '',
      secret_ref TEXT NOT NULL DEFAULT '',
      field_mapping_json TEXT NOT NULL DEFAULT '{}',
      writeback_enabled INTEGER NOT NULL DEFAULT 0,
      target_status_value TEXT NOT NULL DEFAULT '已入草稿箱',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      task_roles_json TEXT NOT NULL DEFAULT '[]',
      secret_ref TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_ref_json TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      digest TEXT NOT NULL DEFAULT '',
      cover_asset_id TEXT,
      markdown TEXT NOT NULL DEFAULT '',
      html_refined TEXT,
      active_mode TEXT NOT NULL DEFAULT 'markdown',
      html_base_revision INTEGER,
      theme_id TEXT NOT NULL DEFAULT 'wechat-green',
      theme_primary_color TEXT NOT NULL DEFAULT '#07c160',
      theme_font_size INTEGER NOT NULL DEFAULT 15,
      external_links_as_footnotes INTEGER NOT NULL DEFAULT 0,
      warnings_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS draft_history (
      draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      saved_at TEXT NOT NULL,
      content_json TEXT NOT NULL,
      PRIMARY KEY (draft_id, revision)
    );
    CREATE TABLE IF NOT EXISTS draft_recovery (
      draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      base_revision INTEGER NOT NULL,
      captured_at TEXT NOT NULL,
      content_json TEXT,
      PRIMARY KEY (draft_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS creator_preferences (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      preferences_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      draft_id TEXT,
      rel_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1,
      wechat_cache_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS publish_operations (
      operation_id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      draft_revision INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      asset_results_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      wechat_draft_id TEXT,
      wechat_error TEXT,
      writeback_status TEXT NOT NULL DEFAULT 'not_applicable',
      writeback_error TEXT,
      reconciliation_action TEXT,
      reconciled_at TEXT,
      reconciliation_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS custom_themes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      primary_color TEXT NOT NULL DEFAULT '#16694f',
      font_size INTEGER NOT NULL DEFAULT 15,
      css_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_personas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      header_snippet TEXT NOT NULL DEFAULT '',
      footer_snippet TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_chat_messages (
      id TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      provider_name TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      persona_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_draft_created
      ON ai_chat_messages (draft_id, created_at ASC);
  `);

  // Safe additive migration for existing SQLite files
  const cols = db
    .prepare(`PRAGMA table_info(publish_operations)`)
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has("reconciliation_action")) {
    db.exec(`ALTER TABLE publish_operations ADD COLUMN reconciliation_action TEXT`);
  }
  if (!colNames.has("reconciled_at")) {
    db.exec(`ALTER TABLE publish_operations ADD COLUMN reconciled_at TEXT`);
  }

  const wxCols = db
    .prepare(`PRAGMA table_info(wechat_accounts)`)
    .all() as Array<{ name: string }>;
  const wxColNames = new Set(wxCols.map((c) => c.name));
  if (!wxColNames.has("credential_version")) {
    db.exec(
      `ALTER TABLE wechat_accounts ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 1`
    );
  }

  const draftCols = db
    .prepare(`PRAGMA table_info(drafts)`)
    .all() as Array<{ name: string }>;
  const draftColNames = new Set(draftCols.map((c) => c.name));
  for (const [name, definition] of Object.entries({
    pinned: "INTEGER NOT NULL DEFAULT 0",
    category: "TEXT NOT NULL DEFAULT ''",
    tags_json: "TEXT NOT NULL DEFAULT '[]'",
    trashed_at: "TEXT",
  })) {
    if (!draftColNames.has(name)) db.exec(`ALTER TABLE drafts ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS draft_library_order ON drafts(trashed_at, pinned DESC, updated_at DESC)`);
  if (!draftColNames.has("external_links_as_footnotes")) {
    db.exec(
      `ALTER TABLE drafts ADD COLUMN external_links_as_footnotes INTEGER NOT NULL DEFAULT 0`
    );
  }
}

/**
 * Startup recovery (Section 7.3):
 * - Any operation left in 'sending' becomes 'pending_verification' (never auto-retry).
 * - Any operation left in 'preparing_assets' becomes 'asset_failed' (not sent to draft/add).
 */
export function recoverInterruptedOperations(db: DatabaseSync): {
  recoveredSending: number;
  recoveredPreparing: number;
} {
  const ts = nowIso();
  const r1 = db
    .prepare(
      `UPDATE publish_operations
       SET status = 'pending_verification',
           wechat_error = COALESCE(wechat_error, '进程重启时发现处于发送中，结果待人工核对，已禁止自动重发'),
           updated_at = ?
       WHERE status = 'sending'`
    )
    .run(ts);

  const r2 = db
    .prepare(
      `UPDATE publish_operations
       SET status = 'asset_failed',
           wechat_error = COALESCE(wechat_error, '进程重启时仍处于发送前素材准备阶段，未调用 draft/add'),
           updated_at = ?
       WHERE status = 'preparing_assets'`
    )
    .run(ts);

  return {
    recoveredSending: Number(r1.changes),
    recoveredPreparing: Number(r2.changes),
  };
}

export function getDb(): DatabaseSync {
  const dbPath = path.join(getDataDir(), "app.db");
  if (cachedDb && cachedDbPath === dbPath) {
    return cachedDb;
  }
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // ignore
    }
  }
  const db = new DatabaseSync(dbPath);
  // SQLite's built-in lower() only folds ASCII, unlike the original in-browser search.
  db.function("draft_fold", { deterministic: true }, (value) => String(value).toLowerCase());
  initSchema(db);
  recoverInterruptedOperations(db);
  cachedDb = db;
  cachedDbPath = dbPath;
  return db;
}

export function closeDbForTest(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // ignore
    }
  }
  cachedDb = null;
  cachedDbPath = null;
}

// ============================================================
// WeChat Accounts & Read-Only Connectivity Check State (A3)
// ============================================================

export interface WechatEnvOverrideOptions {
  envFallbackOverride?: { appId: string; appSecret: string } | null;
}

export interface UpsertWechatAccountHooks {
  beforeCommit?: () => void;
  deleteOldSecret?: (secretRef: string) => void;
}

export interface UpsertWechatAccountResult {
  account: WechatAccountPublic;
  credentialsChanged: boolean;
  oldSecretCleanupPending: boolean;
  warning?: string;
}

export interface WechatReadCheckTicket {
  accountId: string;
  credentialVersion: string;
  requestId: string;
  requestSeq: number;
}

const UNVERIFIED_CHECK: WechatReadCheckView = {
  status: "unverified",
  checkedAt: null,
  draftCountAtCheck: null,
  errorStage: null,
  errorCategory: null,
  errcode: null,
  errorMessage: null,
};

function resolveEnvFallback(
  opts?: WechatEnvOverrideOptions
): { appId: string; appSecret: string } | null {
  if (opts && "envFallbackOverride" in opts) {
    return opts.envFallbackOverride ?? null;
  }
  return getEnvFallbackWechatCredentials();
}

/**
 * Server-side-only digest for process-effective env_default credentials.
 * NEVER exposed in WechatAccountPublic, HTTP responses, logs, or UI.
 */
function computeEnvFallbackVersion(creds: { appId: string; appSecret: string }): string {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify([creds.appId, creds.appSecret]))
    .digest("hex");
  return `env:${digest}`;
}

function mapCheckRowToView(
  row: Record<string, unknown> | undefined,
  liveCredentialVersion: string
): WechatReadCheckView {
  if (!row) return { ...UNVERIFIED_CHECK };
  const storedVersion = String(row.credential_version ?? "");
  if (storedVersion !== liveCredentialVersion) {
    // Old check belongs to a superseded credential version -> never endorse current credentials
    return {
      status: "stale",
      checkedAt: null,
      draftCountAtCheck: null,
      errorStage: null,
      errorCategory: null,
      errcode: null,
      errorMessage: null,
    };
  }
  const status = String(row.status ?? "");
  if (status === "verified") {
    return {
      status: "verified",
      checkedAt: row.checked_at ? String(row.checked_at) : null,
      draftCountAtCheck:
        row.draft_count_at_check !== null && row.draft_count_at_check !== undefined
          ? Number(row.draft_count_at_check)
          : null,
      errorStage: null,
      errorCategory: null,
      errcode: null,
      errorMessage: null,
    };
  }
  if (status === "failed") {
    return {
      status: "failed",
      checkedAt: row.checked_at ? String(row.checked_at) : null,
      draftCountAtCheck: null,
      errorStage: row.error_stage ? (String(row.error_stage) as WechatReadCheckStage) : null,
      errorCategory: row.error_category
        ? (String(row.error_category) as WechatReadCheckCategory)
        : null,
      errcode:
        row.errcode !== null && row.errcode !== undefined ? Number(row.errcode) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
    };
  }
  return { ...UNVERIFIED_CHECK };
}

function getLiveCredentialVersion(
  db: DatabaseSync,
  accountId: string,
  opts?: WechatEnvOverrideOptions
): string | null {
  if (accountId === "env_default") {
    const envFallback = resolveEnvFallback(opts);
    if (!envFallback) return null;
    return computeEnvFallbackVersion(envFallback);
  }
  const row = db
    .prepare(`SELECT credential_version FROM wechat_accounts WHERE id = ?`)
    .get(accountId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return `v:${Number(row.credential_version ?? 1)}`;
}

export function listWechatAccounts(
  opts?: WechatEnvOverrideOptions
): WechatAccountPublic[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM wechat_accounts ORDER BY is_default DESC, created_at ASC`)
    .all() as Array<Record<string, unknown>>;
  const checkRows = db
    .prepare(`SELECT * FROM wechat_account_checks`)
    .all() as Array<Record<string, unknown>>;
  const checkByAccount = new Map<string, Record<string, unknown>>();
  for (const cr of checkRows) {
    checkByAccount.set(String(cr.account_id), cr);
  }

  const envFallback = resolveEnvFallback(opts);
  // Uses server-side credential_version column -> ZERO per-account DPAPI decryption!
  const list: WechatAccountPublic[] = rows.map((r) => {
    const id = String(r.id);
    const secretRef = String(r.secret_ref ?? "");
    const stored = hasSecret(secretRef);
    const appId = String(r.app_id ?? "");
    const liveVersion = `v:${Number(r.credential_version ?? 1)}`;
    return {
      id,
      name: String(r.name),
      appId,
      appIdMasked: maskSecret(appId),
      defaultAuthor: String(r.default_author ?? ""),
      hasSecret: stored,
      secretSource: stored
        ? isIsolatedTestMode()
          ? "isolated_mock"
          : "dpapi"
        : "none",
      isDefault: Boolean(r.is_default),
      draftReadCheck: mapCheckRowToView(checkByAccount.get(id), liveVersion),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });

  if (envFallback && !list.some((a) => a.appId === envFallback.appId)) {
    const envVersion = computeEnvFallbackVersion(envFallback);
    list.unshift({
      id: "env_default",
      name: "默认公众号（.env 只读兼容）",
      appId: envFallback.appId,
      appIdMasked: maskSecret(envFallback.appId),
      defaultAuthor: "",
      hasSecret: true,
      secretSource: "env_fallback",
      isDefault: list.length === 0,
      draftReadCheck: mapCheckRowToView(checkByAccount.get("env_default"), envVersion),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
  }

  return list;
}

export function getWechatAccountCredentials(
  accountId: string,
  opts?: WechatEnvOverrideOptions
): {
  id: string;
  name: string;
  appId: string;
  appSecret: string;
  defaultAuthor: string;
} | null {
  if (accountId === "env_default") {
    const envFallback = resolveEnvFallback(opts);
    if (!envFallback) return null;
    return {
      id: "env_default",
      name: "默认公众号（.env 只读兼容）",
      appId: envFallback.appId,
      appSecret: envFallback.appSecret,
      defaultAuthor: "",
    };
  }
  const db = getDb();
  const r = db
    .prepare(`SELECT * FROM wechat_accounts WHERE id = ?`)
    .get(accountId) as Record<string, unknown> | undefined;
  if (!r) return null;
  const secret = getSecret(String(r.secret_ref ?? ""));
  if (!secret) return null;
  return {
    id: String(r.id),
    name: String(r.name),
    appId: String(r.app_id),
    appSecret: secret,
    defaultAuthor: String(r.default_author ?? ""),
  };
}

/**
 * Records the latest initiated read-only check for an account+credential_version BEFORE
 * calling WeChat, so any older in-flight check is immediately superseded (even before the
 * newer check finishes!). Reuses wechat_account_checks without a separate sequence table.
 */
export function beginWechatReadCheck(
  accountId: string,
  opts?: WechatEnvOverrideOptions
): WechatReadCheckTicket | null {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const liveVersion = getLiveCredentialVersion(db, accountId, opts);
    if (!liveVersion) {
      db.exec("ROLLBACK");
      return null;
    }
    const existing = db
      .prepare(`SELECT credential_version, latest_request_seq FROM wechat_account_checks WHERE account_id = ?`)
      .get(accountId) as Record<string, unknown> | undefined;
    const requestSeq = Number(existing?.latest_request_seq ?? 0) + 1;
    const requestId = newId("chk");

    if (existing && String(existing.credential_version ?? "") === liveVersion) {
      db.prepare(
        `UPDATE wechat_account_checks
         SET latest_request_id = ?, latest_request_seq = ?
         WHERE account_id = ?`
      ).run(requestId, requestSeq, accountId);
    } else {
      db.prepare(
        `INSERT OR REPLACE INTO wechat_account_checks
          (account_id, credential_version, latest_request_id, latest_request_seq, status, checked_at, draft_count_at_check, error_stage, error_category, errcode, error_message)
         VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run(accountId, liveVersion, requestId, requestSeq);
    }

    db.exec("COMMIT");
    return {
      accountId,
      credentialVersion: liveVersion,
      requestId,
      requestSeq,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Conditionally commits a check result ONLY if:
 * 1) the account still exists,
 * 2) its server-side credential version still matches ticket.credentialVersion, and
 * 3) no newer check request has been initiated for this account.
 */
export function commitWechatReadCheck(
  ticket: WechatReadCheckTicket,
  outcome:
    | { ok: true; totalCount: number }
    | {
        ok: false;
        stage: WechatReadCheckStage;
        category: WechatReadCheckCategory;
        errcode: number | null;
        message: string;
      },
  opts?: WechatEnvOverrideOptions
): {
  applied: boolean;
  reason?: "account_deleted" | "credentials_changed" | "superseded";
} {
  const db = getDb();
  const checkedAt = nowIso();
  db.exec("BEGIN IMMEDIATE");
  try {
    const liveVersion = getLiveCredentialVersion(db, ticket.accountId, opts);
    if (!liveVersion) {
      db.exec("ROLLBACK");
      return { applied: false, reason: "account_deleted" };
    }
    if (liveVersion !== ticket.credentialVersion) {
      db.exec("ROLLBACK");
      return { applied: false, reason: "credentials_changed" };
    }
    const row = db
      .prepare(
        `SELECT credential_version, latest_request_id, latest_request_seq
         FROM wechat_account_checks
         WHERE account_id = ?`
      )
      .get(ticket.accountId) as Record<string, unknown> | undefined;
    if (
      !row ||
      String(row.credential_version ?? "") !== ticket.credentialVersion ||
      String(row.latest_request_id ?? "") !== ticket.requestId ||
      Number(row.latest_request_seq ?? 0) !== ticket.requestSeq
    ) {
      db.exec("ROLLBACK");
      return { applied: false, reason: "superseded" };
    }

    if (outcome.ok) {
      db.prepare(
        `UPDATE wechat_account_checks
         SET status = 'verified',
             checked_at = ?,
             draft_count_at_check = ?,
             error_stage = NULL,
             error_category = NULL,
             errcode = NULL,
             error_message = NULL
         WHERE account_id = ? AND latest_request_id = ?`
      ).run(checkedAt, outcome.totalCount, ticket.accountId, ticket.requestId);
    } else {
      db.prepare(
        `UPDATE wechat_account_checks
         SET status = 'failed',
             checked_at = ?,
             draft_count_at_check = NULL,
             error_stage = ?,
             error_category = ?,
             errcode = ?,
             error_message = ?
         WHERE account_id = ? AND latest_request_id = ?`
      ).run(
        checkedAt,
        outcome.stage,
        outcome.category,
        outcome.errcode,
        outcome.message,
        ticket.accountId,
        ticket.requestId
      );
    }

    db.exec("COMMIT");
    return { applied: true };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function upsertWechatAccountWithResult(
  input: {
    id?: string;
    name: string;
    appId: string;
    appSecret?: string;
    defaultAuthor?: string;
    isDefault?: boolean;
  },
  hooks?: UpsertWechatAccountHooks
): UpsertWechatAccountResult {
  if (input.id === "env_default") {
    throw new Error("环境默认公众号配置为只读，无法修改。");
  }
  const name = input.name.trim();
  const appId = input.appId.trim();
  const defaultAuthor = (input.defaultAuthor ?? "").trim();
  if (!name || !appId) {
    throw new Error("请填写公众号名称与 AppID。");
  }

  const db = getDb();
  const ts = nowIso();
  const id = input.id || newId("wx");
  const existing = db
    .prepare(`SELECT * FROM wechat_accounts WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;

  const oldSecretRef = existing ? String(existing.secret_ref ?? "") : "";
  const existingAppId = existing ? String(existing.app_id ?? "") : "";
  const existingCredVersion = existing ? Number(existing.credential_version ?? 1) : 1;
  const trimmedSecret = input.appSecret?.trim() ?? "";
  const appIdChanged = Boolean(existing && appId !== existingAppId);

  if (appIdChanged && !trimmedSecret) {
    throw new Error("更换 AppID 时必须同时提供对应的 AppSecret。");
  }

  const credentialsChanged = Boolean(existing && (appIdChanged || trimmedSecret));

  // Save new secret to a BRAND-NEW vault ref BEFORE opening DB transaction so oldSecretRef
  // stays completely untouched if DB update fails or rolls back!
  let newSecretRef = "";
  if (trimmedSecret) {
    newSecretRef = saveSecret(trimmedSecret);
  }
  const targetSecretRef = newSecretRef || oldSecretRef;

  let txnStarted = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    txnStarted = true;
    if (input.isDefault) {
      db.prepare(`UPDATE wechat_accounts SET is_default = 0`).run();
    }
    if (existing) {
      const nextCredVersion = credentialsChanged
        ? existingCredVersion + 1
        : existingCredVersion;
      db.prepare(
        `UPDATE wechat_accounts
         SET name = ?, app_id = ?, default_author = ?, secret_ref = ?, is_default = ?, credential_version = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        name,
        appId,
        defaultAuthor,
        targetSecretRef,
        input.isDefault ? 1 : 0,
        nextCredVersion,
        ts,
        id
      );
      if (credentialsChanged) {
        db.prepare(`DELETE FROM wechat_account_checks WHERE account_id = ?`).run(id);
      }
    } else {
      db.prepare(
        `INSERT INTO wechat_accounts (id, name, app_id, default_author, secret_ref, is_default, credential_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        id,
        name,
        appId,
        defaultAuthor,
        targetSecretRef,
        input.isDefault ? 1 : 0,
        ts,
        ts
      );
    }

    hooks?.beforeCommit?.();
    db.exec("COMMIT");
    txnStarted = false;
  } catch (err) {
    if (txnStarted) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if SQLite already aborted the transaction
      }
    }
    if (newSecretRef) {
      try {
        deleteSecret(newSecretRef);
      } catch {
        // best-effort cleanup of uncommitted new secret ref (also covers BEGIN IMMEDIATE failure!)
      }
    }
    throw err;
  }

  let oldSecretCleanupPending = false;
  if (newSecretRef && oldSecretRef && newSecretRef !== oldSecretRef) {
    try {
      (hooks?.deleteOldSecret ?? deleteSecret)(oldSecretRef);
    } catch {
      // DB already committed: report saved + pending cleanup rather than save failure!
      oldSecretCleanupPending = true;
    }
  }

  const found = listWechatAccounts().find((a) => a.id === id);
  if (!found) throw new Error("保存公众号账号失败");
  return {
    account: found,
    credentialsChanged,
    oldSecretCleanupPending,
    warning: oldSecretCleanupPending ? "已保存，旧本地凭据清理待处理" : undefined,
  };
}

export function upsertWechatAccount(input: {
  id?: string;
  name: string;
  appId: string;
  appSecret?: string;
  defaultAuthor?: string;
  isDefault?: boolean;
}): WechatAccountPublic {
  return upsertWechatAccountWithResult(input).account;
}

export function deleteWechatAccount(id: string): boolean {
  if (id === "env_default") return false;
  const db = getDb();
  const existing = db
    .prepare(`SELECT secret_ref FROM wechat_accounts WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!existing) return false;
  db.exec("BEGIN IMMEDIATE");
  let deleted = false;
  try {
    db.prepare(`DELETE FROM wechat_account_checks WHERE account_id = ?`).run(id);
    const res = db.prepare(`DELETE FROM wechat_accounts WHERE id = ?`).run(id);
    deleted = Number(res.changes) > 0;
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  if (deleted) {
    try {
      deleteSecret(String(existing.secret_ref ?? ""));
    } catch {
      // ignore cleanup error after row deletion
    }
  }
  return deleted;
}

// ============================================================
// Notion Sources
// ============================================================

export function listNotionSources(): NotionSourcePublic[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM notion_sources ORDER BY created_at ASC`)
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    databaseId: String(r.database_id ?? ""),
    dataSourceId: String(r.data_source_id ?? ""),
    hasToken: hasSecret(String(r.secret_ref ?? "")),
    fieldMapping: JSON.parse(String(r.field_mapping_json ?? "{}")) as NotionFieldMapping,
    writebackEnabled: Boolean(r.writeback_enabled),
    targetStatusValue: String(r.target_status_value ?? "已入草稿箱"),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

export function getNotionSourceWithToken(id: string): {
  source: NotionSourceRecord;
  token: string;
} | null {
  const db = getDb();
  const r = db
    .prepare(`SELECT * FROM notion_sources WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!r) return null;
  const token = getSecret(String(r.secret_ref ?? ""));
  if (!token) return null;
  return {
    source: {
      id: String(r.id),
      name: String(r.name),
      databaseId: String(r.database_id ?? ""),
      dataSourceId: String(r.data_source_id ?? ""),
      secretRef: String(r.secret_ref ?? ""),
      fieldMapping: JSON.parse(String(r.field_mapping_json ?? "{}")) as NotionFieldMapping,
      writebackEnabled: Boolean(r.writeback_enabled),
      targetStatusValue: String(r.target_status_value ?? "已入草稿箱"),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    },
    token,
  };
}

export function upsertNotionSource(input: {
  id?: string;
  name: string;
  databaseId?: string;
  dataSourceId?: string;
  token?: string;
  fieldMapping?: NotionFieldMapping;
  writebackEnabled?: boolean;
  targetStatusValue?: string;
}): NotionSourcePublic {
  const db = getDb();
  const ts = nowIso();
  const id = input.id || newId("ntn");
  const existing = db
    .prepare(`SELECT * FROM notion_sources WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;

  let secretRef = existing ? String(existing.secret_ref ?? "") : "";
  if (input.token && input.token.trim()) {
    secretRef = saveSecret(input.token.trim(), secretRef || undefined);
  }

  const mappingJson = JSON.stringify(input.fieldMapping ?? {});
  if (existing) {
    db.prepare(
      `UPDATE notion_sources
       SET name = ?, database_id = ?, data_source_id = ?, secret_ref = ?, field_mapping_json = ?, writeback_enabled = ?, target_status_value = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.name.trim(),
      (input.databaseId ?? "").trim(),
      (input.dataSourceId ?? "").trim(),
      secretRef,
      mappingJson,
      input.writebackEnabled ? 1 : 0,
      (input.targetStatusValue ?? "已入草稿箱").trim(),
      ts,
      id
    );
  } else {
    db.prepare(
      `INSERT INTO notion_sources (id, name, database_id, data_source_id, secret_ref, field_mapping_json, writeback_enabled, target_status_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.name.trim(),
      (input.databaseId ?? "").trim(),
      (input.dataSourceId ?? "").trim(),
      secretRef,
      mappingJson,
      input.writebackEnabled ? 1 : 0,
      (input.targetStatusValue ?? "已入草稿箱").trim(),
      ts,
      ts
    );
  }

  const found = listNotionSources().find((s) => s.id === id);
  if (!found) throw new Error("保存 Notion 来源失败");
  return found;
}

export function deleteNotionSource(id: string): boolean {
  const db = getDb();
  const existing = db
    .prepare(`SELECT secret_ref FROM notion_sources WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!existing) return false;
  deleteSecret(String(existing.secret_ref ?? ""));
  const res = db.prepare(`DELETE FROM notion_sources WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

// ============================================================
// AI Providers (Phase 1 config persistence only; Phase 2 executes calls)
// ============================================================

export function listAiProviders(): AiProviderPublic[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM ai_providers ORDER BY created_at ASC`)
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    kind: (r.kind === "gemini" ? "gemini" : "openai_compatible") as AiProviderRecord["kind"],
    baseUrl: String(r.base_url ?? ""),
    modelId: String(r.model_id ?? ""),
    taskRoles: JSON.parse(String(r.task_roles_json ?? "[]")) as string[],
    hasApiKey: hasSecret(String(r.secret_ref ?? "")),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

interface AiProviderInput {
  id?: string;
  name: string;
  kind: "openai_compatible" | "gemini";
  baseUrl?: string;
  modelId?: string;
  taskRoles?: string[];
  apiKey?: string;
}

export function upsertAiProvider(input: AiProviderInput): AiProviderPublic {
  return upsertAiProviderWithResult(input).provider;
}

export function upsertAiProviderWithResult(input: AiProviderInput): { provider: AiProviderPublic; warning?: string } {
  const db = getDb();
  const ts = nowIso();
  const id = input.id || newId("ai");
  const existing = db
    .prepare(`SELECT * FROM ai_providers WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;

  const oldRef = existing ? String(existing.secret_ref ?? "") : "";
  const rolesJson = JSON.stringify(input.taskRoles ?? []);
  const name = input.name.trim();
  const baseUrl = (input.baseUrl ?? "").trim();
  const modelId = (input.modelId ?? "").trim();
  const key = input.apiKey?.trim() || "";
  const newRef = key ? saveSecret(key) : "";
  const secretRef = newRef || oldRef;

  try {
    if (existing) {
      db.prepare(
        `UPDATE ai_providers
         SET name = ?, kind = ?, base_url = ?, model_id = ?, task_roles_json = ?, secret_ref = ?, updated_at = ?
         WHERE id = ?`
      ).run(name, input.kind, baseUrl, modelId, rolesJson, secretRef, ts, id);
    } else {
      db.prepare(
        `INSERT INTO ai_providers (id, name, kind, base_url, model_id, task_roles_json, secret_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, name, input.kind, baseUrl, modelId, rolesJson, secretRef, ts, ts);
    }
  } catch (error) {
    if (newRef) {
      try {
        deleteSecret(newRef);
      } catch (cleanupError) {
        throw new Error("AI 配置未保存，旧密钥未变更；新凭据清理失败。", { cause: cleanupError });
      }
    }
    throw error;
  }

  // SQLite now references the new entry. A cleanup problem must not misreport the write as rolled back.
  const warning = newRef ? removeOldAiProviderKey(oldRef) : undefined;
  const provider = listAiProviders().find((item) => item.id === id);
  if (!provider) throw new Error("无法确认保存后的 AI 配置。");
  return { provider, warning };
}

function removeOldAiProviderKey(ref: string): string | undefined {
  if (!ref) return undefined;
  try {
    deleteSecret(ref);
    return undefined;
  } catch {
    return "本机配置已变更，但旧密钥未能从加密凭据库清除。";
  }
}

export function deleteAiProvider(id: string): { ok: boolean; warning?: string } {
  const db = getDb();
  const existing = db
    .prepare(`SELECT secret_ref FROM ai_providers WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!existing) return { ok: false };
  const res = db.prepare(`DELETE FROM ai_providers WHERE id = ?`).run(id);
  if (Number(res.changes) === 0) return { ok: false };
  return { ok: true, warning: removeOldAiProviderKey(String(existing.secret_ref ?? "")) };
}

export function getAiProviderWithKey(id: string): {
  provider: AiProviderRecord;
  apiKey: string;
} | null {
  const db = getDb();
  const r = db
    .prepare(`SELECT * FROM ai_providers WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  if (!r) return null;
  const apiKey = getSecret(String(r.secret_ref ?? ""));
  if (!apiKey) return null;
  return {
    provider: {
      id: String(r.id),
      name: String(r.name),
      kind: (r.kind === "gemini" ? "gemini" : "openai_compatible") as AiProviderRecord["kind"],
      baseUrl: String(r.base_url ?? ""),
      modelId: String(r.model_id ?? ""),
      taskRoles: JSON.parse(String(r.task_roles_json ?? "[]")) as string[],
      secretRef: String(r.secret_ref ?? ""),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    },
    apiKey,
  };
}

// ============================================================
// Custom CSS Themes (Phase 2)
// ============================================================

function mapCustomThemeRow(r: Record<string, unknown>): CustomThemeRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ""),
    primaryColor: String(r.primary_color ?? "#16694f"),
    fontSize: Number(r.font_size ?? 15),
    cssText: String(r.css_text ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listCustomThemes(): CustomThemeRecord[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM custom_themes ORDER BY updated_at DESC`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapCustomThemeRow);
}

export function getCustomTheme(id: string): CustomThemeRecord | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM custom_themes WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapCustomThemeRow(row) : null;
}

export function upsertCustomTheme(input: {
  id?: string;
  name: string;
  description?: string;
  primaryColor?: string;
  fontSize?: number;
  cssText: string;
}): CustomThemeRecord {
  const db = getDb();
  const ts = nowIso();
  const id =
    input.id && input.id.startsWith("custom_") ? input.id : newId("custom");
  const existing = getCustomTheme(id);
  const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(input.primaryColor ?? "")
    ? String(input.primaryColor)
    : "#16694f";
  const safeSize = Math.max(12, Math.min(22, Math.round(input.fontSize || 15)));

  if (existing) {
    db.prepare(
      `UPDATE custom_themes
       SET name = ?, description = ?, primary_color = ?, font_size = ?, css_text = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.name.trim(),
      (input.description ?? "").trim(),
      safeColor,
      safeSize,
      input.cssText,
      ts,
      id
    );
  } else {
    db.prepare(
      `INSERT INTO custom_themes (id, name, description, primary_color, font_size, css_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.name.trim(),
      (input.description ?? "").trim(),
      safeColor,
      safeSize,
      input.cssText,
      ts,
      ts
    );
  }

  return getCustomTheme(id)!;
}

export function deleteCustomTheme(id: string): boolean {
  const db = getDb();
  const res = db.prepare(`DELETE FROM custom_themes WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

// ============================================================
// Local Drafts (with optimistic revision concurrency control - R05)
// ============================================================

export function getCreatorPreferences() {
  const row = getDb().prepare("SELECT preferences_json FROM creator_preferences WHERE id = 1").get();
  return row ? mergePreferences(DEFAULT_CREATOR_PREFERENCES, JSON.parse(String(row.preferences_json)))
    : DEFAULT_CREATOR_PREFERENCES;
}

export function saveCreatorPreferences(patch: unknown) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const preferences = mergePreferences(getCreatorPreferences(), patch);
    db.prepare(`INSERT INTO creator_preferences (id, preferences_json) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET preferences_json = excluded.preferences_json`).run(JSON.stringify(preferences));
    db.exec("COMMIT");
    return preferences;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function mapDraftRow(r: Record<string, unknown>): LocalDraft {
  return {
    id: String(r.id),
    sourceType: String(r.source_type) as DraftSourceType,
    sourceRef: r.source_ref_json
      ? (JSON.parse(String(r.source_ref_json)) as DraftSourceRef)
      : null,
    revision: Number(r.revision),
    title: String(r.title ?? ""),
    author: String(r.author ?? ""),
    digest: String(r.digest ?? ""),
    coverAssetId: r.cover_asset_id ? String(r.cover_asset_id) : null,
    markdown: String(r.markdown ?? ""),
    htmlRefined:
      r.html_refined !== null && r.html_refined !== undefined
        ? String(r.html_refined)
        : null,
    activeMode: (r.active_mode === "html" ? "html" : "markdown") as EditMode,
    htmlBaseRevision:
      r.html_base_revision !== null && r.html_base_revision !== undefined
        ? Number(r.html_base_revision)
        : null,
    themeId: String(r.theme_id ?? "wechat-green") as ThemeId,
    themePrimaryColor: String(r.theme_primary_color ?? "#07c160"),
    themeFontSize: Number(r.theme_font_size ?? 15),
    externalLinksAsFootnotes: Boolean(r.external_links_as_footnotes),
    warnings: JSON.parse(String(r.warnings_json ?? "[]")) as DraftWarning[],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listDrafts(): LocalDraft[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM drafts WHERE trashed_at IS NULL ORDER BY updated_at DESC`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapDraftRow);
}

export function listDraftSummaries(search: DraftSearch): DraftSummaryPage {
  const db = getDb();
  const visibility = search.trash ? "trashed_at IS NOT NULL" : "trashed_at IS NULL";
  const conditions = [visibility];
  const params: string[] = [];
  if (search.source === "notion") conditions.push("source_type IN ('notion_db', 'notion_page')");
  if (search.source === "local") conditions.push("source_type = 'local'");
  if (search.category) {
    conditions.push("category = ?");
    params.push(search.category);
  }
  if (search.tag) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ?)");
    params.push(search.tag);
  }
  const query = search.query.trim().toLowerCase();
  if (query) {
    conditions.push(`(instr(draft_fold(title), ?) > 0 OR instr(draft_fold(author), ?) > 0
      OR instr(draft_fold(digest), ?) > 0 OR instr(draft_fold(category), ?) > 0
      OR EXISTS (SELECT 1 FROM json_each(tags_json) WHERE instr(draft_fold(value), ?) > 0))`);
    params.push(query, query, query, query, query);
  }
  const where = "WHERE " + conditions.join(" AND ");
  const counts = db.prepare("SELECT count(*) AS n, count(trashed_at) AS trash FROM drafts").get()!;
  const trashCount = Number(counts.trash);
  const total = Number(counts.n) - trashCount;
  const matching = conditions.length === 1
    ? (search.trash ? trashCount : total)
    : Number(db.prepare(`SELECT count(*) AS n FROM drafts ${where}`).get(...params)?.n);
  const { pageSize } = search;
  const page = Math.min(search.page, Math.max(1, Math.ceil(matching / pageSize)));
  const order = search.trash ? "trashed_at DESC" : search.recent ? "updated_at DESC" : "pinned DESC, updated_at DESC";
  const rows = db.prepare(`
    SELECT id, revision, substr(title, 1, 220) AS title, substr(author, 1, 64) AS author,
      substr(digest, 1, 180) AS digest, source_type AS sourceType,
      cover_asset_id AS coverAssetId, updated_at AS updatedAt,
      pinned, category, tags_json AS tags, trashed_at AS trashedAt,
      EXISTS (SELECT 1 FROM draft_recovery r WHERE r.draft_id = drafts.id AND r.content_json IS NOT NULL) AS hasRecovery
    FROM drafts ${where} ORDER BY ${order}, rowid DESC LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize);
  const items = rows.map((row) => ({
    ...row, pinned: Boolean(row.pinned), hasRecovery: Boolean(row.hasRecovery), tags: JSON.parse(String(row.tags)),
  })) as DraftSummaryPage["items"];
  const categories = search.recent ? [] : db.prepare(`SELECT DISTINCT category FROM drafts
    WHERE ${visibility} AND category != '' ORDER BY category LIMIT 100`).all().map((row) => String(row.category));
  const tags = search.recent ? [] : db.prepare(`SELECT DISTINCT value FROM drafts, json_each(tags_json)
    WHERE ${visibility} ORDER BY value LIMIT 100`).all().map((row) => String(row.value));
  return { items, total, matching, trashCount, categories, tags, page, pageSize };
}

/** Match a whole Notion result page. Prefer the latest local edit for legacy duplicates. */
export function findNotionImports(sourceId: string, pageIds: string[]): Map<string, ImportedDraftLink> {
  const links = new Map<string, ImportedDraftLink>();
  if (!pageIds.length) return links;
  const rows = getDb().prepare(`
    SELECT requested.value AS pageId, d.id, substr(d.title, 1, 220) AS title, d.updated_at, d.trashed_at
    FROM drafts d JOIN json_each(?) requested
      ON lower(replace(json_extract(d.source_ref_json, '$.pageId'), '-', ''))
        = lower(replace(requested.value, '-', ''))
    WHERE d.source_type IN ('notion_page', 'notion_db')
      AND json_extract(d.source_ref_json, '$.notionSourceId') = ?
    ORDER BY (d.trashed_at IS NULL) DESC, d.updated_at DESC, d.rowid DESC
  `).all(JSON.stringify(pageIds), sourceId);
  for (const row of rows) {
    const pageId = String(row.pageId);
    if (!links.has(pageId)) {
      links.set(pageId, { id: String(row.id), title: String(row.title), updatedAt: String(row.updated_at),
        ...(row.trashed_at ? { trashed: true } : {}) });
    }
  }
  return links;
}

export function notionImportConflict(sourceId: string, pageId: string, copyOfDraftId?: string) {
  const existing = findNotionImports(sourceId, [pageId]).get(pageId);
  // A stale copy confirmation must not become a new linked import.
  return existing?.id === copyOfDraftId ? null : { existingDraft: existing ?? null };
}

/** One SQLite read snapshot; do not materialize an entire article library in memory. */
export function* iterateArchiveDrafts(selection?: DraftSelection[]) {
  const select = `SELECT d.id, d.revision, d.title, d.author, d.digest, d.cover_asset_id, d.markdown,
    d.html_refined, d.active_mode, d.theme_id, d.theme_primary_color, d.theme_font_size,
    d.external_links_as_footnotes, d.warnings_json, d.category, d.tags_json, d.pinned FROM drafts d`;
  const rows = selection
    ? getDb().prepare(`${select} JOIN json_each(?) chosen
        ON d.id = json_extract(chosen.value,'$.id') AND d.revision = json_extract(chosen.value,'$.revision')
        WHERE d.trashed_at IS NULL ORDER BY chosen.key`).iterate(JSON.stringify(selection))
    : getDb().prepare(`${select} WHERE d.trashed_at IS NULL ORDER BY d.updated_at, d.rowid`).iterate();
  for (const row of rows) {
    const draft = mapDraftRow(row);
    yield { content: draftContent(draft), warnings: draft.warnings,
      category: row.category, tags: JSON.parse(String(row.tags_json)), pinned: Boolean(row.pinned) };
  }
}

export function getDraft(id: string): LocalDraft | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM drafts WHERE id = ? AND trashed_at IS NULL`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapDraftRow(row) : null;
}

export function createDraft(input: {
  sourceType?: DraftSourceType;
  sourceRef?: DraftSourceRef | null;
  title?: string;
  author?: string;
  digest?: string;
  coverAssetId?: string | null;
  markdown?: string;
  htmlRefined?: string | null;
  activeMode?: EditMode;
  themeId?: ThemeId;
  themePrimaryColor?: string;
  themeFontSize?: number;
  externalLinksAsFootnotes?: boolean;
  warnings?: DraftWarning[];
}): LocalDraft {
  const db = getDb();
  const id = newId("draft");
  const ts = nowIso();
  db.prepare(
    `INSERT INTO drafts (
      id, source_type, source_ref_json, revision, title, author, digest,
      cover_asset_id, markdown, html_refined, active_mode, html_base_revision,
      theme_id, theme_primary_color, theme_font_size, external_links_as_footnotes,
      warnings_json, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.sourceType ?? "local",
    input.sourceRef ? JSON.stringify(input.sourceRef) : null,
    input.title ?? "未命名草稿",
    input.author ?? "",
    input.digest ?? "",
    input.coverAssetId ?? null,
    input.markdown ?? "",
    input.htmlRefined ?? null,
    input.activeMode ?? "markdown",
    input.htmlRefined ? 1 : null,
    input.themeId ?? "wechat-green",
    input.themePrimaryColor ?? "#07c160",
    input.themeFontSize ?? 15,
    input.externalLinksAsFootnotes ? 1 : 0,
    JSON.stringify(input.warnings ?? []),
    ts,
    ts
  );
  return getDraft(id)!;
}

/** Snapshots deliberately exclude the source/writeback identity and provider state. */
export function draftContent(draft: LocalDraft) {
  const { title, author, digest, coverAssetId, markdown, htmlRefined, activeMode, themeId,
    themePrimaryColor, themeFontSize, externalLinksAsFootnotes } = draft;
  return { title, author, digest, coverAssetId, markdown, htmlRefined, activeMode, themeId,
    themePrimaryColor, themeFontSize, externalLinksAsFootnotes };
}

export function rememberDraftVersion(draft: LocalDraft): void {
  const db = getDb();
  db.prepare(`INSERT OR IGNORE INTO draft_history (draft_id, revision, saved_at, content_json)
    VALUES (?, ?, ?, ?)`).run(draft.id, draft.revision, draft.updatedAt, JSON.stringify(draftContent(draft)));
  db.prepare(`DELETE FROM draft_history WHERE draft_id = ? AND revision IN (
    SELECT revision FROM draft_history WHERE draft_id = ? ORDER BY revision DESC LIMIT -1 OFFSET 30
  )`).run(draft.id, draft.id);
}

export type UpdateDraftResult =
  | { ok: true; draft: LocalDraft }
  | { ok: false; conflict: true; latest: LocalDraft }
  | { ok: false; notFound: true };

/**
 * Atomic conditional update guarded by expectedRevision (R05).
 */
export function updateDraftWithRevision(
  id: string,
  expectedRevision: number,
  patch: Partial<{
    title: string;
    author: string;
    digest: string;
    coverAssetId: string | null;
    markdown: string;
    htmlRefined: string | null;
    activeMode: EditMode;
    htmlBaseRevision: number | null;
    themeId: ThemeId;
    themePrimaryColor: string;
    themeFontSize: number;
    externalLinksAsFootnotes: boolean;
    warnings: DraftWarning[];
    sourceRef: DraftSourceRef | null;
  }>
): UpdateDraftResult {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getDraft(id);
    if (!current) {
      db.exec("ROLLBACK");
      return { ok: false, notFound: true };
    }
    if (current.revision !== expectedRevision) {
      db.exec("ROLLBACK");
      return { ok: false, conflict: true, latest: current };
    }

    const ts = nowIso();
    rememberDraftVersion(current);
    const nextTitle = patch.title !== undefined ? patch.title : current.title;
    const nextAuthor = patch.author !== undefined ? patch.author : current.author;
    const nextDigest = patch.digest !== undefined ? patch.digest : current.digest;
    const nextCover =
      patch.coverAssetId !== undefined ? patch.coverAssetId : current.coverAssetId;
    const nextMd = patch.markdown !== undefined ? patch.markdown : current.markdown;
    const nextHtml =
      patch.htmlRefined !== undefined ? patch.htmlRefined : current.htmlRefined;
    const nextMode =
      patch.activeMode !== undefined ? patch.activeMode : current.activeMode;
    const nextHtmlBase =
      patch.htmlBaseRevision !== undefined
        ? patch.htmlBaseRevision
        : current.htmlBaseRevision;
    const nextTheme =
      patch.themeId !== undefined ? patch.themeId : current.themeId;
    const nextColor =
      patch.themePrimaryColor !== undefined
        ? patch.themePrimaryColor
        : current.themePrimaryColor;
    const nextFontSize =
      patch.themeFontSize !== undefined
        ? patch.themeFontSize
        : current.themeFontSize;
    const nextFootnotes =
      patch.externalLinksAsFootnotes !== undefined
        ? patch.externalLinksAsFootnotes
        : current.externalLinksAsFootnotes;
    const nextWarnings =
      patch.warnings !== undefined ? patch.warnings : current.warnings;
    const nextSourceRef =
      patch.sourceRef !== undefined ? patch.sourceRef : current.sourceRef;

    const res = db
      .prepare(
        `UPDATE drafts
         SET title = ?, author = ?, digest = ?, cover_asset_id = ?,
             markdown = ?, html_refined = ?, active_mode = ?, html_base_revision = ?,
             theme_id = ?, theme_primary_color = ?, theme_font_size = ?,
             external_links_as_footnotes = ?,
             warnings_json = ?, source_ref_json = ?,
             revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(
        nextTitle,
        nextAuthor,
        nextDigest,
        nextCover,
        nextMd,
        nextHtml,
        nextMode,
        nextHtmlBase,
        nextTheme,
        nextColor,
        nextFontSize,
        nextFootnotes ? 1 : 0,
        JSON.stringify(nextWarnings),
        nextSourceRef ? JSON.stringify(nextSourceRef) : null,
        ts,
        id,
        expectedRevision
      );

    if (Number(res.changes) === 0) {
      const latest = getDraft(id)!;
      db.exec("ROLLBACK");
      return { ok: false, conflict: true, latest };
    }

    const updated = getDraft(id)!;
    db.exec("COMMIT");
    return { ok: true, draft: updated };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function deleteDraft(id: string): boolean {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`DELETE FROM ai_chat_messages WHERE draft_id = ?`).run(id);
    const res = db.prepare(`DELETE FROM drafts WHERE id = ?`).run(id);
    db.exec("COMMIT");
    return Number(res.changes) > 0;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

// ============================================================
// Assets
// ============================================================

function mapAssetRow(r: Record<string, unknown>): AssetRecord {
  return {
    id: String(r.id),
    draftId: r.draft_id ? String(r.draft_id) : null,
    relPath: String(r.rel_path),
    mimeType: String(r.mime_type),
    byteSize: Number(r.byte_size),
    sha256: String(r.sha256),
    sourceType: String(r.source_type) as AssetRecord["sourceType"],
    sourceRef: String(r.source_ref ?? ""),
    available: Boolean(r.available),
    wechatCache: JSON.parse(String(r.wechat_cache_json ?? "{}")) as AssetRecord["wechatCache"],
    createdAt: String(r.created_at),
  };
}

export function insertAsset(input: {
  id?: string;
  draftId?: string | null;
  relPath: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  sourceType: AssetRecord["sourceType"];
  sourceRef?: string;
  available?: boolean;
}): AssetRecord {
  const db = getDb();
  const id = input.id || newId("asset");
  const ts = nowIso();
  db.prepare(
    `INSERT INTO assets (id, draft_id, rel_path, mime_type, byte_size, sha256, source_type, source_ref, available, wechat_cache_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`
  ).run(
    id,
    input.draftId ?? null,
    input.relPath,
    input.mimeType,
    input.byteSize,
    input.sha256,
    input.sourceType,
    input.sourceRef ?? "",
    input.available === false ? 0 : 1,
    ts
  );
  return getAsset(id)!;
}

export function getAsset(id: string): AssetRecord | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM assets WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapAssetRow(row) : null;
}

export function updateAssetWechatCache(
  assetId: string,
  accountId: string,
  entry: { inlineUrl?: string; thumbMediaId?: string }
): void {
  const db = getDb();
  const asset = getAsset(assetId);
  if (!asset) return;
  const nextCache = {
    ...asset.wechatCache,
    [accountId]: {
      ...asset.wechatCache[accountId],
      ...entry,
      uploadedAt: nowIso(),
    },
  };
  db.prepare(`UPDATE assets SET wechat_cache_json = ? WHERE id = ?`).run(
    JSON.stringify(nextCache),
    assetId
  );
}

// ============================================================
// Publish Operations (R03, R07)
// ============================================================

function mapOpRow(r: Record<string, unknown>): PublishOperationRecord {
  const rawAction = r.reconciliation_action ? String(r.reconciliation_action) : null;
  const reconciliationAction: ReconciliationAction =
    rawAction === "linked_verified_draft" ||
    rawAction === "acknowledged_risk_allow_new"
      ? rawAction
      : null;

  return {
    operationId: String(r.operation_id),
    draftId: String(r.draft_id),
    draftRevision: Number(r.draft_revision),
    accountId: String(r.account_id),
    snapshot: JSON.parse(String(r.snapshot_json)) as PublishSnapshot,
    assetResults: JSON.parse(String(r.asset_results_json ?? "[]")) as AssetUploadResult[],
    status: String(r.status) as PublishOperationStatus,
    wechatDraftId: r.wechat_draft_id ? String(r.wechat_draft_id) : null,
    wechatError: r.wechat_error ? String(r.wechat_error) : null,
    writebackStatus: String(r.writeback_status) as WritebackStatus,
    writebackError: r.writeback_error ? String(r.writeback_error) : null,
    reconciliationAction,
    reconciledAt: r.reconciled_at ? String(r.reconciled_at) : null,
    reconciliationNote: r.reconciliation_note ? String(r.reconciliation_note) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function createPublishOperation(input: {
  draftId: string;
  draftRevision: number;
  accountId: string;
  snapshot: PublishSnapshot;
}): PublishOperationRecord {
  const db = getDb();
  const operationId = newId("op");
  const ts = nowIso();
  const writebackStatus: WritebackStatus = input.snapshot.writebackTarget.enabled
    ? "pending"
    : "not_applicable";
  db.prepare(
    `INSERT INTO publish_operations (
      operation_id, draft_id, draft_revision, account_id, snapshot_json,
      asset_results_json, status, wechat_draft_id, wechat_error,
      writeback_status, writeback_error, reconciliation_action, reconciled_at, reconciliation_note,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '[]', 'pending_confirm', NULL, NULL, ?, NULL, NULL, NULL, NULL, ?, ?)`
  ).run(
    operationId,
    input.draftId,
    input.draftRevision,
    input.accountId,
    JSON.stringify(input.snapshot),
    writebackStatus,
    ts,
    ts
  );
  return getPublishOperation(operationId)!;
}

export function getPublishOperation(operationId: string): PublishOperationRecord | null {
  const db = getDb();
  const r = db
    .prepare(`SELECT * FROM publish_operations WHERE operation_id = ?`)
    .get(operationId) as Record<string, unknown> | undefined;
  return r ? mapOpRow(r) : null;
}

// Reconciliation keeps the original unknown status, even when a verified
// WeChat ID still needs a Notion writeback. Do not expose that ID in summaries.
export const OPEN_WRITEBACK_SQL = `((status = 'writeback_failed' OR nullif(wechat_draft_id, '') IS NOT NULL)
  AND writeback_status IN ('pending','failed','ambiguous'))`;

export function publishActivity(page: number, accountId: string, pending: boolean) {
  const db = getDb();
  const conditions = ["status <> 'pending_confirm'"];
  const params: string[] = [];
  if (accountId) {
    conditions.push("account_id = ?");
    params.push(accountId);
  }
  if (pending) conditions.push(`(status IN ('writeback_failed','asset_failed','rejected','draft_created')
    OR (status = 'pending_verification' AND reconciliation_action IS NULL)
    OR ${OPEN_WRITEBACK_SQL})`);
  const where = conditions.join(" AND ");
  const total = Number(db.prepare("SELECT count(*) n FROM publish_operations WHERE " + where).get(...params)?.n);
  const current = Math.min(page, Math.max(1, Math.ceil(total / 10)));
  const items = db.prepare(`SELECT operation_id AS operationId, draft_id AS draftId,
    draft_revision AS revision, status, writeback_status AS writebackStatus,
    ${OPEN_WRITEBACK_SQL} AS needsWriteback,
    substr(json_extract(snapshot_json, '$.accountName'), 1, 80) AS accountName,
    substr(json_extract(snapshot_json, '$.title'), 1, 100) AS title,
    reconciliation_action AS reconciled, updated_at AS updatedAt,
    EXISTS (SELECT 1 FROM drafts d WHERE d.id = draft_id AND d.trashed_at IS NULL) AS available
    FROM publish_operations WHERE ${where} ORDER BY updated_at DESC, rowid DESC LIMIT 10 OFFSET ?`)
    .all(...params, (current - 1) * 10);
  return { items, page: current, total };
}

export function listPublishOperations(draftId?: string): PublishOperationRecord[] {
  const db = getDb();
  const rows = draftId
    ? (db
        .prepare(
          `SELECT * FROM publish_operations WHERE draft_id = ? ORDER BY created_at DESC`
        )
        .all(draftId) as Array<Record<string, unknown>>)
    : (db
        .prepare(`SELECT * FROM publish_operations ORDER BY created_at DESC LIMIT 50`)
        .all() as Array<Record<string, unknown>>);
  return rows.map(mapOpRow);
}

/**
 * Finds blocking in-flight or UNRECONCILED pending_verification operations for (draftId, accountId).
 * Once an operation is reconciled (reconciliation_action IS NOT NULL), it keeps its original
 * 'pending_verification' status while no longer blocking new operations.
 */
export function findBlockingOperations(
  draftId: string,
  accountId: string,
  excludeOperationId?: string
): PublishOperationRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM publish_operations
       WHERE draft_id = ? AND account_id = ?
         AND (
           status IN ('preparing_assets', 'sending')
           OR (status = 'pending_verification' AND reconciliation_action IS NULL)
         )
         ${excludeOperationId ? "AND operation_id != ?" : ""}
       ORDER BY created_at DESC`
    )
    .all(
      ...(excludeOperationId
        ? [draftId, accountId, excludeOperationId]
        : [draftId, accountId])
    ) as Array<Record<string, unknown>>;
  return rows.map(mapOpRow);
}

/**
 * Finds prior confirmed draft creations for (draftId, accountId) to warn user about "另建草稿" (R07).
 */
export function findPriorSucceededOperations(
  draftId: string,
  accountId: string
): PublishOperationRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM publish_operations
       WHERE draft_id = ? AND account_id = ?
         AND wechat_draft_id IS NOT NULL
       ORDER BY created_at DESC`
    )
    .all(draftId, accountId) as Array<Record<string, unknown>>;
  return rows.map(mapOpRow);
}

/**
 * Atomic claim: only the FIRST valid confirm transitions pending_confirm -> preparing_assets (R03).
 */
export function atomicClaimOperation(operationId: string): boolean {
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE publish_operations
       SET status = 'preparing_assets', updated_at = ?
       WHERE operation_id = ? AND status = 'pending_confirm'`
    )
    .run(nowIso(), operationId);
  return Number(res.changes) === 1;
}

/** A manual conclusion is first-write-wins; it does not change the original outcome. */
export function recordPendingReconciliation(
  operationId: string,
  action: NonNullable<ReconciliationAction>,
  note: string,
  wechatDraftId: string | null
): PublishOperationRecord {
  const ts = nowIso();
  const result = getDb().prepare(
    `UPDATE publish_operations
     SET reconciliation_action = ?, reconciled_at = ?, reconciliation_note = ?,
         wechat_draft_id = ?, updated_at = ?
     WHERE operation_id = ? AND status = 'pending_verification' AND reconciliation_action IS NULL`
  ).run(action, ts, note, wechatDraftId, ts, operationId);
  if (Number(result.changes) !== 1) {
    throw new Error("人工核对冲突：记录已处理或不再待核对，不覆盖原记录。");
  }
  return getPublishOperation(operationId)!;
}

export function updatePublishOperation(
  operationId: string,
  patch: Partial<{
    status: PublishOperationStatus;
    assetResults: AssetUploadResult[];
    wechatDraftId: string | null;
    wechatError: string | null;
    writebackStatus: WritebackStatus;
    writebackError: string | null;
  }>
): PublishOperationRecord {
  const db = getDb();
  const current = getPublishOperation(operationId);
  if (!current) {
    throw new Error(`Publish operation not found: ${operationId}`);
  }
  const ts = nowIso();
  db.prepare(
    `UPDATE publish_operations
     SET status = ?,
         asset_results_json = ?,
         wechat_draft_id = ?,
         wechat_error = ?,
         writeback_status = ?,
         writeback_error = ?,
         updated_at = ?
     WHERE operation_id = ?`
  ).run(
    patch.status !== undefined ? patch.status : current.status,
    patch.assetResults !== undefined
      ? JSON.stringify(patch.assetResults)
      : JSON.stringify(current.assetResults),
    patch.wechatDraftId !== undefined ? patch.wechatDraftId : current.wechatDraftId,
    patch.wechatError !== undefined ? patch.wechatError : current.wechatError,
    patch.writebackStatus !== undefined ? patch.writebackStatus : current.writebackStatus,
    patch.writebackError !== undefined ? patch.writebackError : current.writebackError,
    ts,
    operationId
  );
  return getPublishOperation(operationId)!;
}

// ============================================================
// AI Writing Personas (AI Copilot 2.0)
// ============================================================

function mapPersonaRow(r: Record<string, unknown>): AiPersonaRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ""),
    systemPrompt: String(r.system_prompt ?? ""),
    headerSnippet: String(r.header_snippet ?? ""),
    footerSnippet: String(r.footer_snippet ?? ""),
    isDefault: Boolean(r.is_default),
    builtin: false,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listAiPersonas(): AiPersonaRecord[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM ai_personas ORDER BY is_default DESC, updated_at DESC`)
    .all() as Array<Record<string, unknown>>;
  const custom = rows.map(mapPersonaRow);
  return [...custom, ...BUILTIN_AI_PERSONAS];
}

export function getAiPersona(id: string): AiPersonaRecord | null {
  if (!id) return null;
  const builtin = getBuiltinAiPersona(id);
  if (builtin) return builtin;
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM ai_personas WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapPersonaRow(row) : null;
}

export function upsertAiPersona(input: {
  id?: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  headerSnippet?: string;
  footerSnippet?: string;
  isDefault?: boolean;
}): AiPersonaRecord {
  if (input.id && isBuiltinPersonaId(input.id)) {
    throw new Error("内置人设为只读，不能直接修改；请复制为自定义人设后再编辑。");
  }
  const name = (input.name ?? "").trim();
  if (!name) {
    throw new Error("人设名称不能为空。");
  }
  if (name.length > 40) {
    throw new Error("人设名称不能超过 40 字。");
  }
  const description = (input.description ?? "").trim();
  const systemPrompt = (input.systemPrompt ?? "").trim();
  const headerSnippet = input.headerSnippet ?? "";
  const footerSnippet = input.footerSnippet ?? "";
  if (systemPrompt.length > 2000) {
    throw new Error("人设风格指令不能超过 2000 字。");
  }
  if (headerSnippet.length > 2000 || footerSnippet.length > 2000) {
    throw new Error("固定文首或文末卡片内容不能超过 2000 字。");
  }

  const db = getDb();
  const ts = nowIso();
  const id = input.id && input.id.startsWith("persona_") ? input.id : newId("persona");

  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db
      .prepare(`SELECT id FROM ai_personas WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;

    if (input.isDefault) {
      db.prepare(`UPDATE ai_personas SET is_default = 0`).run();
    }

    if (existing) {
      db.prepare(
        `UPDATE ai_personas
         SET name = ?, description = ?, system_prompt = ?, header_snippet = ?, footer_snippet = ?, is_default = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        name,
        description,
        systemPrompt,
        headerSnippet,
        footerSnippet,
        input.isDefault ? 1 : 0,
        ts,
        id
      );
    } else {
      db.prepare(
        `INSERT INTO ai_personas (id, name, description, system_prompt, header_snippet, footer_snippet, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        name,
        description,
        systemPrompt,
        headerSnippet,
        footerSnippet,
        input.isDefault ? 1 : 0,
        ts,
        ts
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  return getAiPersona(id)!;
}

export function deleteAiPersona(id: string): boolean {
  if (isBuiltinPersonaId(id)) {
    throw new Error("内置人设为只读，禁止删除。");
  }
  const db = getDb();
  const res = db.prepare(`DELETE FROM ai_personas WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

// ============================================================
// Draft-scoped Multi-turn AI Chat History (AI Copilot 2.0)
// ============================================================

function mapChatRow(r: Record<string, unknown>): AiChatMessageRecord {
  return {
    id: String(r.id),
    draftId: String(r.draft_id),
    role: r.role === "assistant" ? "assistant" : "user",
    content: String(r.content ?? ""),
    providerName: String(r.provider_name ?? ""),
    modelId: String(r.model_id ?? ""),
    personaId: r.persona_id ? String(r.persona_id) : null,
    createdAt: String(r.created_at),
  };
}

export function listAiChatMessages(draftId: string, limit = 100): AiChatMessageRecord[] {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM ai_chat_messages
       WHERE draft_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(draftId, safeLimit) as Array<Record<string, unknown>>;
  return rows.reverse().map(mapChatRow);
}

export function appendAiChatMessage(input: {
  draftId: string;
  role: "user" | "assistant";
  content: string;
  providerName?: string;
  modelId?: string;
  personaId?: string | null;
}): AiChatMessageRecord {
  const db = getDb();
  const id = newId("chat");
  const ts = nowIso();
  db.prepare(
    `INSERT INTO ai_chat_messages (id, draft_id, role, content, provider_name, model_id, persona_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.draftId,
    input.role,
    input.content,
    input.providerName ?? "",
    input.modelId ?? "",
    input.personaId ?? null,
    ts
  );
  const row = db
    .prepare(`SELECT * FROM ai_chat_messages WHERE id = ?`)
    .get(id) as Record<string, unknown>;
  return mapChatRow(row);
}

export function appendAiChatTurn(
  draftId: string,
  userInput: { content: string; personaId?: string | null },
  assistantInput: {
    content: string;
    providerName: string;
    modelId: string;
    personaId?: string | null;
  }
): { userMessage: AiChatMessageRecord; assistantMessage: AiChatMessageRecord } {
  const db = getDb();
  const userId = newId("chat");
  const assistantId = newId("chat");
  const now = Date.now();
  const userTs = new Date(now).toISOString();
  const assistantTs = new Date(now + 1).toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const stmt = db.prepare(
      `INSERT INTO ai_chat_messages (id, draft_id, role, content, provider_name, model_id, persona_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    stmt.run(
      userId,
      draftId,
      "user",
      userInput.content,
      "",
      "",
      userInput.personaId ?? null,
      userTs
    );
    stmt.run(
      assistantId,
      draftId,
      "assistant",
      assistantInput.content,
      assistantInput.providerName,
      assistantInput.modelId,
      assistantInput.personaId ?? null,
      assistantTs
    );
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  const uRow = db
    .prepare(`SELECT * FROM ai_chat_messages WHERE id = ?`)
    .get(userId) as Record<string, unknown>;
  const aRow = db
    .prepare(`SELECT * FROM ai_chat_messages WHERE id = ?`)
    .get(assistantId) as Record<string, unknown>;
  return {
    userMessage: mapChatRow(uRow),
    assistantMessage: mapChatRow(aRow),
  };
}

export function clearAiChatMessages(draftId: string): number {
  const db = getDb();
  const res = db
    .prepare(`DELETE FROM ai_chat_messages WHERE draft_id = ?`)
    .run(draftId);
  return Number(res.changes);
}
