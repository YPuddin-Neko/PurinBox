import { PAGES, type PageDef } from '../appRegistry';

export const TOOL_USAGE_STORAGE_KEY = 'purinbox_tool_usage_v1';
export const TOOL_USAGE_UPDATED_EVENT = 'purinbox-tool-usage-updated';

/** 无使用记录时的默认常用工具顺序（6 项） */
export const DEFAULT_QUICK_TOOL_PATHS: readonly string[] = [
  '/crop',
  '/scale',
  '/resolution-analyze',
  '/bucket-preview',
  '/image-dedup',
  '/dataset-balancer',
];

export interface ToolUsageEntry {
  count: number;
  lastUsed: number;
}

export type ToolUsageMap = Record<string, ToolUsageEntry>;

const TOOL_PAGES: readonly PageDef[] = PAGES.filter(p => Boolean(p.section));
const TRACKABLE_PATHS = new Set(TOOL_PAGES.map(p => p.path));

/** 读取已保存的工具使用统计；损坏、未知路径或非法计数自动忽略 */
export function loadToolUsage(): ToolUsageMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(TOOL_USAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: ToolUsageMap = {};
    for (const [path, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!TRACKABLE_PATHS.has(path)) continue;
      if (typeof entry === 'number') {
        const count = Math.trunc(entry);
        if (Number.isFinite(count) && count > 0) result[path] = { count, lastUsed: 0 };
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rawCount = (entry as Record<string, unknown>).count;
        const rawLast = (entry as Record<string, unknown>).lastUsed;
        const count = typeof rawCount === 'number' ? Math.trunc(rawCount) : NaN;
        const lastUsed = typeof rawLast === 'number' && Number.isFinite(rawLast) ? rawLast : 0;
        if (Number.isFinite(count) && count > 0) {
          result[path] = { count, lastUsed };
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** 记录一次工具使用（仅统计属于功能分组的工具页，首页与设置页不计入） */
export function recordToolUsage(path: string, now: number = Date.now()): ToolUsageMap | null {
  if (!TRACKABLE_PATHS.has(path) || typeof localStorage === 'undefined') return null;
  const usage = loadToolUsage();
  const prev = usage[path];
  usage[path] = {
    count: (prev?.count ?? 0) + 1,
    lastUsed: now,
  };
  try {
    localStorage.setItem(TOOL_USAGE_STORAGE_KEY, JSON.stringify(usage));
  } catch {
    // 存储配额满等情况静默忽略
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(TOOL_USAGE_UPDATED_EVENT));
  }
  return usage;
}

/**
 * 返回首页展示的常用工具列表：
 * 1. 先按实际使用次数降序、同次数按最近使用时间降序排列已用过的工具；
 * 2. 不足 limit 项时按 DEFAULT_QUICK_TOOL_PATHS 顺序补齐（不重复），仍不足则按注册顺序补齐。
 */
export function getQuickTools(usage: ToolUsageMap = loadToolUsage(), limit = 6): PageDef[] {
  const byPath = new Map(TOOL_PAGES.map(p => [p.path, p]));
  const used = Object.entries(usage)
    .filter(([path, entry]) => byPath.has(path) && entry.count > 0)
    .sort((a, b) => (b[1].count - a[1].count) || (b[1].lastUsed - a[1].lastUsed))
    .map(([path]) => byPath.get(path)!);

  const picked: PageDef[] = [];
  const seen = new Set<string>();
  const push = (page: PageDef | undefined) => {
    if (!page || seen.has(page.path) || picked.length >= limit) return;
    seen.add(page.path);
    picked.push(page);
  };

  for (const page of used) push(page);
  for (const path of DEFAULT_QUICK_TOOL_PATHS) push(byPath.get(path));
  for (const page of TOOL_PAGES) push(page);
  return picked;
}
