export type EditMode = "markdown" | "html";

export type DraftSourceType = "local" | "notion_db" | "notion_page";

export type BuiltinThemeId =
  | "minimal-mono"
  | "wechat-green"
  | "tech-blue"
  | "warm-magazine"
  | "claude-editorial"
  | "dark-code"
  | "pine-journal"
  | "rose-feature"
  | "indigo-brief"
  | "sand-notes"
  | "slate-report"
  | "ocean-columns";

export type ThemeId = BuiltinThemeId | (string & {});

export interface CustomThemeRecord {
  id: string;
  name: string;
  description: string;
  primaryColor: string;
  fontSize: number;
  cssText: string;
  createdAt: string;
  updatedAt: string;
}

export type AiTaskType =
  | "polish"
  | "selection_rewrite"
  | "title_digest"
  | "layout_html"
  | "generate_cover"
  | "generate_inline_image";

export interface ParagraphAnchor {
  index: number;
  hash: string;
  excerpt: string;
}

export interface SelectionAnchor {
  from: number;
  to: number;
  selectedTextHash: string;
  excerpt: string;
}

export interface AiPersonaRecord {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  headerSnippet: string;
  footerSnippet: string;
  isDefault: boolean;
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiChatMessageRecord {
  id: string;
  draftId: string;
  role: "user" | "assistant";
  content: string;
  providerName: string;
  modelId: string;
  personaId: string | null;
  createdAt: string;
}

export type ComplianceIssueCategory =
  | "ad_law"
  | "wechat_policy"
  | "ai_cliche"
  | "structure"
  | "logic_fact";

export interface ComplianceIssue {
  id: string;
  source: "local_rule" | "ai_audit";
  severity: "high" | "medium" | "info";
  category: ComplianceIssueCategory;
  matchedText: string;
  message: string;
  suggestion: string;
  line: number;
  column: number;
  length: number;
}

export interface AiCandidateRecord {
  candidateId: string;
  taskType: AiTaskType;
  draftId: string;
  baseRevision: number;
  targetMode: EditMode;
  providerId: string;
  providerName: string;
  modelId: string;
  createdAt: string;
  // Text task payloads
  polishedMarkdown?: string;
  rewrittenSelection?: string;
  selectionAnchor?: SelectionAnchor;
  personaId?: string;
  titles?: Array<{ text: string; length: number; withinLimit: boolean }>;
  digest?: { text: string; length: number; withinLimit: boolean };
  suggestedHtml?: string;
  summaryNote?: string;
  // Image task payloads
  assetId?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  aspectRatio?: number;
  targetAspectRatio?: number;
  aspectMatch?: "exact" | "close" | "mismatch";
  aspectGuidance?: string;
  paragraphAnchor?: ParagraphAnchor;
  promptUsed?: string;
}

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  description: string;
  defaultPrimaryColor: string;
  defaultFontSize: number;
  buildCss: (primaryColor: string, fontSize: number) => string;
}

export interface DraftWarning {
  code:
    | "UNSUPPORTED_BLOCK"
    | "UNAUTHORIZED_CHILD"
    | "COLUMN_DEGRADED"
    | "PAGINATION_INCOMPLETE"
    | "IMAGE_MISSING"
    | "IMAGE_EXPIRED"
    | "HTML_DIVERGED"
    | "UNSUPPORTED_MEDIA_REF";
  message: string;
  location?: string;
  blocking: boolean;
}

export interface HtmlSourceDiagnostic {
  from: number;
  to: number;
  line: number;
  column: number;
  message: string;
  blocking: boolean;
}

