import { type NextRequest, NextResponse } from "next/server";
import { applySelectionRewrite, insertImageAtParagraphAnchor } from "@/lib/ai-router";
import { getAsset, getDraft, updateDraftWithRevision } from "@/lib/db";
import { hasWechatBodyContent, sanitizeAndInspectHtml } from "@/lib/renderer";
import {
  formatWechatHtmlSource,
  redactSecrets,
  validateLocalRequest,
} from "@/lib/security";
import type { AiTaskType, EditMode, ParagraphAnchor, SelectionAnchor } from "@/lib/types";

/**
 * R05 Server-side AI Candidate Application Gate:
 * - Strictly requires draft.revision === baseRevision (no stale overwrite).
 * - Verifies expectedMode (e.g. cannot silently apply markdown polish after switching to HTML).
 * - For inline images, verifies anchored paragraph hash has not moved or changed.
 * - On conflict, returns HTTP 409 with latest draft, keeping candidate intact on client for manual merge.
 */
export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const draftId = String(body.draftId ?? "");
    const baseRevision = Number(body.baseRevision);
    const expectedMode = String(body.expectedMode ?? "") as EditMode;
    const taskType = String(body.taskType ?? "") as AiTaskType;

    if (!draftId || !Number.isInteger(baseRevision) || baseRevision < 1) {
      return NextResponse.json(
        { error: "应用 AI 候选必须提供 draftId 与有效的 baseRevision。" },
        { status: 400 }
      );
    }

    const current = getDraft(draftId);
    if (!current) {
      return NextResponse.json({ error: "草稿不存在。" }, { status: 404 });
    }

    // Strict R05 revision check
    if (current.revision !== baseRevision) {
      return NextResponse.json(
        {
          conflict: true,
          error: `基线版本已变化（候选基于 v${baseRevision}，当前已为 v${current.revision}），禁止自动覆盖；请对比候选内容后手工合并或基于新版本重新生成。`,
          latest: current,
        },
        { status: 409 }
      );
    }

    // Strict R05 mode check for mode-sensitive tasks
    if (
      (taskType === "polish" ||
        taskType === "selection_rewrite" ||
        taskType === "generate_inline_image") &&
      (current.activeMode !== "markdown" ||
        (expectedMode && current.activeMode !== expectedMode))
    ) {
      return NextResponse.json(
        {
          conflict: true,
          error: `编辑模式已切换为 ${current.activeMode.toUpperCase()}，与 AI 候选基线模式不符，禁止自动覆盖。`,
          latest: current,
        },
        { status: 409 }
      );
    }

    if (taskType === "polish") {
      const nextMd = String(body.polishedMarkdown ?? "");
      if (!nextMd.trim()) {
        return NextResponse.json({ error: "润色候选内容为空。" }, { status: 400 });
      }
      const res = updateDraftWithRevision(draftId, baseRevision, {
        markdown: nextMd,
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已发生并发变更，未应用过期 AI 候选。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    if (taskType === "selection_rewrite") {
      const replacement = String(body.rewrittenSelection ?? "");
      if (!replacement.trim()) {
        return NextResponse.json({ error: "局部改写候选内容为空。" }, { status: 400 });
      }
      const anchor = body.selectionAnchor as SelectionAnchor | undefined;
      if (
        !anchor ||
        !Number.isInteger(anchor.from) ||
        !Number.isInteger(anchor.to) ||
        typeof anchor.selectedTextHash !== "string"
      ) {
        return NextResponse.json(
          { error: "应用局部改写必须提供有效的选区锚点 selectionAnchor。" },
          { status: 400 }
        );
      }

      let nextMd: string;
      try {
        nextMd = applySelectionRewrite({
          markdown: current.markdown,
          anchor,
          replacement,
        });
      } catch (anchorErr) {
        return NextResponse.json(
          {
            conflict: true,
            error: (anchorErr as Error).message,
            latest: current,
          },
          { status: 409 }
        );
      }

      const res = updateDraftWithRevision(draftId, baseRevision, {
        markdown: nextMd,
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已发生并发变更，未应用过期局部改写候选。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    if (taskType === "title_digest") {
      const nextTitle =
        body.title !== undefined ? String(body.title).trim() : undefined;
      const nextDigest =
        body.digest !== undefined ? String(body.digest).trim() : undefined;

      if (nextTitle !== undefined && nextTitle.length > 64) {
        return NextResponse.json(
          { error: "所选标题超过 64 字限制（不静默截断，请精简后再应用）。" },
          { status: 400 }
        );
      }
      if (nextDigest !== undefined && nextDigest.length > 120) {
        return NextResponse.json(
          { error: "所选摘要超过 120 字限制（不静默截断，请精简后再应用）。" },
          { status: 400 }
        );
      }
      const res = updateDraftWithRevision(draftId, baseRevision, {
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextDigest !== undefined ? { digest: nextDigest } : {}),
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已变更，未应用过期标题/摘要候选。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    if (taskType === "layout_html") {
      if (current.htmlRefined !== null && body.replaceExistingHtml !== true) {
        return NextResponse.json({ error: "稿件已有 HTML 精修，请明确确认替换或保留现有精修。" }, { status: 400 });
      }
      const rawHtml = String(body.suggestedHtml ?? "");
      const rendered = sanitizeAndInspectHtml(rawHtml);
      if (!hasWechatBodyContent(rendered)) {
        return NextResponse.json({ error: "HTML 排版候选为空。" }, { status: 400 });
      }
      let coverAssetId: string | undefined;
      let leadImage = "";
      if (body.visual !== undefined) {
        const visual = body.visual as { assetId?: unknown; placement?: unknown } | null;
        if (!visual || typeof visual.assetId !== "string" ||
          (visual.placement !== "cover" && visual.placement !== "body_start")
        ) {
          return NextResponse.json({ error: "请选择有效的题图用途。" }, { status: 400 });
        }
        const asset = getAsset(visual.assetId);
        if (!asset?.available || asset.draftId !== draftId || !/^asset_[a-z0-9]+$/i.test(asset.id)) {
          return NextResponse.json({ error: "题图不可用或不属于当前稿件。" }, { status: 400 });
        }
        if (visual.placement === "cover") {
          coverAssetId = asset.id;
        } else {
          leadImage = `<figure><img src="asset://${asset.id}" alt="AI 题图" style="max-width:100%;height:auto;display:block;" /></figure>`;
        }
      }
      const res = updateDraftWithRevision(draftId, baseRevision, {
        htmlRefined: formatWechatHtmlSource(leadImage + rendered.html),
        activeMode: "html",
        htmlBaseRevision: baseRevision,
        ...(coverAssetId && { coverAssetId }),
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已变更，未应用过期排版候选。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    if (taskType === "generate_cover") {
      const assetId = String(body.assetId ?? "").trim();
      const asset = getAsset(assetId);
      if (!asset || !asset.available) {
        return NextResponse.json(
          { error: "所选封面图片资产不存在或不可用。" },
          { status: 400 }
        );
      }
      const res = updateDraftWithRevision(draftId, baseRevision, {
        coverAssetId: asset.id,
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已变更，未应用过期封面候选；生成的图片已保存在本机。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    if (taskType === "generate_inline_image") {
      const assetId = String(body.assetId ?? "").trim();
      const asset = getAsset(assetId);
      if (!asset || !asset.available) {
        return NextResponse.json(
          { error: "所选插图资产不存在或不可用。" },
          { status: 400 }
        );
      }
      const anchor = body.paragraphAnchor as ParagraphAnchor | undefined;
      if (
        !anchor ||
        !Number.isInteger(anchor.index) ||
        typeof anchor.hash !== "string"
      ) {
        return NextResponse.json(
          { error: "插入正文配图必须提供有效的段落锚点 paragraphAnchor。" },
          { status: 400 }
        );
      }

      let nextMarkdown: string;
      try {
        nextMarkdown = insertImageAtParagraphAnchor({
          markdown: current.markdown,
          anchor,
          assetId: asset.id,
          altText: body.altText ? String(body.altText) : "AI 配图",
        });
      } catch (anchorErr) {
        return NextResponse.json(
          {
            conflict: true,
            error: (anchorErr as Error).message,
            latest: current,
          },
          { status: 409 }
        );
      }

      const res = updateDraftWithRevision(draftId, baseRevision, {
        markdown: nextMarkdown,
      });
      if (!res.ok) {
        return NextResponse.json(
          {
            conflict: true,
            error: "草稿已变更，未自动插入旧位置；图片资产已保存在本机。",
            latest: "latest" in res ? res.latest : undefined,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ draft: res.draft });
    }

    return NextResponse.json({ error: `未知任务类型: ${taskType}` }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
