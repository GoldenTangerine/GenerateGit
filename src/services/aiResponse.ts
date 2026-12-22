/**
 * @name: AI 响应解析
 * @Descripttion: 从三种接口的响应中提取正文、思考 Token 和用量信息
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/aiResponse.ts
 */

import * as logger from '../utils/logger';
import {
  AnthropicApiResponse,
  AnthropicUsage,
  extractAnthropicResponseText,
  extractResponseReasoningTokens,
  ResolvedApiMode,
  sanitizeThinkingResponseText
} from '../utils/requestPayload';
import { compactText, createTruncatedError, RESPONSE_PREVIEW_MAX_CHARS, RESPONSE_SUMMARY_MAX_CHARS } from './aiHttp';

/**
 * AI API 响应结构
 */
export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: {
    index: number;
    message: {
      role: string;
      content: unknown;
      reasoning_content?: string;
      refusal?: string;
    };
    text?: string;
    finish_reason: string;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

export interface ResponsesApiResponse {
  id: string;
  object: string;
  created_at?: number;
  model: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output_text?: string;
  output?: Array<{
    type: string;
    role?: string;
    summary?: Array<{
      type: string;
      text?: string;
    }>;
    content?: Array<{
      type: string;
      text?: string;
    }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    output_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

export type ApiResponse = ChatCompletionResponse | ResponsesApiResponse | AnthropicApiResponse;

/**
 * 判断响应是否因达到输出 token 上限而被截断
 */
export function isTruncatedResponse(mode: ResolvedApiMode, data: ApiResponse): boolean {
  if (mode === 'anthropic') {
    return (data as AnthropicApiResponse).stop_reason === 'max_tokens';
  }
  if (mode === 'openai-responses') {
    const response = data as ResponsesApiResponse;
    return response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens';
  }
  const { choices } = data as ChatCompletionResponse;
  return Array.isArray(choices) && choices.some((choice) => choice?.finish_reason === 'length');
}

export function extractGeneratedText(mode: ResolvedApiMode, data: ApiResponse): string {
  const text = findGeneratedText(mode, data);
  if (text) {
    return text;
  }
  if (isTruncatedResponse(mode, data)) {
    throw createTruncatedError();
  }
  logger.errorBlock('API 响应缺少可用文本内容', buildExtractionFailureFields(mode, data));
  throw new Error('API 返回结果缺少可用文本，请查看 AI Git Commit 日志中的响应摘要');
}

function findGeneratedText(mode: ResolvedApiMode, data: ApiResponse): string | undefined {
  if (mode === 'anthropic') {
    return tryExtractText((value) => extractAnthropicResponseText(value as AnthropicApiResponse), data);
  }

  const primaryExtractor = mode === 'openai-responses'
    ? (value: unknown) => extractResponsesText(value as ResponsesApiResponse)
    : (value: unknown) => extractChatCompletionText(value as ChatCompletionResponse);
  const fallbackExtractor = mode === 'openai-responses'
    ? (value: unknown) => extractChatCompletionText(value as ChatCompletionResponse)
    : (value: unknown) => extractResponsesText(value as ResponsesApiResponse);
  const primaryText = tryExtractText(primaryExtractor, data);
  if (primaryText) {
    return primaryText;
  }

  const fallbackText = tryExtractText(fallbackExtractor, data);
  if (fallbackText) {
    logger.warnBlock('API 响应格式与当前模式不一致，已自动回退解析', [
      { label: '当前模式', value: mode },
      { label: '回退模式', value: mode === 'openai-responses' ? 'openai-chat' : 'openai-responses' },
      { label: '对象类型', value: readStringField(data, 'object') || '未知' }
    ]);
  }
  return fallbackText;
}

export function shouldRetryWithStream(
  mode: ResolvedApiMode,
  data: ApiResponse
): boolean {
  if (mode === 'anthropic') {
    return !extractAnthropicResponseText(data as AnthropicApiResponse);
  }
  if (mode !== 'openai-chat' || !('choices' in data) || !Array.isArray(data.choices) || data.choices.length === 0) {
    return false;
  }

  const objectType = readStringField(data, 'object') || '';
  if (!objectType.startsWith('chat.completion')) {
    return false;
  }

  return data.choices.some((choice) => {
    const content = extractTextFromUnknown(choice?.message?.content);
    const directText = extractTextFromUnknown(choice?.text);
    return !content && !directText && readStringField(choice?.message, 'role') === 'assistant';
  });
}

function extractChatCompletionText(data: ChatCompletionResponse): string {
  if (!data.choices || data.choices.length === 0) {
    throw new Error('API 返回结果为空');
  }

  for (const choice of data.choices) {
    const message = extractTextFromUnknown(choice?.message?.content);
    if (message) {
      return message;
    }

    const directText = extractTextFromUnknown(choice?.text);
    if (directText) {
      return directText;
    }
  }

  throw new Error('API 返回结果为空');
}

function extractResponsesText(data: ResponsesApiResponse): string {
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }

  if (!Array.isArray(data.output) || data.output.length === 0) {
    throw new Error('API 返回结果为空');
  }

  const messageText = data.output
    .filter((item) => item.type === 'message')
    .map((item) => extractTextFromUnknown(item.content))
    .filter(Boolean)
    .join('\n')
    .trim();

  if (!messageText) {
    throw new Error('API 返回结果为空');
  }

  return messageText;
}

export function extractReasoningTokens(data: ApiResponse | undefined): number | undefined {
  if (!data) {
    return undefined;
  }
  const mode: ResolvedApiMode = 'choices' in data
    ? 'openai-chat'
    : ('output' in data || 'output_text' in data)
      ? 'openai-responses'
      : 'anthropic';
  return extractResponseReasoningTokens(mode, data);
}

function tryExtractText(
  extractor: (data: unknown) => string,
  data: unknown
): string | undefined {
  try {
    const text = extractor(data);
    return text.trim() || undefined;
  } catch {
    return undefined;
  }
}

function extractTextFromUnknown(value: unknown, depth = 0): string {
  if (depth > 4 || value === undefined || value === null) {
    return '';
  }

  if (typeof value === 'string') {
    return value.trim();
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => extractTextFromUnknown(item, depth + 1))
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  if (typeof value !== 'object') {
    return '';
  }

  const record = value as Record<string, unknown>;
  const candidateKeys = ['text', 'value', 'content'];
  const fragments = candidateKeys
    .map((key) => extractTextFromUnknown(record[key], depth + 1))
    .filter(Boolean);

  if (fragments.length > 0) {
    return fragments.join('\n').trim();
  }

  return '';
}

function buildExtractionFailureFields(
  mode: ResolvedApiMode,
  data: ApiResponse
): logger.LogField[] {
  const fields: Array<logger.LogField | undefined> = [
    { label: '接口模式', value: mode },
    { label: '对象类型', value: readStringField(data, 'object') || readStringField(data, 'type') || '未知' },
    { label: '模型', value: readStringField(data, 'model') || '未知' }
  ];

  if ('choices' in data) {
    const firstChoice = data.choices?.[0];
    const message = firstChoice?.message as Record<string, unknown> | undefined;
    fields.push(
      { label: 'choices 数量', value: Array.isArray(data.choices) ? data.choices.length : 0 },
      { label: 'finish_reason', value: readStringField(firstChoice, 'finish_reason') || '未知' },
      { label: 'content 类型', value: describeValueShape(message?.content) },
      message && typeof message.refusal === 'string' && message.refusal.trim()
        ? { label: 'refusal', value: compactText(message.refusal, RESPONSE_SUMMARY_MAX_CHARS) }
        : undefined,
      { label: '响应预览', value: buildSuccessfulResponsePreview(data) }
    );
  } else if ('output' in data || 'output_text' in data) {
    fields.push(
      { label: 'output 数量', value: Array.isArray(data.output) ? data.output.length : 0 },
      { label: 'output_text 类型', value: describeValueShape(data.output_text) },
      { label: '响应预览', value: buildSuccessfulResponsePreview(data) }
    );
  } else if ('content' in data) {
    fields.push(
      { label: 'content 数量', value: Array.isArray(data.content) ? data.content.length : 0 },
      { label: '响应预览', value: buildSuccessfulResponsePreview(data) }
    );
  } else {
    fields.push({ label: '响应预览', value: buildSuccessfulResponsePreview(data) });
  }

  return fields.filter((field): field is logger.LogField => Boolean(field));
}

function buildSuccessfulResponsePreview(data: ApiResponse): string {
  try {
    return compactText(sanitizeThinkingResponseText(JSON.stringify(data)), RESPONSE_PREVIEW_MAX_CHARS);
  } catch {
    return '[响应对象无法序列化]';
  }
}

function describeValueShape(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return `array(${value.length})`;
  }
  return typeof value;
}

export function readStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  return typeof record[key] === 'string' ? record[key] as string : undefined;
}

