import { describe, expect, it } from 'vitest';
import { isAutoSuffixed, shouldSkipAutoAlias, stripAutoSuffix } from '../../che/audit-model-alias.js';

describe('audit-model-alias (:auto suffix dedup)', () => {
  it('strips the :auto suffix', () => {
    expect(stripAutoSuffix('deepseek-ai/DeepSeek-V4.1-Flash-1017:auto'))
      .toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
    expect(stripAutoSuffix('Qwen/Qwen4-35B-A3B:auto')).toBe('Qwen/Qwen4-35B-A3B');
    expect(stripAutoSuffix('deepseek-ai/DeepSeek-V4.1-Flash-1017'))
      .toBe('deepseek-ai/DeepSeek-V4.1-Flash-1017');
    expect(stripAutoSuffix('')).toBe('');
  });

  it('detects :auto suffix', () => {
    expect(isAutoSuffixed('x:auto')).toBe(true);
    expect(isAutoSuffixed('x')).toBe(false);
    expect(isAutoSuffixed('x:auto:auto')).toBe(true);
  });

  it('skips a :auto candidate only when its base id is present', () => {
    // 有基础兄弟 → 跳过
    expect(shouldSkipAutoAlias('deepseek-ai/DeepSeek-V4.1-Flash-1017:auto', true)).toBe(true);
    // 无基础兄弟（该模型只有 :auto 形态）→ 不跳过
    expect(shouldSkipAutoAlias('Qwen/Qwen4-35B-A3B:auto', false)).toBe(false);
    // 基础名本身 → 永不跳过
    expect(shouldSkipAutoAlias('deepseek-ai/DeepSeek-V4.1-Flash-1017', true)).toBe(false);
    // 非 :auto 候选 → 永不跳过
    expect(shouldSkipAutoAlias('foo', true)).toBe(false);
    expect(shouldSkipAutoAlias('foo:free', true)).toBe(false);
  });
});
