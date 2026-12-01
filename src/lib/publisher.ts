import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { readAssetBuffer } from "./assets";
import {
  atomicClaimOperation,
  createPublishOperation,
  findBlockingOperations,
  findPriorSucceededOperations,
  getDraft,
  getNotionSourceWithToken,
  getPublishOperation,
  getWechatAccountCredentials,
  recordPendingReconciliation,
  updateAssetWechatCache,
  updatePublishOperation,
} from "./db";
import {
  createOfficialNotionAdapter,
  executeSafeNotionWriteback,
  verifyNotionWritebackTarget,
  type NotionBlocksClient,
} from "./notion";
import { hasWechatBodyContent, renderActiveDraftBody, type RenderResult } from "./renderer";
import {
  redactSecrets,
  safeDownloadImage,
  type SafeFetchOptions,
} from "./security";
import type {
  AssetUploadResult,
  LocalDraft,
  PublishOperationRecord,
  PublishSnapshot,
} from "./types";
import {
  addWechatDraftOnce,
  uploadWechatCoverImage,
  uploadWechatInlineImage,
  type WechatClientOptions,
} from "./wechat";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export const WECHAT_MAX_TITLE_CHARS = 64;
export const WECHAT_MAX_AUTHOR_CHARS = 16;
export const WECHAT_MAX_DIGEST_CHARS = 120;
export const WECHAT_MAX_CONTENT_CHARS = 20_000;
export const WECHAT_MAX_CONTENT_BYTES = 1024 * 1024;

function hashFingerprint(parts: Array<string | boolean | undefined | null>): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex");
}

export function computeAccountConfigFingerprint(creds: {
  id: string;
  name: string;
  appId: string;
  appSecret: string;
}): string {
  return hashFingerprint([creds.id, creds.name, creds.appId, creds.appSecret]);
}

function writebackConfigFingerprint(
  ntn: NonNullable<ReturnType<typeof getNotionSourceWithToken>>
): string {
  const { source, token } = ntn;
  return hashFingerprint([
    source.writebackEnabled, source.id, source.databaseId, source.dataSourceId,
    source.fieldMapping.statusProperty?.trim() ?? "",
    source.fieldMapping.statusPropertyType ?? "status",
    source.targetStatusValue, token,
  ]);
}

function resolveCurrentWritebackTarget(draft: LocalDraft): {
  target: PublishSnapshot["writebackTarget"];
  errors: string[];
} {
  const errors: string[] = [];
  if (
    draft.sourceType === "notion_db" &&
    draft.sourceRef?.notionSourceId &&
    draft.sourceRef?.pageId
  ) {
    const ntn = getNotionSourceWithToken(draft.sourceRef.notionSourceId);
    if (!ntn) {
      const target = {
        enabled: false,
        notionSourceId: draft.sourceRef.notionSourceId,
        pageId: draft.sourceRef.pageId,
        configFingerprint: hashFingerprint([
          "missing",
          draft.sourceRef.notionSourceId,
        ]),
      };
      return { target, errors };
    }
    if (ntn.source.writebackEnabled) {
      const statusProp = ntn.source.fieldMapping.statusProperty?.trim() ?? "";
      const statusType = ntn.source.fieldMapping.statusPropertyType ?? "status";
      if (!statusProp || !ntn.source.targetStatusValue) {
        errors.push(
          "已启用 Notion 状态回写，但状态字段或目标状态值未配置，请修正或关闭回写。"
        );
      }
      const configFingerprint = writebackConfigFingerprint(ntn);
      return {
        target: {
          enabled: true,
          notionSourceId: ntn.source.id,
          pageId: draft.sourceRef.pageId,
          databaseId: ntn.source.databaseId,
          dataSourceId: ntn.source.dataSourceId,
          statusProperty: statusProp,
          statusPropertyType: statusType,
          targetStatusValue: ntn.source.targetStatusValue,
          expectedLastEditedTime: draft.sourceRef.lastEditedTime,
          expectedStatusValue: draft.sourceRef.statusValueAtImport,
          configFingerprint,
        },
        errors,
      };
    }
    return {
      target: {
        enabled: false,
        notionSourceId: ntn.source.id,
        pageId: draft.sourceRef.pageId,
        configFingerprint: hashFingerprint([false, ntn.source.id]),
      },
      errors,
    };
  }

  return {
    target: {
      enabled: false,
      configFingerprint: hashFingerprint([false, "none"]),
    },
    errors,
  };
}

