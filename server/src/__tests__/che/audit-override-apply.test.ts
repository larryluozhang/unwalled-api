import { beforeEach, describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { applyModelOverrides, upsertModelOverrides } from '../../services/model-state.js';

// 2026-12-22（modelscope 名册漂移事故）：审计的 hard_dead 自动摘除只写了
// model_overrides 就返回，从未把它应用到 models 表。路由查询是
// `JOIN models m ... AND m.enabled = 1`（services/router.ts），所以被判死的
// 模型照样被选中、每次 400 "has no provider supported"。
//
// 这两个函数必须成对使用：写 override 之后再 applyModelOverrides。catalog-sync
// 的写路径一直是这样做的，审计漏了第二步——本用例钉死这层契约，防止回到
// 「override 写了但没生效」的静默状态。

function seedModel(modelId: string, enabled = 1): number {
  const db = getDb();
  const res = db
    .prepare(
      `INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                           size_label, monthly_token_budget, enabled, source, endpoint_scope)
       VALUES ('modelscope', ?, ?, 100, 100, 'Small', '', ?, 'custom', '')`,
    )
    .run(modelId, modelId, enabled);
  return Number(res.lastInsertRowid);
}

function modelRow(id: number): { enabled: number; speed_rank: number; supports_vision: number } {
  return getDb()
    .prepare('SELECT enabled, speed_rank, supports_vision FROM models WHERE id = ?')
    .get(id) as { enabled: number; speed_rank: number; supports_vision: number };
}

describe('audit override must reach the models row', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('writing enabled:false then applying disables the row (not only the override)', () => {
    const id = seedModel('Qwen/Qwen3.5-27B');
    expect(modelRow(id).enabled).toBe(1);

    upsertModelOverrides(getDb(), 'modelscope', 'Qwen/Qwen3.5-27B', { enabled: false });
    // 只写 override 时行还是启用的——这正是事故里的中间态。
    expect(modelRow(id).enabled).toBe(1);

    applyModelOverrides(getDb(), 'modelscope', 'Qwen/Qwen3.5-27B');
    expect(modelRow(id).enabled).toBe(0);
  });

  it('applying carries non-enabled metadata too', () => {
    const id = seedModel('ZhipuAI/GLM-5.2');
    upsertModelOverrides(getDb(), 'modelscope', 'ZhipuAI/GLM-5.2', { speedRank: 10, supportsVision: true });
    applyModelOverrides(getDb(), 'modelscope', 'ZhipuAI/GLM-5.2');

    const row = modelRow(id);
    expect(row.speed_rank).toBe(10);
    expect(row.supports_vision).toBe(1);
  });

  it('a later patch merges instead of dropping earlier override fields', () => {
    const id = seedModel('Qwen/Qwen3.8-27B');
    upsertModelOverrides(getDb(), 'modelscope', 'Qwen/Qwen3.8-27B', { speedRank: 7 });
    upsertModelOverrides(getDb(), 'modelscope', 'Qwen/Qwen3.8-27B', { enabled: false });
    applyModelOverrides(getDb(), 'modelscope', 'Qwen/Qwen3.8-27B');

    const { overrides_json } = getDb()
      .prepare("SELECT overrides_json FROM model_overrides WHERE platform = 'modelscope' AND model_id = ?")
      .get('Qwen/Qwen3.8-27B') as { overrides_json: string };
    expect(overrides_json).toContain('"speedRank":7');
    expect(overrides_json).toContain('"enabled":false');
    expect(modelRow(id).enabled).toBe(0);
  });
});
