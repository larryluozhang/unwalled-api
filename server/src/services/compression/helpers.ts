import type { ChatMessage } from '@freellmapi/shared/types.js';
import { countTokens } from './tokenizer.js';
import type { ToolCallOrigin } from './types.js';

export function textContent(message: ChatMessage): string | null {
  return typeof message.content === 'string' ? message.content : null;
}

export function withTextContent(message: ChatMessage, content: string): ChatMessage {
  return { ...message, content };
}

export function messageChars(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === 'string') return sum + message.content.length;
    if (!Array.isArray(message.content)) return sum;
    return sum + message.content.reduce((n, block) => {
      if (typeof block === 'string') return n + block.length;
      return n + (typeof block?.text === 'string' ? block.text.length : 0);
    }, 0);
  }, 0);
}

export function messageTokens(messages: ChatMessage[], model?: string | null): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === 'string') return sum + countTokens(message.content, model);
    if (!Array.isArray(message.content)) return sum;
    return sum + message.content.reduce((tokens, block) => {
      if (typeof block === 'string') return tokens + countTokens(block, model);
      return tokens + (typeof block?.text === 'string' ? countTokens(block.text, model) : 0);
    }, 0);
  }, 0);
}

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

export function buildToolCallOrigins(messages: ChatMessage[]): Map<string, ToolCallOrigin> {
  const origins = new Map<string, ToolCallOrigin>();
  messages.forEach((message, messageIndex) => {
    for (const call of message.tool_calls ?? []) {
      if (!call.id) continue;
      origins.set(call.id, {
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        messageIndex,
      });
    }
  });
  return origins;
}

export function allMessageText(messages: ChatMessage[]): string {
  return messages.map(message => {
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content.map(block => {
      if (typeof block === 'string') return block;
      return typeof block?.text === 'string' ? block.text : '';
    }).join('');
  }).join('\n');
}
