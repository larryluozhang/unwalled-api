import { getDb, getSetting, setSetting } from '../db/index.js';

/** Audit scheduling and provider cost are separate concerns: this switch only
 * controls the daily discovery/probe runner (and its feed export), never
 * routed traffic. Paid/mixed platforms require an explicit opt-in because even
 * quarantined discovery candidates may be probed once. */
export const PAID_MIXED_PLATFORMS = new Set([
  'siliconflow',
  'siliconflow-cn',
  // 发版前付费风险（2026-12 实查各平台 GET /models）：以下平台是按量/额度计费，
  // 且其 /models 返回里没有可靠、可安全分辨免费的字段（或免费额度是一次性/月度
  // 小额赠金），自动探测有真实扣费风险 → 默认关闭审计，需 owner 显式开启。
  // 其中带价格字段、已进 audit-candidate-gate 远端价格过滤的平台（requesty、
  // kilo、pollinations 等）在 owner opt-in 后由过滤拦截付费模型，免费模型仍可
  // 自动登记；openrouter/routeway 等不在本表——它们价格可分辨，默认保留探测，
  // 只在价格判为免费时才 probe。
  //  - huggingface: /models 对 108 个模型、482 个 provider 条目全部 is_free:false
  //    （路由器按量计费，只有 $0.10/mo 额度），无法从远端分辨免费。
  //  - github: Models API 需认证，全站按 GitHub 计费，/models 无价格字段。
  //  - agnes: 付费 LiteLLM 网关（$0 是促销价），/models 需认证、无价格字段。
  //  - septor / experiential / router9: 月度或一次性共享赠金（代码注释），
  //    /models 无价格字段，无法分辨免费模型。
  //  - bai: 仅一次性限时 0-credit 促销，/models 需认证。
  //  - orcarouter / unorouter: /models 无价格字段（unorouter 免费档只有 `:free`
  //    后缀、orcarouter 只有 `-free`/auto 别名），无可靠远端判别。
  'huggingface',
  'github',
  'agnes',
  'septor',
  'experiential',
  'router9',
  'bai',
  'orcarouter',
  'unorouter',
  //  - cloudflare: Workers AI 的计费（Neurons）无法从 /models 判断，账号级
  //    目录（@cf/...）默认关闭发现探测；owner opt-in 后可开。
  'cloudflare',
  //  - requesty / xkiro / navy / llm7 / aion / electronhub / opencode / bazaarlink
  //    / nara / kilo / pollinations / ovh: /models 带价格字段（已进
  //    audit-candidate-gate 的远端价格过滤），但模型量大（requesty 841、kilo 486、
  //    pollinations 537）且多数按量计费；默认关闭审计，owner opt-in 后由价格
  //    过滤拦截付费模型，免费模型仍可自动登记。
  'requesty',
  'xkiro',
  'navy',
  'llm7',
  'aion',
  'electronhub',
  'opencode',
  'bazaarlink',
  'nara',
  'kilo',
  'pollinations',
  'ovh',
]);
export const AUDIT_ENABLED_SETTING = 'che_audit_enabled';
export const AUDIT_PLATFORMS_SETTING = 'che_audit_platform_overrides';

export interface AuditSettingsSnapshot {
  enabled: boolean;
  platform_overrides: Record<string, boolean>;
  paid_platforms: string[];
}

function storedOverrides(): Record<string, boolean> {
  const raw = getSetting(AUDIT_PLATFORMS_SETTING);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([platform, enabled]) => (
        /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(platform) && typeof enabled === 'boolean'
      )),
    ) as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function isAuditEnabled(): boolean {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(AUDIT_ENABLED_SETTING) as { value: string } | undefined;
  // No row = default on. A row with an explicit 0 = disabled, even when the
  // database was just created during this very runner invocation.
  return row?.value !== '0';
}

export function isPlatformAuditEnabled(platform: string): boolean {
  const explicit = storedOverrides()[platform];
  return explicit ?? !PAID_MIXED_PLATFORMS.has(platform);
}

export function getAuditSettings(): AuditSettingsSnapshot {
  const explicit = storedOverrides();
  const configured = getDb().prepare('SELECT DISTINCT platform FROM api_keys WHERE enabled = 1').all() as Array<{ platform: string }>;
  const platforms = new Set([...configured.map(row => row.platform), ...Object.keys(explicit)]);
  const platform_overrides = Object.fromEntries(
    [...platforms].sort().map(platform => [platform, explicit[platform] ?? !PAID_MIXED_PLATFORMS.has(platform)]),
  );
  return { enabled: isAuditEnabled(), platform_overrides, paid_platforms: [...PAID_MIXED_PLATFORMS].sort() };
}

export function updateAuditSettings(patch: { enabled?: boolean; platform_overrides?: Record<string, boolean> }): AuditSettingsSnapshot {
  if (patch.enabled !== undefined) setSetting(AUDIT_ENABLED_SETTING, patch.enabled ? '1' : '0');
  if (patch.platform_overrides !== undefined) {
    const merged = { ...storedOverrides(), ...patch.platform_overrides };
    setSetting(AUDIT_PLATFORMS_SETTING, JSON.stringify(merged));
  }
  return getAuditSettings();
}