export function createChatCompletionUsageEnvelope(
  model: string,
  usage?: ChatCompletionResponse['usage']
): ChatCompletionResponse | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    id: 'stream-fallback',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [],
    usage
  };
}

export function createAnthropicUsageEnvelope(
  model: string,
  usage?: AnthropicUsage
): AnthropicApiResponse | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    id: 'stream-fallback',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    usage
  };
}

export function logUsage(mode: ResolvedApiMode, data: ApiResponse): void {
  if (!data.usage) {
    return;
  }

  if (mode === 'openai-responses') {
    const usage = data.usage as ResponsesApiResponse['usage'];
    logger.infoBlock('Token 使用统计', [
      { label: 'input', value: usage?.input_tokens ?? '-' },
      { label: 'output', value: usage?.output_tokens ?? '-' },
      { label: 'total', value: usage?.total_tokens ?? '-' }
    ]);
    return;
  }

  if (mode === 'anthropic') {
    const usage = data.usage as AnthropicUsage;
    const total = typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number'
      ? usage.input_tokens + usage.output_tokens
      : '-';
    logger.infoBlock('Token 使用统计', [
      { label: 'input', value: usage.input_tokens ?? '-' },
      { label: 'output', value: usage.output_tokens ?? '-' },
      { label: 'total', value: total }
    ]);
    return;
  }

  const usage = data.usage as ChatCompletionResponse['usage'];
  logger.infoBlock('Token 使用统计', [
    { label: 'prompt', value: usage?.prompt_tokens ?? '-' },
    { label: 'completion', value: usage?.completion_tokens ?? '-' },
    { label: 'total', value: usage?.total_tokens ?? '-' }
  ]);
}
