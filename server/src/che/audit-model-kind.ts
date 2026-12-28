/**
 * che/audit-model-kind — 模型名粗判类型（决定审计探测端点与注册去向）。
 *
 * 从 model-audit.ts 抽出以便单测（model-audit.ts 是顶层 await main() 的脚本）。
 * 纯字符串判断，不访问 DB/网络。
 */

export type ModelKind =
  | 'chat' | 'embedding' | 'rerank' | 'transcription' | 'tts' | 'ocr' | 'image' | 'video' | 'moderation' | 'realtime';

/** 按模型名粗判类型（决定探测端点与注册去向） */
export function kindOf(modelId: string): ModelKind {
  const t = modelId.toLowerCase();
  // che.29: rerank 必须先于 bge- 判定（bge-reranker-v2-m3 含 bge- 会被误判 embedding）
  if (/rerank/.test(t)) return 'rerank';
  // che.21: bge/gte/e5/jina 等向量模型名不含 embed——.cn 审计把 BAAI/bge-* 误判 chat 报 not_callable
  if (/embed|bge-|gte-|e5-|jina|text-embedding/.test(t)) return 'embedding';
  // che.29: XingChenASR/SenseVoice 等国产 ASR 命名
  if (/whisper|transcribe|(^|[^a-z])asr([^a-z]|$)|sensevoice/.test(t)) return 'transcription';
  if (/voxtral.*tts|orpheus|(^|[^a-z])tts([^a-z]|$)/.test(t)) return 'tts';
  if (/voxtral/.test(t)) return 'transcription';
  if (/ocr/.test(t)) return 'ocr';
  if (/moderation|prompt-guard|safeguard|guard-/.test(t)) return 'moderation';
  if (/realtime/.test(t)) return 'realtime';
  // che.29: 视频生成模型单列（seedance 等任务制 API 与 image 不同）。
  // 2026-12-28：`kling` 必须词首匹配（前面不是字母）——`inkling` 含子串 `kling`
  // 曾被误判 video（thinkingmachines/inkling-2-* 实为 image-text-to-text 视觉
  // 语言 chat 模型，HF pipeline_tag 实证）。kling-v2 / kling 等真 kling 名字保留。
  if (/seedance|video|veo|sora|(?<![a-z])kling|hailuo/.test(t)) return 'video';
  if (/image|flux|diffusion|dall-e|seedream|imagen|kolors|sdxl|stable-diffusion/.test(t)) return 'image';
  return 'chat';
}