function validateDraftForPublish(
  draft: LocalDraft,
  defaultAuthor = ""
): {
  rendered: RenderResult;
  validationErrors: string[];
  degradedWarnings: string[];
  writebackTarget: PublishSnapshot["writebackTarget"];
} {
  const rendered = renderActiveDraftBody({
    mode: draft.activeMode,
    htmlRefined: draft.htmlRefined,
    markdown: draft.markdown,
    themeId: draft.themeId,
    primaryColor: draft.themePrimaryColor,
    fontSize: draft.themeFontSize,
    externalLinksAsFootnotes: draft.externalLinksAsFootnotes,
  });

  const validationErrors: string[] = [];
  if (!hasWechatBodyContent(rendered)) {
    validationErrors.push("正文为空，请先添加正文或有效图片。");
  }
  if (!draft.title.trim()) {
    validationErrors.push("文章标题不能为空。");
  } else if (draft.title.trim().length > WECHAT_MAX_TITLE_CHARS) {
    validationErrors.push("文章标题超过 64 字限制（不静默截断，请手动精简）。");
  }
  const effectiveAuthor = (draft.author || defaultAuthor || "").trim();
  if (effectiveAuthor.length > WECHAT_MAX_AUTHOR_CHARS) {
    validationErrors.push(
      `作者名称超过微信 16 字上限（当前 ${effectiveAuthor.length} 字，不静默截断，请手动精简）。`
    );
  }
  if (draft.digest.trim().length > WECHAT_MAX_DIGEST_CHARS) {
    validationErrors.push("文章摘要超过 120 字限制（不静默截断，请手动精简）。");
  }
  const htmlCharCount = rendered.html.length;
  const htmlByteSize = Buffer.byteLength(rendered.html, "utf8");
  if (htmlCharCount >= WECHAT_MAX_CONTENT_CHARS) {
    validationErrors.push(
      `正文 HTML 字符数已达到或超过微信草稿箱 20,000 字符上限（当前 ${htmlCharCount} 字符，不静默截断，请精简正文或分篇发布）。`
    );
  }
  if (htmlByteSize >= WECHAT_MAX_CONTENT_BYTES) {
    validationErrors.push(
      `正文 HTML 体积已达到或超过微信草稿箱 1MB 上限（当前 ${(htmlByteSize / 1024).toFixed(1)} KB，请精简正文）。`
    );
  }
  if (!draft.coverAssetId) {
    validationErrors.push("缺少文章封面图，请先上传或设置封面图后再推稿。");
  } else {
    try {
      readAssetBuffer(draft.coverAssetId);
    } catch {
      validationErrors.push("封面资源不存在或不可读取，请重新上传。");
    }
  }
  rendered.inlineImageRefs.forEach((ref, index) => {
    const where = `正文第 ${index + 1} 张图片`;
    if (ref.startsWith("asset://")) {
      try {
        readAssetBuffer(ref.slice("asset://".length));
      } catch {
        validationErrors.push(`${where}的本地资源不存在或不可读取，请重新插入。`);
      }
    } else if (!/^https?:\/\//i.test(ref)) {
      validationErrors.push(`${where}不是有效的远程或本地资源引用。`);
    }
  });

  const allWarnings = [...draft.warnings, ...rendered.warnings];
  for (const w of allWarnings.filter((x) => x.blocking)) {
    validationErrors.push(w.message);
  }

  const degradedWarnings = allWarnings
    .filter((x) => !x.blocking)
    .map((x) => x.message);

  const wb = resolveCurrentWritebackTarget(draft);
  validationErrors.push(...wb.errors);

  return {
    rendered,
    validationErrors,
    degradedWarnings,
    writebackTarget: wb.target,
  };
}

export interface PreparePublishResult {
  operation: PublishOperationRecord;
  requiresRepublishConfirm: boolean;
  priorDraftIds: string[];
  validationErrors: string[];
  degradedWarnings: string[];
}

/**
 * Step 1 (Pre-confirm):
 * Validates saved draft revision, builds immutable snapshot with config fingerprints,
 * and persists operation_id BEFORE user confirms push.
 */
