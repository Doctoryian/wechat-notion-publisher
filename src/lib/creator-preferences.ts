export interface CreatorPreferences {
  guideDismissed: boolean;
  autoBackup: boolean;
  focusOnOpen: boolean;
  pageSize: 5 | 10 | 20;
  favoriteThemes: string[];
}

export const DEFAULT_CREATOR_PREFERENCES: CreatorPreferences = {
  guideDismissed: false, autoBackup: true, focusOnOpen: false, pageSize: 10, favoriteThemes: [],
};

export function mergePreferences(current: CreatorPreferences, patch: unknown): CreatorPreferences {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("偏好设置格式无效。");
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "guideDismissed" || key === "autoBackup" || key === "focusOnOpen") {
      if (typeof value !== "boolean") throw new Error("偏好开关值无效。");
      next[key] = value;
    } else if (key === "pageSize" && (value === 5 || value === 10 || value === 20)) {
      next.pageSize = value;
    } else if (key === "favoriteThemes" && Array.isArray(value) && value.length <= 50 &&
        value.every((id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id))) {
      next.favoriteThemes = [...new Set<string>(value)];
    } else {
      throw new Error("不支持此偏好设置。");
    }
  }
  return next;
}
