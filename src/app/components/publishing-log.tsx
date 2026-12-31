"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, ClipboardList, RefreshCw } from "lucide-react";
import { apiJson } from "@/lib/client-api";
import { readableTime } from "@/lib/draft-library";
import type { PublishOperationStatus, WechatAccountPublic, WritebackStatus } from "@/lib/types";
import { OPERATION_LABEL, WRITEBACK_LABEL } from "./preview-publish-pane";
import { EmptyState, StudioDialog } from "../workbench-ui";

interface Activity {
  operationId: string;
  draftId: string;
  revision: number;
  title: string;
  accountName: string;
  status: PublishOperationStatus;
  writebackStatus: WritebackStatus;
  needsWriteback: number;
  reconciled: string | null;
  updatedAt: string;
  available: number;
}

function advice(item: Activity) {
  if (!item.available) return "文章已不在库中。若已回收，请先恢复文章。";
  if (item.needsWriteback) return "微信稿已确认。请核对原账号和 Notion 状态，仅补回写，不要重建草稿。";
  if (item.writebackStatus === "skipped_conflict") return "回写条件已变化。请先核对 Notion 的内容和连接设置。";
  if (item.status === "pending_verification") return item.reconciled
    ? "已经人工核对，保留原始状态。" : "请核对原账号草稿箱。不要直接重发。";
  if (item.status === "writeback_failed" || item.status === "draft_created") {
    return "微信已建稿。核对 Notion 状态后，仅补回写，不重建草稿。";
  }
  if (item.status === "asset_failed") return "检查正文图片和封面，再重新预检。";
  if (item.status === "rejected") return "核对账号权限和文章规范，修复后再预检。";
  if (item.status === "sending" || item.status === "preparing_assets") return "任务执行中，请刷新查看，不要重复提交。";
  return "";
}

export function PublishingLog({ accounts, onClose, onNavigate }: {
  accounts: WechatAccountPublic[]; onClose: () => void; onNavigate: () => void;
}) {
  const [account, setAccount] = useState("");
  const [pending, setPending] = useState(false);
  const [request, setRequest] = useState({ page: 1 });
  const setPage = (page: number) => setRequest({ page });
  const [result, setResult] = useState<{ page: number; total: number; items: Activity[] } | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    setResult(null); setError(false);
    const query = new URLSearchParams({ view: "activity", accountId: account, page: String(request.page), pending: pending ? "1" : "0" });
    void apiJson<NonNullable<typeof result>>("/api/publish?" + query).then((res) => {
      if (!active) return;
      if (res.ok) setResult(res.data); else setError(true);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [account, pending, request]);
  return <StudioDialog title="推稿记录" eyebrow="本机任务 · 不向微信发起请求" onDismiss={onClose}>
    <div className="creator-stack">
      <div className="creator-inline">
        <select className="studio-control" style={{ width: "min(190px,100%)" }} aria-label="按推稿账号筛选" value={account}
          onChange={(e) => { setAccount(e.target.value); setPage(1); }}>
          <option value="">全部账号</option>
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}（{item.appIdMasked}）</option>)}
        </select>
        <label className="creator-inline"><input type="checkbox" checked={pending} onChange={(e) => { setPending(e.target.checked); setPage(1); }} />仅看异常</label>
        <button type="button" className="studio-button studio-button-small" onClick={() => setPage(request.page)}><RefreshCw size={14} />刷新</button>
      </div>
      {error ? <p role="alert" className="studio-note" data-tone="danger">记录未能读取，请重试。</p> : !result ? <p>正在读取…</p>
        : !result.items.length ? <EmptyState icon={ClipboardList} title={pending ? "没有匹配的异常记录" : "暂无推稿记录"}>
          这里只显示确认过的任务。取消预检不会产生推稿记录。
        </EmptyState> : <>
          <div className="creator-row">
            <small>第 {result.page} 页 · 共 {result.total} 条</small>
            <div className="creator-inline">
              <button type="button" className="studio-button studio-button-small" disabled={result.page === 1} onClick={() => setPage(result.page - 1)}>上一页</button>
              <button type="button" className="studio-button studio-button-small" disabled={result.page * 10 >= result.total} onClick={() => setPage(result.page + 1)}>下一页</button>
            </div>
          </div>
          <section className="creator-activity" aria-label="推稿结果">
            {result.items.map((item) => <article key={item.operationId} className="creator-stack creator-divider">
              <div className="creator-row">
                <strong className="break-all">{item.title || "无标题文章"} · v{item.revision}</strong>
                <span className="studio-badge">{item.reconciled ? "已人工核对" : OPERATION_LABEL[item.status]}</span>
              </div>
              <p className="studio-muted">{item.accountName} · {readableTime(item.updatedAt)}{item.writebackStatus !== "not_applicable" &&
                item.status !== "rejected" && item.status !== "asset_failed" && " · " + WRITEBACK_LABEL[item.writebackStatus]}</p>
              {advice(item) && <p>{advice(item)}</p>}
              {Boolean(item.available) && <Link className="studio-button studio-button-small" onNavigate={onNavigate}
                href={"/editor/" + encodeURIComponent(item.draftId) + "#publish-history"}>打开文章与核对面板 <ArrowRight size={14} /></Link>}
            </article>)}
          </section>
        </>}
    </div>
  </StudioDialog>;
}
