/**
 * @name: AI 配置读取
 * @Descripttion: 读取并校验扩展配置，提供统一的默认值与回退逻辑
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/aiConfig.ts
 */

import * as vscode from 'vscode';
import * as logger from '../utils/logger';
import { DEFAULT_SUMMARY_ONLY_PATTERNS } from '../utils/diffFilter';
import {
  COMMIT_LANGUAGES,
  CommitLanguage,
  DEFAULT_DESCRIPTION_LENGTH_RANGE,
  DEFAULT_TITLE_LENGTH_RANGE,
  DESCRIPTION_LENGTH_RANGES,
  DescriptionLengthRange,
  TITLE_LENGTH_RANGES,
  TitleLengthRange
} from '../utils/prompt';
import {
  ApiMode,
  normalizeApiMode,
  RequestBodyOverrides,
  ResolvedApiMode,
  ThinkingSupportState
} from '../utils/requestPayload';

type ChatCompletionsDelivery = 'non-stream-first' | 'stream-first';
type DiffMergeMode = 'local' | 'remote';

const DEFAULT_RETRY_COUNT = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_RETRY_STATUS_CODES = [408, 429, 500, 502, 503, 504];

const DEFAULT_API_ENDPOINT = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_API_MODE: ApiMode = 'auto';
const DEFAULT_CHAT_COMPLETIONS_DELIVERY: ChatCompletionsDelivery = 'non-stream-first';
const DEFAULT_MAX_DIFF_LENGTH = 20000;
const MIN_MAX_DIFF_LENGTH = 1000;
const DEFAULT_DIFF_MERGE_MODE: DiffMergeMode = 'local';
const DEFAULT_DIFF_CONCURRENCY = 3;
const MAX_DIFF_CONCURRENCY = 10;
const DEFAULT_MERGE_RETRY_COUNT = 5;
const DEFAULT_MAX_OUTPUT_TOKENS = 10000;
const DEFAULT_THINKING_ENABLED = true;
const DEFAULT_THINKING_EFFORT = 'medium';
const DEFAULT_LANGUAGE: CommitLanguage = 'zh-CN';
const DEFAULT_CONFIRM_CHUNK_THRESHOLD = 5;
const DEFAULT_STREAM_TO_INPUT_BOX = true;

export interface GenerateCommitConfig {
  apiEndpoint: string;
  apiKey: string;
  model: string;
  apiMode: ApiMode;
  chatCompletionsDelivery: ChatCompletionsDelivery;
  chatCompletionsDeliveryExplicit: boolean;
  thinkingEnabled: boolean;
  thinkingEffort: string;
  requestBodyOverrides: RequestBodyOverrides;
  thinkingSupport: ThinkingSupportState;
  loggedIgnoredOverrideFields: Set<string>;
  customPrompt: string;
  outputTemplate: string;
  titleLengthRange: TitleLengthRange;
  descriptionLengthRange: DescriptionLengthRange;
  maxOutputTokens: number;
  redactPatterns: string[];
  maxDiffLength: number;
  diffMergeMode: DiffMergeMode;
  diffConcurrency: number;
  mergeModel: string;
  mergeRetryCount: number;
  mergePrompt: string;
  retryCount: number;
  requestTimeoutMs: number;
  retryStatusCodes: number[];
  summaryOnlyPatterns: string[];
  compactDeletedFiles: boolean;
  language: CommitLanguage;
  confirmChunkThreshold: number;
  streamToInputBox: boolean;
}

/**
 * 获取扩展配置
 */
