import { encode as encodeCl100kBase } from 'gpt-tokenizer/esm/encoding/cl100k_base';
import { encode as encodeGpt2 } from 'gpt-tokenizer/esm/encoding/gpt2';
import { encode as encodeO200kBase } from 'gpt-tokenizer/esm/encoding/o200k_base';
import { encode as encodeO200kHarmony } from 'gpt-tokenizer/esm/encoding/o200k_harmony';

export type TokenizerEncoding = 'cl100k_base' | 'gpt2' | 'o200k_base' | 'o200k_harmony';

type EncodeText = (text: string) => number[];

const ENCODERS: Record<TokenizerEncoding, EncodeText> = {
  cl100k_base: encodeCl100kBase,
  gpt2: encodeGpt2,
  o200k_base: encodeO200kBase,
  o200k_harmony: encodeO200kHarmony,
};

const MODEL_ENCODINGS: Array<{ pattern: RegExp; encoding: TokenizerEncoding }> = [
  { pattern: /(^|[/:@-])gpt-?oss\b/i, encoding: 'o200k_harmony' },
  { pattern: /(^|[/:@-])(gpt-4o|gpt-4\.1|gpt-5|o[134](-|$)|o4)/i, encoding: 'o200k_base' },
  { pattern: /(^|[/:@-])(gpt-4|gpt-3\.5)/i, encoding: 'cl100k_base' },
];

export function tokenizerEncodingForModel(model?: string | null): TokenizerEncoding | null {
  if (!model) return null;
  const normalized = model.replace(/^models\//, '');
  for (const candidate of MODEL_ENCODINGS) {
    if (candidate.pattern.test(normalized)) return candidate.encoding;
  }
  return null;
}

export function countTokens(text: string, model?: string | null): number {
  if (!text) return 0;
  try {
    const encoding = tokenizerEncodingForModel(model);
    if (encoding) return ENCODERS[encoding](text).length;
    return estimateTokensFromText(text);
  } catch {
    return estimateTokensFromText(text);
  }
}

/**
 * Conservative fallback for models without a mapped BPE encoding. The exact
 * tokenizer is deliberately limited to known model families; keeping this path
 * arithmetic-only preserves the synchronous, fail-open compression hot path.
 */
export function estimateTokensFromText(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}