export async function preparePublishOperation(
  params: { draftId: string; expectedRevision: number; accountId: string; confirmDegradedContent?: boolean },
  deps: Pick<ExecutePublishDeps, "notionClientFactory"> = {}
): Promise<PreparePublishResult> {
  const draft = getDraft(params.draftId);
  if (!draft) {
    throw new Error("本地草稿不存在。");
  }
  if (draft.revision !== params.expectedRevision) {
    throw new Error(
      `草稿版本已变更（当前 v${draft.revision}，请求 v${params.expectedRevision}），请先保存或刷新后再确认推稿。`
    );
  }

  const creds = getWechatAccountCredentials(params.accountId);
  if (!creds) {
    throw new Error("所选公众号账号不存在或尚未配置 AppSecret。");
  }

  const blockingOps = findBlockingOperations(draft.id, creds.id);
  if (blockingOps.length > 0) {
    const first = blockingOps[0];
    throw new Error(
      `当前草稿在该公众号下已有进行中或待核对的操作 (${first.operationId}, 状态: ${first.status})，请先核对处理后再另建。`
    );
  }

  const { rendered, validationErrors, degradedWarnings, writebackTarget } =
    validateDraftForPublish(draft, creds.defaultAuthor);

  if (validationErrors.length === 0 && writebackTarget.enabled &&
      writebackTarget.notionSourceId && writebackTarget.pageId &&
      writebackTarget.statusProperty && writebackTarget.targetStatusValue) {
    const ntn = getNotionSourceWithToken(writebackTarget.notionSourceId);
    if (!ntn) {
      throw new Error("Notion 连接配置已变化，旧确认已失效。");
    }
    try {
      await verifyNotionWritebackTarget({
        client: deps.notionClientFactory?.(ntn.token) ?? createOfficialNotionAdapter(ntn.token),
        pageId: writebackTarget.pageId,
        databaseId: writebackTarget.databaseId,
        dataSourceId: writebackTarget.dataSourceId,
        statusProperty: writebackTarget.statusProperty,
        statusPropertyType: writebackTarget.statusPropertyType ?? "status",
        targetStatusValue: writebackTarget.targetStatusValue,
      });
    } catch (err) {
      validationErrors.push(`Notion 回写预检失败：${redactSecrets((err as Error).message)}`);
    }
    const now = getNotionSourceWithToken(writebackTarget.notionSourceId);
    if (!now || writebackConfigFingerprint(now) !== writebackTarget.configFingerprint ||
        getDraft(draft.id)?.revision !== draft.revision) {
      throw new Error("草稿或 Notion 连接在预检期间发生变化，旧确认已失效。");
    }
    if (findBlockingOperations(draft.id, creds.id).length > 0) {
      throw new Error("当前草稿在该公众号出现进行中或待核对的推稿，请先处理。");
    }
  }

  const snapshot: PublishSnapshot = {
    draftId: draft.id,
    draftRevision: draft.revision,
    accountId: creds.id,
    accountName: creds.name,
    accountAppId: creds.appId,
    accountConfigFingerprint: computeAccountConfigFingerprint(creds),
    title: draft.title.trim(),
    author: (draft.author || creds.defaultAuthor || "").trim(),
    digest: draft.digest.trim(),
    activeMode: draft.activeMode,
    themeId: draft.themeId,
    themePrimaryColor: draft.themePrimaryColor,
    themeFontSize: draft.themeFontSize,
    externalLinksAsFootnotes: draft.externalLinksAsFootnotes,
    sanitizedHtml: rendered.html,
    coverAssetId: draft.coverAssetId,
    inlineImageRefs: rendered.inlineImageRefs,
    validationErrors,
    degradedWarnings,
    hasDegradedWarningsConfirmed: Boolean(params.confirmDegradedContent),
    writebackTarget,
  };

  const priorOps = findPriorSucceededOperations(draft.id, creds.id);
  const operation = createPublishOperation({
    draftId: draft.id,
    draftRevision: draft.revision,
    accountId: creds.id,
    snapshot,
  });

  return {
    operation,
    requiresRepublishConfirm: priorOps.length > 0,
    priorDraftIds: priorOps
      .map((o) => o.wechatDraftId)
      .filter((x): x is string => Boolean(x)),
    validationErrors,
    degradedWarnings,
  };
}

export interface ExecutePublishDeps {
  wechatOptions?: WechatClientOptions;
  imageFetchOptions?: SafeFetchOptions;
  notionClientFactory?: (token: string) => NotionBlocksClient;
  beforePersistSending?: () => void;
  beforePersistDraftId?: (mediaId: string) => void;
}

