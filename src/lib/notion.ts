import { Client } from "@notionhq/client";
import { downloadAndSaveRemoteAsset } from "./assets";
import {
  getIsolatedMockBaseUrl,
  guardedFetch,
  IsolatedNetworkBlockedError,
} from "./env-isolation";
import { redactSecrets, type SafeFetchOptions } from "./security";
import type { DraftWarning, NotionFieldMapping } from "./types";

export const NOTION_API_VERSION = "2026-03-11";
export const NOTION_LIST_PAGE_SIZE = 10;

/** Retry a transient transport failure once for the read-only list request. */
export async function readNotionListWithRetry<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof TypeError) || !/^fetch failed$/i.test(err.message)) throw err;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return await read();
  }
}

export interface NotionRichText {
  plain_text?: string;
  href?: string | null;
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    code?: boolean;
  };
}

export interface NotionBlock {
  id: string;
  type: string;
  has_children?: boolean;
  [key: string]: unknown;
}

export interface ResolvedNotionDataSource {
  id: string;
  name: string;
}

export class NotionMultiDataSourceError extends Error {
  readonly dataSources: ResolvedNotionDataSource[];
  constructor(databaseId: string, dataSources: ResolvedNotionDataSource[]) {
    super(
      `数据库 ${databaseId} 包含多个数据源（${dataSources
        .map((d) => `${d.name}:${d.id}`)
        .join(", ")}），请在设置中明确选择其中一个 Data Source ID。`
    );
    this.name = "NotionMultiDataSourceError";
    this.dataSources = dataSources;
  }
}

export interface NotionBlocksClient {
  listBlockChildren(
    blockId: string,
    startCursor?: string
  ): Promise<{
    results: NotionBlock[];
    has_more: boolean;
    next_cursor: string | null;
  }>;
  retrievePage(pageId: string): Promise<Record<string, unknown>>;
  retrieveDatabase?(databaseId: string): Promise<Record<string, unknown>>;
  retrieveDataSource?(dataSourceId: string): Promise<Record<string, unknown>>;
  queryDataSource?(params: {
    dataSourceId?: string;
    databaseId?: string;
    filter?: Record<string, unknown>;
    startCursor?: string;
    pageSize?: number;
  }): Promise<{
    resolvedDataSourceId: string;
    results: Array<Record<string, unknown>>;
    has_more: boolean;
    next_cursor: string | null;
  }>;
  updatePageProperties?(
    pageId: string,
    properties: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}

/**
 * Resolves data_sources array from a Notion Database object (2025-09-03 / 2026-03-11 API).
 */
export function extractDatabaseDataSources(
  database: Record<string, unknown>
): ResolvedNotionDataSource[] {
  const raw = database.data_sources;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      id: String(item.id ?? "").trim(),
      name: String(item.name ?? item.id ?? "未命名数据源").trim(),
    }))
    .filter((item) => Boolean(item.id));
}

export async function resolveDataSourceIdFromDatabase(
  client: NotionBlocksClient,
  databaseId: string
): Promise<string> {
  if (!client.retrieveDatabase) {
    throw new Error("当前 Notion 客户端不支持解析数据库数据源，请直接配置 Data Source ID。");
  }
  const db = await client.retrieveDatabase(databaseId);
  const sources = extractDatabaseDataSources(db);
  if (sources.length === 0) {
    throw new Error(
      `数据库 ${databaseId} 未返回可用的 data_sources，请确认 Notion 授权或手动配置 Data Source ID。`
    );
  }
  if (sources.length > 1) {
    throw new NotionMultiDataSourceError(databaseId, sources);
  }
  return sources[0].id;
}

