"use client";

import { apiJson } from "./client-api";

export const COVER_TARGET_WIDTH = 940;
export const COVER_TARGET_HEIGHT = 400; // Exact 2.35:1 WeChat official cover ratio
export const COVER_TARGET_RATIO = COVER_TARGET_WIDTH / COVER_TARGET_HEIGHT;

const ACCEPTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const ACCEPTED_IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

export function isAcceptedLocalImageFile(file: File | null | undefined): boolean {
  if (!file) return false;
  if (file.type && ACCEPTED_IMAGE_MIMES.has(file.type.toLowerCase())) {
    return true;
  }
  return !file.type && ACCEPTED_IMAGE_EXT.test(file.name);
}

export interface LocalCoverInspection {
  file: File;
  previewUrl: string;
  width: number;
  height: number;
  aspectRatio: number;
  aspectMatch: "exact" | "close" | "mismatch";
  guidance: string;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法读取该本地图片文件，请确认为有效 PNG/JPEG/GIF/WebP 图片。"));
    img.src = src;
  });
}

/**
 * Pure local browser inspection of a user-selected cover File.
 * Performs ZERO network requests and ZERO uploads to `/api/assets`.
 */
export async function inspectLocalImageFile(file: File): Promise<LocalCoverInspection> {
  if (!isAcceptedLocalImageFile(file)) {
    throw new Error("仅支持本地 PNG / JPEG / GIF / WebP 图片文件。");
  }
  const previewUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(previewUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error("无法识别图片尺寸，请更换有效图片。");
    }
    const aspectRatio = Number((width / height).toFixed(2));
    const delta = Math.abs(aspectRatio - COVER_TARGET_RATIO);
    const aspectMatch: LocalCoverInspection["aspectMatch"] =
      delta <= 0.12 ? "exact" : delta <= 0.35 ? "close" : "mismatch";
    const guidance =
      aspectMatch === "exact"
        ? "图片比例已贴合微信 2.35:1 封面规范，可直接按原图确认使用。"
        : `当前比例约 ${aspectRatio}:1，与微信封面 2.35:1 有偏差；可先本地预览居中裁切或留白适配后再确认上传。`;
    return {
      file,
      previewUrl,
      width,
      height,
      aspectRatio,
      aspectMatch,
      guidance,
    };
  } catch (err) {
    URL.revokeObjectURL(previewUrl);
    throw err;
  }
}

/**
 * Pure local browser HTML5 Canvas transform to exact 940x400 (2.35:1) PNG Blob.
 * Performs ZERO network requests and ZERO uploads so canceling has zero side effects.
 */
export async function renderCover235Blob(
  sourceUrl: string,
  mode: "crop" | "pad"
): Promise<{ blob: Blob; previewUrl: string; width: number; height: number }> {
  const img = await loadImageElement(sourceUrl);
  const canvas = document.createElement("canvas");
  canvas.width = COVER_TARGET_WIDTH;
  canvas.height = COVER_TARGET_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("当前浏览器不支持 Canvas 图像裁切。");
  }

  if (mode === "crop") {
    const scale = Math.max(COVER_TARGET_WIDTH / img.width, COVER_TARGET_HEIGHT / img.height);
    const drawW = img.width * scale;
    const drawH = img.height * scale;
    ctx.drawImage(
      img,
      (COVER_TARGET_WIDTH - drawW) / 2,
      (COVER_TARGET_HEIGHT - drawH) / 2,
      drawW,
      drawH
    );
  } else {
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, COVER_TARGET_WIDTH, COVER_TARGET_HEIGHT);
    const scale = Math.min(COVER_TARGET_WIDTH / img.width, COVER_TARGET_HEIGHT / img.height);
    const drawW = img.width * scale;
    const drawH = img.height * scale;
    ctx.drawImage(
      img,
      (COVER_TARGET_WIDTH - drawW) / 2,
      (COVER_TARGET_HEIGHT - drawH) / 2,
      drawW,
      drawH
    );
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("导出 2.35:1 封面 PNG 失败。"))),
      "image/png"
    );
  });

  const previewUrl = URL.createObjectURL(blob);
  return {
    blob,
    previewUrl,
    width: COVER_TARGET_WIDTH,
    height: COVER_TARGET_HEIGHT,
  };
}

/**
 * Explicit local asset upload to existing `/api/assets` endpoint (only called after user confirms).
 */
export async function uploadCoverBlob(
  blob: Blob,
  filename: string,
  draftId: string
): Promise<string> {
  const form = new FormData();
  form.append("file", blob, filename);
  form.append("draftId", draftId);
  const res = await apiJson<{ asset?: { id: string }; error?: string }>("/api/assets", {
    method: "POST",
    body: form,
  });
  if (!res.ok || !res.data.asset) {
    throw new Error(res.data.error ?? "保存封面图到本地受控资源目录失败。");
  }
  return res.data.asset.id;
}

/**
 * Composes pure local 2.35:1 transform + explicit upload for an existing local assetId
 * (reused by AI Copilot cover candidates).
 */
export async function transformCoverTo235(
  assetId: string,
  mode: "crop" | "pad",
  draftId: string
): Promise<string> {
  const rendered = await renderCover235Blob(`/api/assets/${encodeURIComponent(assetId)}`, mode);
  try {
    return await uploadCoverBlob(rendered.blob, `cover-235-${mode}.png`, draftId);
  } finally {
    URL.revokeObjectURL(rendered.previewUrl);
  }
}