export interface ExecutePublishResult {
  operation: PublishOperationRecord;
  duplicate: boolean;
}

/**
 * Step 2 (Confirm & Execute):
 * - Server-side enforcement of ALL validationErrors and degradedWarnings BEFORE any asset upload or draft/add.
 * - Invalidates old confirmations if target WeChat account or Notion writeback config changed after prepare.
 * - Enforces R01 (hard image gate), R02 (no draft/add retry), R03 (persist-before-send & persist-id-before-writeback), R07.
 */
export async function executePublishOperation(
  params: {
    operationId: string;
    confirmCreateNewDraft?: boolean;
    confirmDegradedContent?: boolean;
  },
  deps: ExecutePublishDeps = {}
): Promise<ExecutePublishResult> {
  const existing = getPublishOperation(params.operationId);
  if (!existing) {
    throw new Error(`推稿操作不存在: ${params.operationId}`);
  }

  // If this operation_id was already claimed/executed, return existing record without creating a new draft (R03, R07)
  if (existing.status !== "pending_confirm") {
    return { operation: existing, duplicate: true };
  }

  // Re-check blocking operations excluding self
  const blocking = findBlockingOperations(
    existing.draftId,
    existing.accountId,
    existing.operationId
  );
  if (blocking.length > 0) {
    throw new Error(
      `存在进行中或待核对的操作 (${blocking[0].operationId})，阻止重复建稿。`
    );
  }

  // Re-check if this draft was already pushed to this account -> requires explicit "另建草稿" confirmation (R07)
  const prior = findPriorSucceededOperations(existing.draftId, existing.accountId);
  if (prior.length > 0 && !params.confirmCreateNewDraft) {
    throw new Error(
      "该草稿已成功推送到此公众号，再次推送将「另建草稿」而非更新原草稿；请先勾选确认“另建草稿”。"
    );
  }

  // Re-read draft and check revision
  const currentDraft = getDraft(existing.draftId);
  if (!currentDraft) {
    throw new Error("本地草稿已不存在，旧确认已失效。");
  }
  if (currentDraft.revision !== existing.draftRevision) {
    throw new Error(
      `草稿在确认后已保存新版本（v${currentDraft.revision} != v${existing.draftRevision}），旧确认已失效，请重新确认。`
    );
  }

  // P1 Fix #2: Server-side validation & degraded-content gate BEFORE ANY asset upload or draft/add!
  const snapshot = existing.snapshot;
  const credsForValidation = getWechatAccountCredentials(existing.accountId);
  const rechecked = validateDraftForPublish(
    currentDraft,
    credsForValidation?.defaultAuthor ?? ""
  );
  const combinedErrors = Array.from(
    new Set([...(snapshot.validationErrors ?? []), ...rechecked.validationErrors])
  );
  if (combinedErrors.length > 0) {
    throw new Error(`推稿前服务端校验未通过：${combinedErrors.join("；")}`);
  }
  if (snapshot.sanitizedHtml !== rechecked.rendered.html) {
    throw new Error("正文渲染结果已变化，旧确认已失效，请重新确认再推稿。");
  }

  const combinedDegraded = Array.from(
    new Set([...(snapshot.degradedWarnings ?? []), ...rechecked.degradedWarnings])
  );
  if (
    combinedDegraded.length > 0 &&
    !params.confirmDegradedContent &&
    !snapshot.hasDegradedWarningsConfirmed
  ) {
    throw new Error(
      `存在 ${combinedDegraded.length} 条非图片内容降级/提示，必须由用户明确确认后才可执行推稿。`
    );
  }

  // P1 Fix #3: Verify target WeChat account configuration has NOT changed since confirmation!
  const creds = getWechatAccountCredentials(existing.accountId);
  if (!creds) {
    throw new Error("目标公众号凭据已失效或被删除，旧确认已失效，请重新配置并确认。");
  }
  const currentAccountFingerprint = computeAccountConfigFingerprint(creds);
  if (currentAccountFingerprint !== snapshot.accountConfigFingerprint) {
    throw new Error(
      "目标公众号配置（名称、AppID 或 AppSecret）已在确认后变更，旧确认已失效，请重新确认后再推稿。"
    );
  }

  // P1 Fix #3: Verify Notion writeback configuration has NOT changed since confirmation!
  if (
    rechecked.writebackTarget.configFingerprint !==
      snapshot.writebackTarget.configFingerprint
  ) {
    throw new Error(
      "Notion 状态回写配置已在确认后变更，旧确认已失效，请重新确认后再推稿。"
    );
  }

  // Atomic claim: prevents double-click / concurrent execution (R03)
  const claimed = atomicClaimOperation(existing.operationId);
  if (!claimed) {
    return {
      operation: getPublishOperation(existing.operationId)!,
      duplicate: true,
    };
  }

  const assetResults: AssetUploadResult[] = [];
  const wechatCreds = {
    accountId: creds.id,
    appId: creds.appId,
    appSecret: creds.appSecret,
  };

  // ============================================================
  // HARD IMAGE GATE (R01)
  // ============================================================
  let thumbMediaId: string | null = null;
  let finalHtml = snapshot.sanitizedHtml;
  let assetGateFailedReason: string | null = null;

  if (!snapshot.coverAssetId) {
    assetGateFailedReason = "缺少必需的封面图（coverAssetId 为空）。";
    assetResults.push({
      ref: "cover:missing",
      role: "cover",
      status: "failed",
      error: assetGateFailedReason,
    });
  } else {
    try {
      const { asset, buffer } = readAssetBuffer(snapshot.coverAssetId);
      const ext = MIME_TO_EXT[asset.mimeType] ?? "png";
      const uploaded = await uploadWechatCoverImage(
        wechatCreds,
        {
          buffer,
          mimeType: asset.mimeType,
          filename: `cover_${asset.id}.${ext}`,
        },
        deps.wechatOptions
      );
      thumbMediaId = uploaded.mediaId;
      updateAssetWechatCache(asset.id, creds.id, {
        thumbMediaId: uploaded.mediaId,
      });
      assetResults.push({
        ref: `asset://${asset.id}`,
        role: "cover",
        status: "confirmed",
        thumbMediaId: uploaded.mediaId,
      });
    } catch (err) {
      const msg = redactSecrets((err as Error).message);
      assetGateFailedReason = `封面图上传失败：${msg}`;
      assetResults.push({
        ref: `asset://${snapshot.coverAssetId}`,
        role: "cover",
        status: "failed",
        error: msg,
      });
    }
  }

  if (!assetGateFailedReason) {
    const $ = cheerio.load(snapshot.sanitizedHtml, null, false);
    const imgElements = $("img").toArray();

    for (let i = 0; i < imgElements.length; i++) {
      const el = imgElements[i];
      const src = ($(el).attr("src") ?? "").trim();
      const loc = `正文第 ${i + 1} 张图片`;

      if (!src) {
        assetGateFailedReason = `${loc} 缺少有效的图片地址。`;
        assetResults.push({
          ref: `inline#${i + 1}:empty`,
          role: "inline",
          status: "failed",
          error: assetGateFailedReason,
        });
        break;
      }

      try {
        let buffer: Buffer;
        let mimeType: string;
        let assetIdForCache: string | null = null;

        if (src.startsWith("asset://")) {
          const assetId = src.slice("asset://".length);
          const loaded = readAssetBuffer(assetId);
          buffer = loaded.buffer;
          mimeType = loaded.asset.mimeType;
          assetIdForCache = loaded.asset.id;
        } else if (/^https?:\/\//i.test(src)) {
          const downloaded = await safeDownloadImage(src, deps.imageFetchOptions);
          buffer = downloaded.buffer;
          mimeType = downloaded.mimeType;
        } else {
          throw new Error(`不支持的图片协议或引用：${src}`);
        }

        const ext = MIME_TO_EXT[mimeType] ?? "png";
        const uploaded = await uploadWechatInlineImage(
          wechatCreds,
          {
            buffer,
            mimeType,
            filename: `inline_${i + 1}.${ext}`,
          },
          deps.wechatOptions
        );

        $(el).attr("src", uploaded.url);
        if (assetIdForCache) {
          updateAssetWechatCache(assetIdForCache, creds.id, {
            inlineUrl: uploaded.url,
          });
        }

        assetResults.push({
          ref: src,
          role: "inline",
          status: "confirmed",
          wechatUrl: uploaded.url,
        });
      } catch (err) {
        const msg = redactSecrets((err as Error).message);
        assetGateFailedReason = `${loc} 处理或上传失败：${msg}`;
        assetResults.push({
          ref: redactSecrets(src),
          role: "inline",
          status: "failed",
          error: msg,
        });
        break;
      }
    }

    if (!assetGateFailedReason) {
      finalHtml = $.html();
      const finalCharCount = finalHtml.length;
      const finalByteSize = Buffer.byteLength(finalHtml, "utf8");
      if (finalCharCount >= WECHAT_MAX_CONTENT_CHARS) {
        assetGateFailedReason = `替换微信图床链接后，正文 HTML 字符数已达到或超过微信草稿箱 20,000 字符上限（当前 ${finalCharCount} 字符），已阻止建稿。`;
      } else if (finalByteSize >= WECHAT_MAX_CONTENT_BYTES) {
        assetGateFailedReason = `替换微信图床链接后，正文 HTML 体积已达到或超过微信草稿箱 1MB 上限（当前 ${(finalByteSize / 1024).toFixed(1)} KB），已阻止建稿。`;
      }
    }
  }

  if (assetGateFailedReason || !thumbMediaId) {
    const failedOp = updatePublishOperation(existing.operationId, {
      status: "asset_failed",
      assetResults,
      wechatError: assetGateFailedReason ?? "缺少有效的封面 media_id，已阻止建稿。",
    });
    return { operation: failedOp, duplicate: false };
  }

  // ============================================================
  // PERSIST 'sending' STATE BEFORE CALLING draft/add (R03)
  // ============================================================
  try {
    if (deps.beforePersistSending) {
      deps.beforePersistSending();
    }
    updatePublishOperation(existing.operationId, {
      status: "sending",
      assetResults,
    });
  } catch (err) {
    const failedOp = updatePublishOperation(existing.operationId, {
      status: "asset_failed",
      assetResults,
      wechatError: `发送前状态落盘失败，未调用 draft/add：${redactSecrets(
        (err as Error).message
      )}`,
    });
    return { operation: failedOp, duplicate: false };
  }

  // ============================================================
  // CALL cgi-bin/draft/add ONCE (NO AUTO RETRY)
  // ============================================================
  const outcome = await addWechatDraftOnce(
    wechatCreds,
    {
      title: snapshot.title,
      author: snapshot.author,
      digest: snapshot.digest,
      content: finalHtml,
      thumbMediaId,
    },
    deps.wechatOptions
  );

  if (outcome.kind === "rejected") {
    const rejectedOp = updatePublishOperation(existing.operationId, {
      status: "rejected",
      wechatError: outcome.message,
    });
    return { operation: rejectedOp, duplicate: false };
  }

  if (outcome.kind === "ambiguous") {
    const pendingOp = updatePublishOperation(existing.operationId, {
      status: "pending_verification",
      wechatError: outcome.message,
    });
    return { operation: pendingOp, duplicate: false };
  }

  // ============================================================
  // PERSIST media_id ATOMICALLY BEFORE NOTION WRITEBACK (R03)
  // ============================================================
  if (deps.beforePersistDraftId) {
    deps.beforePersistDraftId(outcome.mediaId);
  }

  let opAfterCreate = updatePublishOperation(existing.operationId, {
    status: "draft_created",
    wechatDraftId: outcome.mediaId,
    wechatError: null,
  });

  if (!snapshot.writebackTarget.enabled) {
    opAfterCreate = updatePublishOperation(existing.operationId, {
      status: "completed",
      writebackStatus: "not_applicable",
    });
    return { operation: opAfterCreate, duplicate: false };
  }

  const finalOp = await runWritebackForOperation(opAfterCreate, deps);
  return { operation: finalOp, duplicate: false };
}