export function createOfficialNotionAdapter(
  token: string,
  opts: { baseUrl?: string; customFetch?: typeof fetch } = {}
): NotionBlocksClient {
  const mockBase = opts.baseUrl ?? getIsolatedMockBaseUrl("notion");
  const client = new Client({
    auth: token,
    notionVersion: NOTION_API_VERSION,
    ...(mockBase ? { baseUrl: mockBase } : {}),
    // Route ALL official Notion SDK HTTP requests through guardedFetch (R04)
    fetch: (url, init) =>
      guardedFetch(
        String(url),
        init as RequestInit | undefined,
        opts.customFetch
      ),
  });

  const adapter: NotionBlocksClient = {
    async listBlockChildren(blockId, startCursor) {
      const res = await client.blocks.children.list({
        block_id: blockId,
        start_cursor: startCursor,
        page_size: 100,
      });
      return {
        results: res.results as unknown as NotionBlock[],
        has_more: Boolean(res.has_more),
        next_cursor: res.next_cursor ?? null,
      };
    },
    async retrievePage(pageId) {
      const res = await client.pages.retrieve({ page_id: pageId });
      return res as unknown as Record<string, unknown>;
    },
    async retrieveDatabase(databaseId) {
      const res = await client.databases.retrieve({ database_id: databaseId });
      return res as unknown as Record<string, unknown>;
    },
    async retrieveDataSource(dataSourceId) {
      const res = await client.dataSources.retrieve({ data_source_id: dataSourceId });
      return res as unknown as Record<string, unknown>;
    },
    async queryDataSource(params) {
      let resolvedDataSourceId = (params.dataSourceId ?? "").trim();

      // P2 fix: Never pass raw databaseId directly as data_source_id;
      // resolve data_sources from databases.retrieve first!
      if (!resolvedDataSourceId) {
        const dbId = (params.databaseId ?? "").trim();
        if (!dbId) {
          throw new Error("请先配置 Notion Data Source ID 或 Database ID。");
        }
        resolvedDataSourceId = await resolveDataSourceIdFromDatabase(adapter, dbId);
      }

      const ds = (client as unknown as {
        dataSources?: {
          query?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
        };
      }).dataSources;
      if (!ds?.query) {
        throw new Error("当前 Notion SDK 未提供 dataSources.query 方法。");
      }

      const res = await ds.query({
        data_source_id: resolvedDataSourceId,
        filter: params.filter,
        start_cursor: params.startCursor,
        page_size: params.pageSize ?? 20,
      });
      return {
        resolvedDataSourceId,
        results: (res.results as Array<Record<string, unknown>>) ?? [],
        has_more: Boolean(res.has_more),
        next_cursor: (res.next_cursor as string | null) ?? null,
      };
    },
    async updatePageProperties(pageId, properties) {
      const res = await client.pages.update({
        page_id: pageId,
        properties: properties as never,
      });
      return res as unknown as Record<string, unknown>;
    },
  };

  return adapter;
}

