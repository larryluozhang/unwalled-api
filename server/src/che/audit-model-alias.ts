/**
 * che/audit-model-alias — 审计候选的 `:auto` 后缀去重（ModelScope 别名）。
 *
 * ModelScope 上游 `/v1/models` 对同一模型同时返回基础名与 `:auto` 后缀名
 * （`:auto` 是其 provider 选择器，两条都走同一个账号级魔粒额度池）。审计把
 * `:auto` 当独立候选逐条探测会烧双份额度，且基础名与 `:auto` 会在同一条回退
 * 链里被点名两次。
 *
 * 规则：`:auto` 候选若存在「去掉 `:auto` 的基础 id」的兄弟（上游同一批 remote
 * 列表里，或本地 models 表已登记），则跳过——不探测、不注册；只有基础 id 不存在
 * （该模型仅以 `:auto` 形态存在）时才照常探测。
 */

/** 去掉模型 id 的 `:auto` 后缀（`X:auto` → `X`；`X` → `X`）。 */
export function stripAutoSuffix(id: string): string {
  return id.endsWith(':auto') ? id.slice(0, -':auto'.length) : id;
}

export function isAutoSuffixed(id: string): boolean {
  return id.endsWith(':auto');
}

/**
 * 一个 `:auto` 候选是否应跳过。`basePresent` 为「该基础 id 已存在（上游同一批
 * 或本地已登记）」。仅当候选确实是 `:auto` 且有基础兄弟时才跳过；基础名本身
 * 或没有兄弟行的 `:auto` 都不受影响。
 */
export function shouldSkipAutoAlias(candidateId: string, basePresent: boolean): boolean {
  return isAutoSuffixed(candidateId) && basePresent;
}