export function getConfig(apiKey: string): GenerateCommitConfig {
  const config = vscode.workspace.getConfiguration('generateGitCommit');
  return {
    apiEndpoint: config.get<string>('apiEndpoint') || DEFAULT_API_ENDPOINT,
    apiKey,
    model: config.get<string>('model') || DEFAULT_MODEL,
    apiMode: resolveApiMode(config.get<string>('apiMode')),
    chatCompletionsDelivery: resolveChatCompletionsDelivery(config.get<string>('chatCompletionsDelivery')),
    chatCompletionsDeliveryExplicit: isExplicitlyConfigured(config, 'chatCompletionsDelivery'),
    thinkingEnabled: config.get<boolean>('thinkingEnabled') ?? DEFAULT_THINKING_ENABLED,
    thinkingEffort: config.get<string>('thinkingEffort')?.trim() || DEFAULT_THINKING_EFFORT,
    requestBodyOverrides: resolveRequestBodyOverrides(config.get<unknown>('requestBodyOverrides')),
    thinkingSupport: {
      supportByKey: new Map<string, boolean>(),
      probeByKey: new Map<string, Promise<boolean>>()
    },
    loggedIgnoredOverrideFields: new Set<string>(),
    customPrompt: config.get<string>('customPrompt') || '',
    outputTemplate: config.get<string>('outputTemplate') || '',
    titleLengthRange: resolveTitleLengthRange(config.get<string>('titleLengthRange')),
    descriptionLengthRange: resolveDescriptionLengthRange(config.get<string>('descriptionLengthRange')),
    maxOutputTokens: resolveMaxOutputTokens(config.get<number>('maxOutputTokens')),
    redactPatterns: config.get<string[]>('redactPatterns') || [],
    maxDiffLength: resolveMaxDiffLength(config.get<number>('maxDiffLength')),
    diffMergeMode: resolveDiffMergeMode(config.get<string>('diffMergeMode')),
    diffConcurrency: resolveDiffConcurrency(config.get<number>('diffConcurrency')),
    mergeModel: config.get<string>('mergeModel')?.trim() || '',
    mergeRetryCount: resolveRetryCount(
      config.get<number>('mergeRetryCount'),
      DEFAULT_MERGE_RETRY_COUNT
    ),
    mergePrompt: config.get<string>('mergePrompt') || '',
    retryCount: resolveRetryCount(config.get<number>('retryCount')),
    requestTimeoutMs: resolveTimeoutMs(config.get<number>('requestTimeoutMs')),
    retryStatusCodes: resolveRetryStatusCodes(config.get<number[]>('retryStatusCodes')),
    summaryOnlyPatterns: config.get<string[]>('summaryOnlyPatterns') ?? DEFAULT_SUMMARY_ONLY_PATTERNS,
    compactDeletedFiles: config.get<boolean>('compactDeletedFiles') ?? true,
    language: resolveLanguage(config.get<string>('language')),
    confirmChunkThreshold: resolveConfirmChunkThreshold(config.get<number>('confirmChunkThreshold')),
    streamToInputBox: config.get<boolean>('streamToInputBox') ?? DEFAULT_STREAM_TO_INPUT_BOX
  };
}

function isExplicitlyConfigured(config: vscode.WorkspaceConfiguration, key: string): boolean {
  const inspected = config.inspect(key);
  return inspected?.globalValue !== undefined
    || inspected?.workspaceValue !== undefined
    || inspected?.workspaceFolderValue !== undefined;
}

function resolveLanguage(value: string | undefined): CommitLanguage {
  if (value && (COMMIT_LANGUAGES as readonly string[]).includes(value)) {
    return value as CommitLanguage;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`language 配置无效: ${value}，已回退为 ${DEFAULT_LANGUAGE}`);
  }
  return DEFAULT_LANGUAGE;
}

function resolveConfirmChunkThreshold(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    return DEFAULT_CONFIRM_CHUNK_THRESHOLD;
  }
  return Math.floor(value);
}

function resolveRequestBodyOverrides(value: unknown): RequestBodyOverrides {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    logger.warn('requestBodyOverrides 必须是对象，已忽略当前配置');
    return {};
  }

  const modes: ResolvedApiMode[] = ['anthropic', 'openai-chat', 'openai-responses'];
  const record = value as Record<string, unknown>;
  const overrides: RequestBodyOverrides = {};
  modes.forEach((mode) => {
    const modeValue = record[mode];
    if (modeValue === undefined) {
      return;
    }
    if (!modeValue || typeof modeValue !== 'object' || Array.isArray(modeValue)) {
      logger.warn(`requestBodyOverrides.${mode} 必须是对象，已忽略该模式配置`);
      return;
    }
    overrides[mode] = modeValue;
  });
  return overrides;
}