export function extractNotionPageId(input: string): string | null {
  const cleaned = input.trim();
  const uuidMatch = cleaned.match(
    /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
  );
  if (uuidMatch) return uuidMatch[1].toLowerCase();

  const hex32Match = cleaned.match(/([0-9a-fA-F]{32})(?:[?#]|$)/);
  if (hex32Match) {
    const h = hex32Match[1].toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return null;
}

export function classifyNotionError(err: unknown): {
  kind: "not_found_or_unauthorized" | "isolated_blocked" | "network" | "multi_data_source" | "other";
  message: string;
} {
  if (err instanceof IsolatedNetworkBlockedError) {
    return {
      kind: "isolated_blocked",
      message: err.message,
    };
  }
  if (err instanceof NotionMultiDataSourceError) {
    return {
      kind: "multi_data_source",
      message: err.message,
    };
  }
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string; status?: number })?.code ?? "";
  const status = (err as { status?: number })?.status;
  if (
    status === 404 ||
    status === 403 ||
    status === 401 ||
    code === "object_not_found" ||
    code === "unauthorized" ||
    code === "restricted_resource"
  ) {
    return {
      kind: "not_found_or_unauthorized",
      message: "页面不存在或尚未授权给当前 Notion Integration。",
    };
  }
  if (
    /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|abort/i.test(raw)
  ) {
    return {
      kind: "network",
      message: "Notion 网络请求失败，请检查网络连接后重试。",
    };
  }
  return {
    kind: "other",
    message: `Notion 接口错误：${redactSecrets(raw)}`,
  };
}

function richTextToMarkdown(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return (items as NotionRichText[])
    .map((rt) => {
      let text = rt.plain_text ?? "";
      if (!text) return "";
      const ann = rt.annotations ?? {};
      if (ann.code) text = `\`${text}\``;
      if (ann.bold) text = `**${text}**`;
      if (ann.italic) text = `*${text}*`;
      if (ann.strikethrough) text = `~~${text}~~`;
      if (rt.href) text = `[${text}](${rt.href})`;
      return text;
    })
    .join("");
}

export function extractPageMetadata(
  page: Record<string, unknown>,
  mapping: NotionFieldMapping = {}
): {
  title: string;
  author: string;
  digest: string;
  statusValue: string;
  coverUrl: string | null;
  lastEditedTime: string;
} {
  const props = (page.properties ?? {}) as Record<string, Record<string, unknown>>;

  let titleProp = mapping.titleProperty ? props[mapping.titleProperty] : undefined;
  if (!titleProp) {
    titleProp = Object.values(props).find((p) => p?.type === "title");
  }
  const title =
    titleProp && Array.isArray(titleProp.title)
      ? richTextToMarkdown(titleProp.title)
      : "未命名 Notion 页面";

  const readTextProp = (propName?: string): string => {
    if (!propName || !props[propName]) return "";
    const p = props[propName];
    if (p.type === "rich_text") return richTextToMarkdown(p.rich_text);
    if (p.type === "title") return richTextToMarkdown(p.title);
    if (p.type === "select") return String((p.select as { name?: string })?.name ?? "");
    if (p.type === "status") return String((p.status as { name?: string })?.name ?? "");
    return "";
  };

  const author = readTextProp(mapping.authorProperty);
  const digest = readTextProp(mapping.digestProperty);
  const statusValue = readTextProp(mapping.statusProperty);

  let coverUrl: string | null = null;
  const cover = page.cover as
    | { type?: string; external?: { url?: string }; file?: { url?: string } }
    | null
    | undefined;
  if (cover?.type === "external" && cover.external?.url) {
    coverUrl = cover.external.url;
  } else if (cover?.type === "file" && cover.file?.url) {
    coverUrl = cover.file.url;
  }

  return {
    title: title.trim() || "未命名 Notion 页面",
    author: author.trim(),
    digest: digest.trim(),
    statusValue: statusValue.trim(),
    coverUrl,
    lastEditedTime: String(page.last_edited_time ?? ""),
  };
}

export interface ConvertNotionResult {
  markdown: string;
  warnings: DraftWarning[];
  assetIds: string[];
  paginationComplete: boolean;
}

export async function convertNotionBlocksToMarkdown(params: {
  client: NotionBlocksClient;
  rootBlockId: string;
  draftId?: string | null;
  maxPages?: number;
  imageFetcher?: (url: string, blockId: string) => Promise<string>;
  fetchOptions?: SafeFetchOptions;
}): Promise<ConvertNotionResult> {
  const maxPages = params.maxPages ?? 50;
  const warnings: DraftWarning[] = [];
  const assetIds: string[] = [];
  let paginationComplete = true;

  async function fetchAllChildren(
    blockId: string,
    pathLabel: string
  ): Promise<NotionBlock[]> {
    const all: NotionBlock[] = [];
    let cursor: string | undefined = undefined;
    let pagesRead = 0;

    while (true) {
      let resp: {
        results: NotionBlock[];
        has_more: boolean;
        next_cursor: string | null;
      };
      try {
        resp = await params.client.listBlockChildren(blockId, cursor);
      } catch (err) {
        const classified = classifyNotionError(err);
        if (classified.kind === "not_found_or_unauthorized") {
          warnings.push({
            code: "UNAUTHORIZED_CHILD",
            message: `子块未授权或无法访问（${pathLabel}），相关内容未导入。`,
            location: pathLabel,
            blocking: false,
          });
          return all;
        }
        paginationComplete = false;
        warnings.push({
          code: "PAGINATION_INCOMPLETE",
          message: `分页读取中断（${pathLabel}）：${classified.message}，截断稿不可推送。`,
          location: pathLabel,
          blocking: true,
        });
        return all;
      }

      all.push(...resp.results);
      pagesRead += 1;

      if (!resp.has_more || !resp.next_cursor) {
        break;
      }
      if (pagesRead >= maxPages) {
        paginationComplete = false;
        warnings.push({
          code: "PAGINATION_INCOMPLETE",
          message: `分页读取达到上限（${pathLabel}），存在未读取的后续内容，截断稿不可推送。`,
          location: pathLabel,
          blocking: true,
        });
        break;
      }
      cursor = resp.next_cursor;
    }

    return all;
  }

  async function renderBlocks(
    blocks: NotionBlock[],
    prefixPath: string
  ): Promise<string[]> {
    const out: string[] = [];
    let numberedCounter = 0;

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const loc = `${prefixPath}#${i + 1}(${b.type})`;
      const payload = (b[b.type] ?? {}) as Record<string, unknown>;

      if (b.type !== "numbered_list_item") {
        numberedCounter = 0;
      }

      switch (b.type) {
        case "paragraph": {
          const text = richTextToMarkdown(payload.rich_text);
          if (text.trim()) out.push(text);
          if (b.has_children) {
            const kids = await fetchAllChildren(b.id, loc);
            out.push(...(await renderBlocks(kids, loc)));
          }
          break;
        }
        case "heading_1": {
          out.push(`# ${richTextToMarkdown(payload.rich_text)}`);
          break;
        }
        case "heading_2": {
          out.push(`## ${richTextToMarkdown(payload.rich_text)}`);
          break;
        }
        case "heading_3": {
          out.push(`### ${richTextToMarkdown(payload.rich_text)}`);
          break;
        }
        case "quote": {
          const text = richTextToMarkdown(payload.rich_text);
          const lines = [text];
          if (b.has_children) {
            const kids = await fetchAllChildren(b.id, loc);
            lines.push(...(await renderBlocks(kids, loc)));
          }
          out.push(
            lines
              .join("\n")
              .split("\n")
              .map((l) => `> ${l}`)
              .join("\n")
          );
          break;
        }
        case "callout": {
          const text = richTextToMarkdown(payload.rich_text);
          const lines: string[] = [];
          if (text) lines.push(text);
          if (b.has_children) {
            const kids = await fetchAllChildren(b.id, loc);
            lines.push(...(await renderBlocks(kids, loc)));
          }
          out.push(
            lines
              .join("\n")
              .split("\n")
              .map((l) => `> ${l}`)
              .join("\n")
          );
          break;
        }
        case "toggle": {
          const title = richTextToMarkdown(payload.rich_text);
          const parts: string[] = [];
          if (title) parts.push(`**${title}**`);
          if (b.has_children) {
            const kids = await fetchAllChildren(b.id, loc);
            parts.push(...(await renderBlocks(kids, loc)));
          }
          out.push(parts.join("\n\n"));
          break;
        }
        case "bulleted_list_item":
        case "numbered_list_item": {
          const marker = b.type === "numbered_list_item" ? `${++numberedCounter}. ` : "- ";
          const indent = " ".repeat(marker.length);
          const text = richTextToMarkdown(payload.rich_text);
          let entry = marker + text.replace(/\n(?=[^\n])/g, `\n${indent}`);
          if (b.has_children) {
            const kids = await fetchAllChildren(b.id, loc);
            const children = (await renderBlocks(kids, loc)).join("\n\n");
            if (children) {
              const startsWithList = /^(?:- |\d+\. )/.test(children);
              entry += (startsWithList ? "\n" : "\n\n") +
                children.split("\n").map((line) => line ? indent + line : "").join("\n");
            }
          }
          out.push(entry);
          break;
        }
        case "code": {
          const lang = String(payload.language ?? "").replace("plain text", "");
          const code = richTextToMarkdown(payload.rich_text);
          out.push(`\`\`\`${lang}\n${code}\n\`\`\``);
          break;
        }
        case "divider": {
          out.push("---");
          break;
        }
        case "column_list": {
          warnings.push({
            code: "COLUMN_DEGRADED",
            message: `分栏布局（${loc}）已按原列顺序线性展开为普通段落（公众号不支持多栏布局），推稿前请确认。`,
            location: loc,
            blocking: false,
          });
          if (b.has_children) {
            const cols = await fetchAllChildren(b.id, loc);
            for (let c = 0; c < cols.length; c++) {
              const col = cols[c];
              if (col.has_children) {
                const colChildren = await fetchAllChildren(
                  col.id,
                  `${loc}/col${c + 1}`
                );
                out.push(
                  ...(await renderBlocks(colChildren, `${loc}/col${c + 1}`))
                );
              }
            }
          }
          break;
        }
        case "table": {
          if (b.has_children) {
            const rows = await fetchAllChildren(b.id, loc);
            const tableRows: string[][] = [];
            for (const r of rows) {
              if (r.type === "table_row") {
                const tr = (r.table_row ?? {}) as { cells?: unknown[] };
                const cells = (tr.cells ?? []).map((cell) =>
                  richTextToMarkdown(cell).replaceAll("|", "\\|").replaceAll("\n", " ")
                );
                tableRows.push(cells);
              }
            }
            if (tableRows.length > 0) {
              const colCount = Math.max(...tableRows.map((r) => r.length));
              const pad = (r: string[]) =>
                Array.from({ length: colCount }, (_, idx) => r[idx] ?? "");
              const header = pad(tableRows[0]);
              const sep = Array.from({ length: colCount }, () => "---");
              const body = tableRows.slice(1).map(pad);
              const mdTable = [
                `| ${header.join(" | ")} |`,
                `| ${sep.join(" | ")} |`,
                ...body.map((r) => `| ${r.join(" | ")} |`),
              ].join("\n");
              out.push(mdTable);
            }
          }
          break;
        }
        case "image": {
          const imgType = String(payload.type ?? "");
          const imgUrl =
            imgType === "file"
              ? String((payload.file as { url?: string })?.url ?? "")
              : imgType === "external"
                ? String((payload.external as { url?: string })?.url ?? "")
                : "";
          const caption = richTextToMarkdown(payload.caption);

          if (!imgUrl) {
            warnings.push({
              code: "IMAGE_MISSING",
              message: `图片块（${loc}）缺少有效地址，未导入。`,
              location: loc,
              blocking: true,
            });
            break;
          }

          try {
            if (params.imageFetcher) {
              const assetRef = await params.imageFetcher(imgUrl, b.id);
              const assetId = assetRef.replace(/^asset:\/\//, "");
              assetIds.push(assetId);
              out.push(`![${caption || "图片"}](${assetRef})`);
            } else {
              const asset = await downloadAndSaveRemoteAsset({
                url: imgUrl,
                draftId: params.draftId ?? null,
                sourceType: imgType === "file" ? "notion_file" : "external_url",
                sourceRef: `notion_block:${b.id}`,
                fetchOptions: params.fetchOptions,
              });
              assetIds.push(asset.id);
              out.push(`![${caption || "图片"}](asset://${asset.id})`);
            }
          } catch (err) {
            warnings.push({
              code: "IMAGE_EXPIRED",
              message: `图片块（${loc}）下载失败或签名地址已过期：${redactSecrets((err as Error).message)}`,
              location: loc,
              blocking: true,
            });
            out.push(`![图片下载失败-${loc}]()`);
          }
          break;
        }
        default: {
          warnings.push({
            code: "UNSUPPORTED_BLOCK",
            message: `不支持的 Notion 块类型 "${b.type}"（位置：${loc}），该块内容未导入。`,
            location: loc,
            blocking: false,
          });
          break;
        }
      }
    }

    return out;
  }

  const topBlocks = await fetchAllChildren(params.rootBlockId, "root");
  const segments = await renderBlocks(topBlocks, "root");

  return {
    markdown: segments.join("\n\n"),
    warnings,
    assetIds,
    paginationComplete,
  };
}

export interface WritebackResult {
  status: "succeeded" | "skipped_conflict" | "failed" | "ambiguous";
  message: string;
}

function notionProperty(
  object: Record<string, unknown>,
  nameOrId: string
): Record<string, unknown> | undefined {
  const properties = (object.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.hasOwn(properties, nameOrId)
    ? properties[nameOrId]
    : Object.values(properties).find(property => property?.id === nameOrId);
}

function matchesNotionId(observed: unknown, expected: string): boolean {
  return typeof observed === "string" &&
    observed.replaceAll("-", "").toLowerCase() === expected.replaceAll("-", "").toLowerCase();
}

/** Read-only preflight. A successful read does not prove Notion Update content permission. */
export async function verifyNotionWritebackTarget(params: {
  client: NotionBlocksClient;
  pageId: string;
  dataSourceId?: string;
  databaseId?: string;
  statusProperty: string;
  statusPropertyType: "status" | "select";
  targetStatusValue: string;
}): Promise<void> {
  const { client, statusProperty, statusPropertyType, targetStatusValue } = params;
  if (!client.retrieveDataSource || !client.updatePageProperties) {
    throw new Error("当前 Notion 连接不支持所需的回写检查或更新。");
  }
  const page = await client.retrievePage(params.pageId);
  const property = notionProperty(page, statusProperty);
  if (property?.type !== statusPropertyType) {
    throw new Error("Notion 回写状态字段不存在或类型与配置不匹配。");
  }
  if (page.in_trash === true || page.archived === true) {
    throw new Error("Notion 来源页面已归档或在回收站，不能回写。");
  }
  const parent = page.parent as { data_source_id?: unknown } | undefined;
  const parentId = parent?.data_source_id;
  if (typeof parentId !== "string" || !parentId ||
      (params.dataSourceId && !matchesNotionId(parentId, params.dataSourceId))) {
    throw new Error("Notion 页面不属于已配置的数据源，不能回写。");
  }
  const dataSource = await client.retrieveDataSource(parentId);
  const database = dataSource.parent as { database_id?: unknown } | undefined;
  if (params.databaseId && !matchesNotionId(database?.database_id, params.databaseId)) {
    throw new Error("Notion 页面不属于已配置的数据库，不能回写。");
  }
  const schemaProperty = notionProperty(dataSource, statusProperty);
  if (schemaProperty?.type !== statusPropertyType) {
    throw new Error("Notion 数据源的状态字段或类型与配置不匹配。");
  }
  const options = (schemaProperty[statusPropertyType] as { options?: Array<{ name?: string }> } | undefined)?.options;
  if (!Array.isArray(options) || !options.some(option => option?.name === targetStatusValue)) {
    throw new Error("Notion 数据源没有已配置的目标状态，请修正或关闭回写。");
  }
}

export async function executeSafeNotionWriteback(params: {
  client: NotionBlocksClient;
  pageId: string;
  statusProperty: string;
  statusPropertyType: "status" | "select";
  targetStatusValue: string;
  expectedLastEditedTime?: string;
  expectedStatusValue?: string;
  isConfigCurrent?: () => boolean;
}): Promise<WritebackResult> {
  if (!params.client.updatePageProperties) {
    return { status: "failed", message: "Notion 客户端不支持页面更新。" };
  }

  let page: Record<string, unknown>;
  try {
    page = await params.client.retrievePage(params.pageId);
  } catch (err) {
    const classified = classifyNotionError(err);
    return {
      status: classified.kind === "network" ? "ambiguous" : "failed",
      message: `回写前重读 Notion 页面失败：${classified.message}`,
    };
  }

  const currentEdited = String(page.last_edited_time ?? "");
  const prop = notionProperty(page, params.statusProperty);

  if (!prop) {
    return {
      status: "skipped_conflict",
      message: `Notion 字段 "${params.statusProperty}" 不存在，已跳过回写（微信草稿不受影响）。`,
    };
  }

  if (prop.type !== params.statusPropertyType) {
    return {
      status: "skipped_conflict",
      message: `Notion 字段 "${params.statusProperty}" 类型已变更为 "${String(prop.type)}"，与配置 "${params.statusPropertyType}" 不匹配，已跳过回写。`,
    };
  }

  const currentStatusVal =
    prop.type === "status"
      ? String((prop.status as { name?: string })?.name ?? "")
      : String((prop.select as { name?: string })?.name ?? "");

  if (currentStatusVal === params.targetStatusValue) {
    return {
      status: "succeeded",
      message: `Notion 状态已是目标值 "${params.targetStatusValue}"，无需重复写入。`,
    };
  }

  if (
    params.expectedLastEditedTime &&
    currentEdited &&
    currentEdited !== params.expectedLastEditedTime
  ) {
    return {
      status: "skipped_conflict",
      message: `检测到 Notion 页面在导入后已被修改，为防覆盖已跳过状态回写，请人工核对。`,
    };
  }

  if (
    params.expectedStatusValue !== undefined &&
    params.expectedStatusValue !== "" &&
    currentStatusVal !== params.expectedStatusValue
  ) {
    return {
      status: "skipped_conflict",
      message: `Notion 当前状态为 "${currentStatusVal}"（与导入时的 "${params.expectedStatusValue}" 不同），已跳过回写。`,
    };
  }

  const propertyPayload =
    params.statusPropertyType === "status"
      ? { [params.statusProperty]: { status: { name: params.targetStatusValue } } }
      : { [params.statusProperty]: { select: { name: params.targetStatusValue } } };

  if (params.isConfigCurrent && !params.isConfigCurrent()) {
    return {
      status: "skipped_conflict",
      message: "读取期间 Notion 连接或回写配置已变更，已跳过回写。",
    };
  }

  try {
    await params.client.updatePageProperties(params.pageId, propertyPayload);
    return {
      status: "succeeded",
      message: `已将 Notion 状态更新为 "${params.targetStatusValue}"。`,
    };
  } catch (err) {
    const classified = classifyNotionError(err);
    return {
      status: classified.kind === "network" ? "ambiguous" : "failed",
      message: `Notion 状态回写失败：${classified.message}`,
    };
  }
}
