"use client";

import { useState } from "react";
import { Check, ImagePlus, Minus, Shapes } from "lucide-react";
import { Segmented } from "../workbench-ui";

const INKS = [
  { name: "覆莓", ink: "#a13359", paper: "#fff1f4" },
  { name: "松石", ink: "#176a55", paper: "#ebf7f1" },
  { name: "潮汐", ink: "#17627a", paper: "#edf7fa" },
  { name: "琥珀", ink: "#995516", paper: "#fff5e5" },
  { name: "鸢尾", ink: "#654997", paper: "#f5f2ff" },
  { name: "墨色", ink: "#354355", paper: "#f2f5f7" },
];

const MOTIFS = [
  { name: "重点星芒", ink: 0, path: "M24 4 28 19 44 24 28 29 24 44 20 29 4 24 20 19Z" },
  { name: "叶脉", ink: 1, path: "M40 8C12 7 8 18 11 32 26 42 40 31 40 8ZM10 38 32 17M21 27V18M26 23H35" },
  { name: "海风", ink: 2, path: "M4 16Q9 10 14 16T24 16 34 16 44 16M4 25Q9 19 14 25T24 25 34 25 44 25M4 34Q9 28 14 34T24 34 34 34 44 34" },
  { name: "日出", ink: 3, path: "M5 29H43M12 35H36M19 41H29M13 29a11 11 0 1 1 22 0M24 6v6M7 13l4 4M41 13l-4 4" },
  { name: "书页", ink: 5, path: "M24 15Q15 8 5 11V36Q15 33 24 40 33 33 43 36V11Q33 8 24 15V40M10 18l8 2m-8 5 8 2m12-7 8-2m-8 9 8-2" },
  { name: "花信", ink: 0, path: "M24 38C4 38 5 19 5 19Q24 19 24 38C44 38 43 19 43 19Q24 19 24 38ZM15 21Q15 14 24 6 33 14 33 21M24 38V24" },
  { name: "星轨", ink: 4, path: "M24 9a15 15 0 1 0 .1 0M12 19C-9 35 5 43 28 32S49 8 35 13M34 5v8m-4-4h8" },
  { name: "山川", ink: 1, path: "M4 38 19 10 35 38ZM13 22l6 3 6-4M25 21l6-7 13 24H34M36 5a3 3 0 1 0 .1 0" },
  { name: "咖啡", ink: 3, path: "M7 19H35V27Q35 37 21 37T7 27ZM35 21H39C46 21 46 32 35 31M5 42H41M15 13c-6-4 4-5 0-9m9 9c-6-4 4-5 0-9" },
  { name: "纸飞机", ink: 2, path: "M5 19 43 5 31 43 20 29 13 35V24ZM13 24 43 5 20 29" },
  { name: "笔尖", ink: 5, path: "M9 39 13 19 29 10 38 19 29 35ZM9 39 21 27M26 22a3.5 3.5 0 1 0 .1 .1M28 9l5-5 11 11-5 5Z" },
  { name: "心愿", ink: 0, path: "M24 41C18 36 4 26 4 17 4 5 18 4 24 14 30 4 44 5 44 17 44 26 30 36 24 41ZM10 17Q10 13 14 13" },
];

const DIVIDER = "M16 24H137M145 24h6M209 24h6M223 24H344";

export function ThemeMotifs({ onInsert }: { onInsert: (image: File, label: string) => void }) {
  const [selected, setSelected] = useState(MOTIFS[0]);
  const [ink, setInk] = useState<number | null>(null);
  const [shape, setShape] = useState<"icon" | "divider">("icon");
  const [error, setError] = useState("");
  const color = INKS[ink ?? selected.ink];
  const divider = shape === "divider";
  const width = divider ? 360 : 48;
  const label = selected.name + (divider ? "分隔线" : "");

  function insertStatic() {
    setError("");
    try {
      // Both outputs use the same local geometry. Never inject SVG or animation into article HTML.
      const canvas = document.createElement("canvas");
      const scale = divider ? 3 : 4;
      canvas.width = width * scale;
      canvas.height = 48 * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法生成静态图标，请使用本地图上传。");
      ctx.scale(scale, scale);
      ctx.fillStyle = color.paper;
      ctx.fillRect(0, 0, width, 48);
      ctx.strokeStyle = color.ink;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (divider) {
        ctx.lineWidth = 1.4;
        ctx.stroke(new Path2D(DIVIDER));
        ctx.translate((width - 48) / 2, 0);
      }
      ctx.lineWidth = 2.4;
      ctx.stroke(new Path2D(selected.path));
      const data = canvas.toDataURL("image/png").split(",")[1];
      if (!data) throw new Error("静态图标导出失败。");
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      onInsert(new File([bytes], `${label}.png`, { type: "image/png" }), label);
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成静态图失败，请重试。");
    }
  }

  return (
    <section className="motif-studio creator-stack" data-testid="theme-motifs" aria-label="本地图案库">
      <div className="motif-preview">
        <svg key={label} viewBox={`0 0 ${width} 48`} role="img" aria-label={`${color.name} · ${label}预览`}
          data-shape={shape} fill="none" stroke={color.ink} strokeLinecap="round" strokeLinejoin="round"
          style={{ backgroundColor: color.paper }}>
          {divider && <path d={DIVIDER} strokeWidth="1.4" />}
          <path d={selected.path} transform={`translate(${(width - 48) / 2} 0)`} strokeWidth="2.4"
            pathLength="1" className="motif-line" />
        </svg>
      </div>
      <div className="motif-caption">
        <strong aria-live="polite">{label}</strong>
        <Segmented<"icon" | "divider"> label="素材形式" current={shape} onSelect={setShape}
          items={[{ id: "icon", label: "图标", icon: Shapes }, { id: "divider", label: "分隔线", icon: Minus }]} />
      </div>
      <fieldset className="motif-grid">
        <legend className="sr-only">选择图案</legend>
        {MOTIFS.map((motif) => (
          <button type="button" key={motif.name} aria-pressed={selected === motif}
            onClick={() => setSelected(motif)}>
            <svg viewBox="0 0 48 48" aria-hidden="true" stroke={INKS[ink ?? motif.ink].ink}
              strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d={motif.path} />
            </svg>
            {motif.name}
          </button>
        ))}
      </fieldset>
      <fieldset className="motif-inks">
        <legend className="sr-only">图案配色</legend>
        {INKS.map((item, index) => (
          <button key={item.name} type="button" title={item.name} aria-label={item.name} aria-pressed={item === color}
            style={{ backgroundColor: item.ink }} onClick={() => setInk(index)}>
            {item === color && <Check size={14} aria-hidden="true" />}
          </button>
        ))}
        <button type="button" onClick={() => setInk(null)} disabled={ink === null}>原色</button>
      </fieldset>
      <button type="button" className="studio-button studio-button-primary" data-testid="insert-static-motif"
        onClick={insertStatic}><ImagePlus size={15} aria-hidden="true" /> 在光标处插入{divider ? "分隔线" : "图标"}</button>
      <p className="studio-muted text-xs">本机生成静态 PNG（{divider ? "1080 × 144" : "192 × 192"}），动效只在这里预览。</p>
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </section>
  );
}