function resolveApiMode(value: string | undefined): ApiMode {
  const normalized = normalizeApiMode(value);
  if (normalized) {
    return normalized;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`apiMode 配置无效: ${value}，已回退为 ${DEFAULT_API_MODE}`);
  }
  return DEFAULT_API_MODE;
}

function resolveChatCompletionsDelivery(value: string | undefined): ChatCompletionsDelivery {
  if (value === 'non-stream-first' || value === 'stream-first') {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`chatCompletionsDelivery 配置无效: ${value}，已回退为 ${DEFAULT_CHAT_COMPLETIONS_DELIVERY}`);
  }
  return DEFAULT_CHAT_COMPLETIONS_DELIVERY;
}

export function describeChatCompletionsDelivery(value: ChatCompletionsDelivery): string {
  return value === 'stream-first' ? '优先流式，失败后回退非流式' : '优先非流式，缺正文时回退流式';
}

function resolveRetryCount(value: number | undefined, defaultValue = DEFAULT_RETRY_COUNT): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return defaultValue;
  }
  return Math.max(0, Math.floor(value));
}

function resolveMaxDiffLength(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return DEFAULT_MAX_DIFF_LENGTH;
  }

  const normalized = Math.floor(value);
  if (normalized < MIN_MAX_DIFF_LENGTH) {
    logger.warn(`maxDiffLength 不能小于 ${MIN_MAX_DIFF_LENGTH}，已按最小值处理`);
    return MIN_MAX_DIFF_LENGTH;
  }
  return normalized;
}

function resolveTitleLengthRange(value: string | undefined): TitleLengthRange {
  if (value && (TITLE_LENGTH_RANGES as readonly string[]).includes(value)) {
    return value as TitleLengthRange;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`titleLengthRange 配置无效: ${value}，已回退为 ${DEFAULT_TITLE_LENGTH_RANGE}`);
  }
  return DEFAULT_TITLE_LENGTH_RANGE;
}

function resolveDescriptionLengthRange(value: string | undefined): DescriptionLengthRange {
  if (value && (DESCRIPTION_LENGTH_RANGES as readonly string[]).includes(value)) {
    return value as DescriptionLengthRange;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`descriptionLengthRange 配置无效: ${value}，已回退为 ${DEFAULT_DESCRIPTION_LENGTH_RANGE}`);
  }
  return DEFAULT_DESCRIPTION_LENGTH_RANGE;
}

function resolveMaxOutputTokens(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 1) {
    return DEFAULT_MAX_OUTPUT_TOKENS;
  }
  return Math.floor(value);
}

function resolveDiffMergeMode(value: string | undefined): DiffMergeMode {
  if (value === 'local' || value === 'remote') {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    logger.warn(`diffMergeMode 配置无效: ${value}，已回退为 ${DEFAULT_DIFF_MERGE_MODE}`);
  }
  return DEFAULT_DIFF_MERGE_MODE;
}

function resolveDiffConcurrency(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return DEFAULT_DIFF_CONCURRENCY;
  }
  return Math.min(MAX_DIFF_CONCURRENCY, Math.max(1, Math.floor(value)));
}

function resolveTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  return Math.floor(value);
}

function resolveRetryStatusCodes(value: number[] | undefined): number[] {
  if (!Array.isArray(value)) {
    return [...DEFAULT_RETRY_STATUS_CODES];
  }
  if (value.length === 0) {
    return [];
  }

  const normalized = value
    .map((code) => Number(code))
    .filter((code) => Number.isInteger(code) && code >= 100 && code <= 599);
  const unique = Array.from(new Set(normalized));

  if (unique.length === 0) {
    logger.warn('retryStatusCodes 配置无有效状态码，已回退默认配置');
    return [...DEFAULT_RETRY_STATUS_CODES];
  }

  return unique;
}
