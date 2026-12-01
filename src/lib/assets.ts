import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAssetsDir } from "./env-isolation";
import { getAsset, insertAsset, newId } from "./db";
import {
  detectImageMimeFromMagicBytes,
  resolveSafeAssetPath,
  safeDownloadImage,
  type SafeFetchOptions,
} from "./security";
import type { AssetRecord } from "./types";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

export function saveImageBufferAsAsset(params: {
  buffer: Buffer;
  draftId?: string | null;
  sourceType: AssetRecord["sourceType"];
  sourceRef?: string;
}): AssetRecord {
  const mimeType = detectImageMimeFromMagicBytes(params.buffer);
  if (!mimeType) {
    throw new Error("无效的图片文件：仅支持 PNG / JPEG / GIF / WebP 格式。");
  }
  const maxBytes = 10 * 1024 * 1024;
  if (params.buffer.length > maxBytes) {
    throw new Error("图片大小超过 10MB 限制。");
  }

  const ext = MIME_TO_EXT[mimeType] ?? ".png";
  const id = newId("asset");
  const relPath = `${id}${ext}`;
  const fullPath = path.join(getAssetsDir(), relPath);
  fs.writeFileSync(fullPath, params.buffer);

  const sha256 = crypto.createHash("sha256").update(params.buffer).digest("hex");
  return insertAsset({
    id,
    draftId: params.draftId ?? null,
    relPath,
    mimeType,
    byteSize: params.buffer.length,
    sha256,
    sourceType: params.sourceType,
    sourceRef: params.sourceRef ?? "",
    available: true,
  });
}

export async function downloadAndSaveRemoteAsset(params: {
  url: string;
  draftId?: string | null;
  sourceType: "notion_file" | "external_url";
  sourceRef?: string;
  fetchOptions?: SafeFetchOptions;
}): Promise<AssetRecord> {
  const { buffer } = await safeDownloadImage(params.url, params.fetchOptions);
  return saveImageBufferAsAsset({
    buffer,
    draftId: params.draftId ?? null,
    sourceType: params.sourceType,
    sourceRef: params.sourceRef ?? params.url,
  });
}

export function readAssetBuffer(assetId: string): {
  asset: AssetRecord;
  buffer: Buffer;
} {
  const asset = getAsset(assetId);
  if (!asset || !asset.available) {
    throw new Error(`本地资源不可用或不存在: ${assetId}`);
  }
  const fullPath = resolveSafeAssetPath(asset.relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`本地资源文件已丢失: ${assetId}`);
  }
  const buffer = fs.readFileSync(fullPath);
  return { asset, buffer };
}