export interface WechatAccountRecord {
  id: string;
  name: string;
  appId: string;
  defaultAuthor: string;
  secretRef: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export type WechatReadCheckStage = "local" | "token" | "draft_list";

export type WechatReadCheckCategory =
  | "credentials"
  | "ip_whitelist"
  | "unauthorized"
  | "token_invalid"
  | "upstream";

export interface WechatReadCheckView {
  status: "unverified" | "stale" | "verified" | "failed";
  checkedAt: string | null;
  draftCountAtCheck: number | null;
  errorStage: WechatReadCheckStage | null;
  errorCategory: WechatReadCheckCategory | null;
  errcode: number | null;
  errorMessage: string | null;
}

export interface WechatAccountPublic {
  id: string;
  name: string;
  appId: string;
  appIdMasked: string;
  defaultAuthor: string;
  hasSecret: boolean;
  secretSource: "dpapi" | "env_fallback" | "isolated_mock" | "none";
  isDefault: boolean;
  draftReadCheck: WechatReadCheckView;
  createdAt: string;
  updatedAt: string;
}

export interface NotionFieldMapping {
  titleProperty?: string;
  statusProperty?: string;
  statusPropertyType?: "status" | "select";
  authorProperty?: string;
  digestProperty?: string;
  coverProperty?: string;
}

export interface NotionSourceRecord {
  id: string;
  name: string;
  databaseId: string;
  dataSourceId: string;
  secretRef: string;
  fieldMapping: NotionFieldMapping;
  writebackEnabled: boolean;
  targetStatusValue: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotionSourcePublic {
  id: string;
  name: string;
  databaseId: string;
  dataSourceId: string;
  hasToken: boolean;
  fieldMapping: NotionFieldMapping;
  writebackEnabled: boolean;
  targetStatusValue: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiProviderRecord {
  id: string;
  name: string;
  kind: "openai_compatible" | "gemini";
  baseUrl: string;
  modelId: string;
  taskRoles: string[];
  secretRef: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiProviderPublic {
  id: string;
  name: string;
  kind: "openai_compatible" | "gemini";
  baseUrl: string;
  modelId: string;
  taskRoles: string[];
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DraftSourceRef {
  notionSourceId?: string;
  pageId?: string;
  pageUrl?: string;
  databaseId?: string;
  dataSourceId?: string;
  lastEditedTime?: string;
  statusValueAtImport?: string;
  statusProperty?: string;
  statusPropertyType?: "status" | "select";
}

export interface LocalDraft {
  id: string;
  sourceType: DraftSourceType;
  sourceRef: DraftSourceRef | null;
  revision: number;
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
  createdAt: string;
  updatedAt: string;
}

export type DraftSummary = Pick<LocalDraft,
  "id" | "revision" | "title" | "author" | "digest" | "sourceType" | "coverAssetId" | "updatedAt"
> & {
  pinned: boolean;
  category: string;
  tags: string[];
  trashedAt: string | null;
  hasRecovery: boolean;
};
export type ImportedDraftLink = Pick<DraftSummary, "id" | "title" | "updatedAt"> & {
  trashed?: boolean;
};
export type DraftSelection = Pick<DraftSummary, "id" | "revision">;
export type DraftOperation = "rename" | "copy" | "pin" | "organize" | "trash" | "restore";

export interface DraftSearch {
  query: string;
  source: "all" | "local" | "notion";
  category?: string;
  tag?: string;
  trash?: boolean;
  recent?: boolean;
  page: number;
  pageSize: number;
}

export interface DraftSummaryPage {
  items: DraftSummary[];
  trashCount: number;
  categories: string[];
  tags: string[];
  total: number;
  matching: number;
  page: number;
  pageSize: number;
}

export interface AssetRecord {
  id: string;
  draftId: string | null;
  relPath: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  sourceType: "local_upload" | "notion_file" | "external_url";
  sourceRef: string;
  available: boolean;
  wechatCache: Record<
    string,
    {
      inlineUrl?: string;
      thumbMediaId?: string;
      uploadedAt: string;
    }
  >;
  createdAt: string;
}

export type PublishOperationStatus =
  | "pending_confirm"
  | "preparing_assets"
  | "asset_failed"
  | "sending"
  | "draft_created"
  | "rejected"
  | "pending_verification"
  | "completed"
  | "writeback_failed";

export type WritebackStatus =
  | "not_applicable"
  | "pending"
  | "succeeded"
  | "failed"
  | "skipped_conflict"
  | "ambiguous";

export type ReconciliationAction =
  | "linked_verified_draft"
  | "acknowledged_risk_allow_new"
  | null;

export interface PublishSnapshot {
  draftId: string;
  draftRevision: number;
  accountId: string;
  accountName: string;
  accountAppId: string;
  accountConfigFingerprint: string;
  title: string;
  author: string;
  digest: string;
  activeMode: EditMode;
  themeId: ThemeId;
  themePrimaryColor: string;
  themeFontSize: number;
  externalLinksAsFootnotes?: boolean;
  sanitizedHtml: string;
  coverAssetId: string | null;
  inlineImageRefs: string[];
  validationErrors: string[];
  degradedWarnings: string[];
  hasDegradedWarningsConfirmed: boolean;
  writebackTarget: {
    enabled: boolean;
    notionSourceId?: string;
    pageId?: string;
    databaseId?: string;
    dataSourceId?: string;
    statusProperty?: string;
    statusPropertyType?: "status" | "select";
    targetStatusValue?: string;
    expectedLastEditedTime?: string;
    expectedStatusValue?: string;
    configFingerprint: string;
  };
}

export interface AssetUploadResult {
  ref: string;
  role: "cover" | "inline";
  status: "confirmed" | "failed" | "ambiguous";
  wechatUrl?: string;
  thumbMediaId?: string;
  error?: string;
}

export interface PublishOperationRecord {
  operationId: string;
  draftId: string;
  draftRevision: number;
  accountId: string;
  snapshot: PublishSnapshot;
  assetResults: AssetUploadResult[];
  status: PublishOperationStatus;
  wechatDraftId: string | null;
  wechatError: string | null;
  writebackStatus: WritebackStatus;
  writebackError: string | null;
  reconciliationAction: ReconciliationAction;
  reconciledAt: string | null;
  reconciliationNote: string | null;
  createdAt: string;
  updatedAt: string;
}