/**
 * Runs or retries ONLY Notion writeback for an operation that ALREADY has a persisted wechatDraftId.
 * Re-validates that Notion writeback is still enabled and configuration has NOT changed (P1 #3).
 * NEVER re-calls draft/add (R03).
 */
export async function runWritebackForOperation(
  op: PublishOperationRecord,
  deps: Pick<ExecutePublishDeps, "notionClientFactory"> = {}
): Promise<PublishOperationRecord> {
  if (!op.wechatDraftId) {
    throw new Error("未确认微信草稿 ID，禁止执行 Notion 状态回写。");
  }
  const wb = op.snapshot.writebackTarget;
  if (!wb.enabled || !wb.notionSourceId || !wb.pageId || !wb.statusProperty || !wb.targetStatusValue) {
    return updatePublishOperation(op.operationId, {
      status: op.status === "pending_verification" ? "pending_verification" : "completed",
      writebackStatus: "not_applicable",
    });
  }

  const ntn = getNotionSourceWithToken(wb.notionSourceId);
  if (!ntn) {
    return updatePublishOperation(op.operationId, {
      status: op.status === "pending_verification" ? "pending_verification" : "writeback_failed",
      writebackStatus: "skipped_conflict",
      writebackError: "Notion 来源配置已删除或 Token 缺失，已跳过回写（微信草稿不受影响）。",
    });
  }

  // P1 Fix #3: Re-check whether writeback is still enabled and config still matches snapshot!
  if (!ntn.source.writebackEnabled) {
    return updatePublishOperation(op.operationId, {
      status: op.status === "pending_verification" ? "pending_verification" : "writeback_failed",
      writebackStatus: "skipped_conflict",
      writebackError: "Notion 状态回写配置已关闭，已跳过回写（微信草稿不受影响）。",
    });
  }

  if (writebackConfigFingerprint(ntn) !== wb.configFingerprint) {
    return updatePublishOperation(op.operationId, {
      status: op.status === "pending_verification" ? "pending_verification" : "writeback_failed",
      writebackStatus: "skipped_conflict",
      writebackError:
        "Notion 回写字段或目标状态配置已在确认后变更，旧确认已失效，已跳过回写（请人工核对）。",
    });
  }

  const client = deps.notionClientFactory
    ? deps.notionClientFactory(ntn.token)
    : createOfficialNotionAdapter(ntn.token);

  const wbRes = await executeSafeNotionWriteback({
    client,
    pageId: wb.pageId,
    statusProperty: wb.statusProperty,
    statusPropertyType: wb.statusPropertyType ?? "status",
    targetStatusValue: wb.targetStatusValue,
    expectedLastEditedTime: wb.expectedLastEditedTime,
    expectedStatusValue: wb.expectedStatusValue,
    isConfigCurrent: () => {
      const current = getNotionSourceWithToken(ntn.source.id);
      return Boolean(current?.source.writebackEnabled && writebackConfigFingerprint(current) === wb.configFingerprint);
    },
  });

  const nextStatus =
    op.status === "pending_verification"
      ? "pending_verification"
      : wbRes.status === "succeeded"
        ? "completed"
        : "writeback_failed";

  return updatePublishOperation(op.operationId, {
    status: nextStatus,
    writebackStatus: wbRes.status,
    writebackError: wbRes.status === "succeeded" ? null : wbRes.message,
  });
}

