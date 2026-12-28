import { describe, expect, it } from 'vitest';
import { kindOf } from '../../che/audit-model-kind.js';

describe('kindOf (audit model-name classifier)', () => {
  it('does not misclassify thinkingmachines/inkling-2-* as video', () => {
    // Inkling-2-Mini / -Small 是三次元视觉语言 chat 模型（HF pipeline_tag
    // image-text-to-text + conversational + moe，2026-12 查证），不是视频模型；
    // 名称中的 "kling" 子串曾被 kling 正则误命中。
    expect(kindOf('thinkingmachines/inkling-2-mini')).toBe('chat');
    expect(kindOf('thinkingmachines/inkling-2-small')).toBe('chat');
    expect(kindOf('INKLING-2-MINI')).toBe('chat');
    // NVIDIA 承载的这两个候选必须按 chat 进探测，让探针结论说话。
    expect(kindOf('thinkingmachines/inkling')).toBe('chat');
  });

  it('still classifies real kling video models as video', () => {
    expect(kindOf('kling-v2')).toBe('video');
    expect(kindOf('kling')).toBe('video');
    expect(kindOf('kuaishou/kling-v1.6')).toBe('video');
    expect(kindOf('kling_ai')).toBe('video');
    expect(kindOf('klingon-1')).toBe('video');
  });

  it('keeps other video markers working', () => {
    expect(kindOf('seedance-1.0-pro')).toBe('video');
    expect(kindOf('google/veo-3')).toBe('video');
    expect(kindOf('sora-2')).toBe('video');
    expect(kindOf('hailuo-02')).toBe('video');
    expect(kindOf('nvidia/ai-synthetic-video-detector')).toBe('video');
  });

  it('classifies the other NVIDIA audit candidates as before', () => {
    expect(kindOf('nvidia/embed-qa-4')).toBe('embedding');
    expect(kindOf('nvidia/nv-embedqa-mistral-7b-v2')).toBe('embedding');
    expect(kindOf('nvidia/nemotron-3.5-embed-8b')).toBe('embedding');
    expect(kindOf('nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1')).toBe('embedding');
    expect(kindOf('fastino/gliner2-pii')).toBe('chat');
    expect(kindOf('moonshotai/kimi-k3.1-pro')).toBe('chat');
    expect(kindOf('nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe('chat');
    expect(kindOf('qwen/qwen4-35b-a3b')).toBe('chat');
    expect(kindOf('nvidia/llama-3.1-nemoguard-8b-topic-control')).toBe('moderation');
    expect(kindOf('nvidia/nvclip')).toBe('chat');
  });

  it('keeps existing non-chat families intact', () => {
    expect(kindOf('BAAI/bge-reranker-v2-m3')).toBe('rerank');
    expect(kindOf('BAAI/bge-m3')).toBe('embedding');
    expect(kindOf('openai/whisper-large-v3')).toBe('transcription');
    expect(kindOf('FunAudioLLM/SenseVoiceSmall')).toBe('transcription');
    expect(kindOf('voxtral-mini')).toBe('transcription');
    expect(kindOf('voxtral-tts')).toBe('tts');
    expect(kindOf('mistral/ocr-2503')).toBe('ocr');
    expect(kindOf('gpt-realtime')).toBe('realtime');
    expect(kindOf('black-forest-labs/FLUX.1-schnell')).toBe('image');
    expect(kindOf('gpt-image-1')).toBe('image');
    expect(kindOf('foo/bar-model')).toBe('chat');
  });
});
