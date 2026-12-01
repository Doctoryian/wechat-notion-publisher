"use client";

import { useState } from "react";

const MOTIFS = [
  { id: "star", name: "重点星芒", color: "#a13359", background: "#fff1f4", path: "M24 4 L28 19 L44 24 L28 29 L24 44 L20 29 L4 24 L20 19 Z" },
  { id: "leaf", name: "叶脉", color: "#2d644a", background: "#eef6f0", path: "M40 8 C12 7 8 18 11 32 C26 42 40 31 40 8 M10 38 L32 17" },
  { id: "wave", name: "海风分隔", color: "#036b7c", background: "#eefafa", path: "M5 20 Q14 10 24 20 T43 20 M5 30 Q14 20 24 30 T43 30" },
] as const;

export function ThemeMotifs({ onInsert }: { onInsert: (image: File, label: string) => void }) {
  const [selected, setSelected] = useState<(typeof MOTIFS)[number]>(MOTIFS[0]);
  const [error, setError] = useState("");

  function insertStatic() {
    setError("");
    try {
      // Use exactly the same trusted path geometry for preview and the static draft asset.
      const canvas = document.createElement("canvas");
      canvas.width = 192;
      canvas.height = 192;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法生成静态图标，请使用本地图上传。");
      ctx.scale(4, 4);
      ctx.fillStyle = selected.background;
      ctx.fillRect(0, 0, 48, 48);
      ctx.strokeStyle = selected.color;
      ctx.lineWidth = 2.4;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke(new Path2D(selected.path));
      const data = canvas.toDataURL("image/png").split(",")[1];
      if (!data) throw new Error("静态图标导出失败。");
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      onInsert(new File([bytes], `${selected.name}.png`, { type: "image/png" }), selected.name);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section className="wb-list-surface space-y-2" data-testid="theme-motifs">
      <h3>本地图标与分隔素材</h3>
      <div className="flex gap-2 flex-wrap">
        {MOTIFS.map((motif) => (
          <button type="button" key={motif.id}
            className="studio-button studio-button-small flex-1" aria-pressed={selected.id === motif.id}
            onClick={() => setSelected(motif)}>
            {motif.name}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <svg viewBox="0 0 48 48" role="img" aria-label={`${selected.name} SVG 动效预览`}
          className="w-12 h-12 shrink-0 rounded-lg" style={{ backgroundColor: selected.background }}>
          <path d={selected.path} fill="none" stroke={selected.color} strokeWidth="2.4" strokeLinecap="round"
            strokeLinejoin="round" className="motion-safe:animate-pulse" />
        </svg>
        <span className="studio-muted text-xs">SVG 动效仅在工作台预览，文章插入静态 PNG。</span>
      </div>
      <button type="button" className="studio-button studio-button-small" data-testid="insert-static-motif"
        onClick={insertStatic}>在光标处插入静态图</button>
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </section>
  );
}