export function getReconciliationWechatCredentials(op: PublishOperationRecord) {
  const creds = getWechatAccountCredentials(op.accountId);
  return creds && creds.appId === op.snapshot.accountAppId ? creds : null;
}

/** Manual reconciliation never changes the original unknown result. */
export function reconcilePendingOperation(params: {
  operationId: string;
  action: "link_verified_draft" | "acknowledge_risk_allow_new";
  verifiedWechatDraftId?: string;
  riskAcknowledged?: boolean;
  note: string;
}): PublishOperationRecord {
  const op = getPublishOperation(params.operationId);
  if (!op) {
    throw new Error(`操作不存在: ${params.operationId}`);
  }
  if (op.status !== "pending_verification") {
    throw new Error(
      `只有「草稿结果待核对」状态的操作才可人工核对（当前: ${op.status}）。`
    );
  }
  const cleanNote = params.note.trim();
  if (!cleanNote) {
    throw new Error("请填写人工核对说明。");
  }
  if (params.action === "link_verified_draft") {
    const draftId = params.verifiedWechatDraftId?.trim() ?? "";
    if (!draftId) {
      throw new Error("关联已有草稿时必须提供核实后的微信草稿 media_id。");
    }
    if (!getReconciliationWechatCredentials(op)) {
      throw new Error("公众号配置冲突：请恢复原始 AppID 后再关联草稿。");
    }
    return recordPendingReconciliation(op.operationId, "linked_verified_draft", cleanNote, draftId);
  }

  if (params.action !== "acknowledge_risk_allow_new" || params.riskAcknowledged !== true) {
    throw new Error("请选定核对动作并明确确认承担重复建稿风险。");
  }
  return recordPendingReconciliation(
    op.operationId, "acknowledged_risk_allow_new", `自担重复风险允许另建：${cleanNote}`, null
  );
}
