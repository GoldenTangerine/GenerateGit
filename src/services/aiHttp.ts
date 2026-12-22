/**
 * @name: AI 请求与重试
 * @Descripttion: 提供超时、重试、错误分类和错误响应解析能力
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/aiHttp.ts
 */

import { createAbortError, waitForDelay } from '../utils/largeDiff';
import * as logger from '../utils/logger';
import { ResolvedApiTarget, sanitizeThinkingResponseText } from '../utils/requestPayload';

const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 5000;
const MAX_RETRY_AFTER_MS = 60000;
const RETRYABLE_STATUS_HINT_THRESHOLD = 2;

const NON_RETRYABLE_ERROR_NAME = 'NonRetryableError';
const TRANSIENT_CLIENT_STATUS_CODES = new Set([408, 409, 425, 429]);
const RESPONSE_BODY_READ_TIMEOUT_MS = 1200;
const RESPONSE_BODY_MAX_CHARS = 4000;
export const RESPONSE_SUMMARY_MAX_CHARS = 240;
export const RESPONSE_PREVIEW_MAX_CHARS = 400;

export interface RequestWithRetryOptions {
  retryCount: number;
  timeoutMs: number;
  retryStatusCodes: Set<number>;
  signal?: AbortSignal;
  // 流式请求时回调当前已收到的正文，用于实时预览
  onTextDelta?: (text: string) => void;
  // 流式请求时回调本次新增的思考内容，用于实时输出到思考通道
  onThinkingDelta?: (delta: string) => void;
  // 每次开始读取流式响应体时回调，便于区分重试后的新内容
  onStreamStart?: () => void;
}

interface ResponseErrorDetails {
  summary: string;
  preview?: string;
  contentType?: string;
  requestId?: string;
  code?: string;
  param?: string;
}

export interface ApiRequestError extends Error {
  status: number;
  responseDetails: ResponseErrorDetails;
}

/**
 * 创建重试也无法恢复的错误，调用方应直接结束流程
 */
function createNonRetryableError(message: string): Error {
  const error = new Error(message);
  error.name = NON_RETRYABLE_ERROR_NAME;
  return error;
}

export function createTruncatedError(): Error {
  return createNonRetryableError(
    '模型输出达到 maxOutputTokens 上限被截断，请调大 maxOutputTokens，或降低 thinkingEffort / maxDiffLength 后重试'
  );
}

/**
 * 判断错误是否重试也无法恢复：输出截断，或鉴权、参数、地址等 4xx 错误（retryStatusCodes 中显式配置的除外）
 */
export function isPermanentError(error: unknown, retryStatusCodes: Set<number>): boolean {
  if (error instanceof Error && error.name === NON_RETRYABLE_ERROR_NAME) {
    return true;
  }
  return isApiRequestError(error)
    && error.status >= 400
    && error.status < 500
    && !TRANSIENT_CLIENT_STATUS_CODES.has(error.status)
    && !retryStatusCodes.has(error.status);
}

function isRetryableStatus(status: number, retryableStatusCodes: Set<number>): boolean {
  return retryableStatusCodes.has(status);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isRetryableFetchError(error: unknown): boolean {
  // 已拿到明确响应的错误由状态码决定是否重试，不能根据错误文案误判为网络异常
  if (!(error instanceof Error) || isApiRequestError(error) || error.name === NON_RETRYABLE_ERROR_NAME) {
    return false;
  }
  if (isAbortError(error)) {
    return true;
  }
  const message = error.message.toLowerCase();
  if (message.includes('invalid url') || message.includes('only absolute urls')) {
    return false;
  }
  return (
    message.includes('fetch') ||
    message.includes('network') ||
    message.includes('timeout') ||
    message.includes('econn') ||
    message.includes('socket')
  );
}

export function getRetryDelayMs(attempt: number): number {
  const baseDelay = Math.min(RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1), RETRY_MAX_DELAY_MS);
  const jitter = Math.floor(Math.random() * 200);
  return baseDelay + jitter;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterHeader(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delayMs = dateMs - Date.now();
    if (delayMs > 0) {
      return Math.min(delayMs, MAX_RETRY_AFTER_MS);
    }
  }

  return null;
}

export function createApiRequestError(
  message: string,
  status: number,
  responseDetails: ResponseErrorDetails
): ApiRequestError {
  const error = new Error(message) as ApiRequestError;
  error.name = 'ApiRequestError';
  error.status = status;
  error.responseDetails = responseDetails;
  return error;
}

export function isApiRequestError(error: unknown): error is ApiRequestError {
  if (!(error instanceof Error)) {
    return false;
  }
  const requestError = error as Partial<ApiRequestError>;
  return typeof requestError.status === 'number' && Boolean(requestError.responseDetails);
}

export function buildHttpErrorMessage(
  response: Response,
  details: ResponseErrorDetails,
  apiTarget: ResolvedApiTarget
): string {
  const { status } = response;
  if (status === 404) {
    return `API 请求失败: 404 Not Found，请检查 API 地址、接口模式与模型配置是否匹配。当前端点: ${apiTarget.endpoint}`;
  }

  return `API 请求失败: ${buildStatusLabel(response)}，${details.summary}`;
}

/**
 * 读取错误响应详情；读取结束后会释放响应体，调用方无需再次取消
 */
export async function extractResponseErrorDetails(response: Response): Promise<ResponseErrorDetails> {
  const contentType = response.headers.get('content-type') || undefined;
  const requestId = getResponseRequestId(response.headers);
  const bodyText = await readResponseText(response);
  const summary = summarizeResponseBody(bodyText, contentType);
  const preview = buildResponsePreview(bodyText);

  return {
    summary,
    preview: preview && preview !== summary ? preview : undefined,
    contentType,
    requestId,
    ...extractJsonErrorFields(bodyText)
  };
}

function getResponseRequestId(headers: Headers): string | undefined {
  return headers.get('x-request-id')
    || headers.get('request-id')
    || headers.get('cf-ray')
    || headers.get('x-amzn-requestid')
    || undefined;
}

async function readResponseText(response: Response): Promise<string | undefined> {
  if (!response.body) {
    return readResponseTextFallback(response);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalChars = 0;
  let truncated = false;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    void reader.cancel('timeout');
  }, RESPONSE_BODY_READ_TIMEOUT_MS);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) {
        continue;
      }

      const remainingChars = RESPONSE_BODY_MAX_CHARS - totalChars;
      if (remainingChars <= 0) {
        truncated = true;
        break;
      }

      if (chunk.length > remainingChars) {
        chunks.push(chunk.slice(0, remainingChars));
        totalChars = RESPONSE_BODY_MAX_CHARS;
        truncated = true;
        break;
      }

      chunks.push(chunk);
      totalChars += chunk.length;
    }

    if (!truncated && !timedOut) {
      const tail = decoder.decode();
      if (tail) {
        const remainingChars = RESPONSE_BODY_MAX_CHARS - totalChars;
        if (tail.length > remainingChars) {
          chunks.push(tail.slice(0, Math.max(remainingChars, 0)));
          truncated = true;
        } else {
          chunks.push(tail);
        }
      }
    }
  } catch {
    // ignore and use any partial content that was already captured
  } finally {
    clearTimeout(timeoutId);
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }

  return finalizeResponseText(chunks.join(''), {
    truncated,
    timedOut
  });
}

function summarizeResponseBody(bodyText: string | undefined, contentType?: string): string {
  if (!bodyText) {
    return '响应体为空';
  }

  const jsonMessage = extractJsonErrorMessage(bodyText);
  if (jsonMessage) {
    return compactText(jsonMessage, RESPONSE_SUMMARY_MAX_CHARS);
  }

  if (isHtmlResponse(bodyText, contentType)) {
    const htmlText = stripHtmlTags(bodyText);
    return htmlText ? `HTML 响应: ${htmlText}` : 'HTML 响应内容为空';
  }

  return compactText(sanitizeThinkingResponseText(bodyText), RESPONSE_SUMMARY_MAX_CHARS);
}

function buildResponsePreview(bodyText: string | undefined): string | undefined {
  if (!bodyText) {
    return undefined;
  }

  return compactText(sanitizeThinkingResponseText(bodyText), RESPONSE_PREVIEW_MAX_CHARS);
}

function extractJsonErrorMessage(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return findErrorMessage(parsed);
  } catch {
    return undefined;
  }
}

/**
 * 提取错误响应中的结构化 code 与 param，用于准确判断错误原因
 */
function extractJsonErrorFields(text: string | undefined): { code?: string; param?: string } {
  try {
    const parsed = JSON.parse(text || '') as Record<string, unknown> | null;
    const source = (parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown> | null;
    return {
      code: typeof source?.code === 'string' ? source.code : undefined,
      param: typeof source?.param === 'string' ? source.param : undefined
    };
  } catch {
    return {};
  }
}

function findErrorMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || value === undefined || value === null) {
    return undefined;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findErrorMessage(item, depth + 1);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  if (typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const directKeys = ['message', 'detail', 'error_description', 'msg', 'title'];
  for (const key of directKeys) {
    const found = findErrorMessage(record[key], depth + 1);
    if (found) {
      return found;
    }
  }

  const nestedKeys = ['error', 'details', 'response', 'cause'];
  for (const key of nestedKeys) {
    const found = findErrorMessage(record[key], depth + 1);
    if (found) {
      return found;
    }
  }

  return undefined;
}

function isHtmlResponse(bodyText: string, contentType?: string): boolean {
  return (contentType || '').includes('text/html') || bodyText.trimStart().startsWith('<');
}

function stripHtmlTags(text: string): string {
  return compactText(text.replace(/<[^>]+>/g, ' '), RESPONSE_SUMMARY_MAX_CHARS);
}

export function compactText(text: string, maxLength: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLength) {
    return compact;
  }
  return `${compact.slice(0, maxLength)}...`;
}

async function readResponseTextFallback(response: Response): Promise<string | undefined> {
  try {
    const text = await Promise.race([
      response.text(),
      sleep(RESPONSE_BODY_READ_TIMEOUT_MS).then(() => '__READ_TIMEOUT__')
    ]);

    if (text === '__READ_TIMEOUT__') {
      return '[响应体读取超时]';
    }

    return finalizeResponseText(text, {
      truncated: text.length > RESPONSE_BODY_MAX_CHARS,
      timedOut: false
    });
  } catch {
    return undefined;
  }
}

function finalizeResponseText(
  text: string,
  options: { truncated: boolean; timedOut: boolean }
): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return options.timedOut ? '[响应体读取超时]' : undefined;
  }

  let normalized = trimmed;
  if (normalized.length > RESPONSE_BODY_MAX_CHARS) {
    normalized = normalized.slice(0, RESPONSE_BODY_MAX_CHARS);
    options.truncated = true;
  }

  if (options.truncated) {
    normalized += ' ... [已截断]';
  }

  if (options.timedOut) {
    normalized += ' ... [读取超时]';
  }

  return normalized;
}

export function buildResponseLogFields(
  response: Response,
  details: ResponseErrorDetails,
  extras: Array<logger.LogField | undefined> = []
): logger.LogField[] {
  const fields: Array<logger.LogField | undefined> = [
    { label: '状态码', value: buildStatusLabel(response) },
    ...extras,
    details.requestId ? { label: '请求 ID', value: details.requestId } : undefined,
    details.contentType ? { label: '响应类型', value: details.contentType } : undefined,
    { label: '错误摘要', value: details.summary },
    details.preview ? { label: '响应预览', value: details.preview } : undefined
  ];

  return fields.filter((field): field is logger.LogField => Boolean(field));
}

function buildStatusLabel(response: Response): string {
  return response.statusText ? `${response.status} ${response.statusText}` : `${response.status}`;
}

/**
 * 发起请求并按配置重试；consumeResponse 可调用 keepAlive 重置超时，使流式响应按“多久未收到数据”计时
 */
export async function requestWithRetry<T>(
  url: string,
  init: RequestInit,
  options: RequestWithRetryOptions,
  consumeResponse: (response: Response, keepAlive: () => void) => Promise<T>
): Promise<T> {
  const maxAttempts = options.retryCount + 1;
  let consecutiveNotFound = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    const controller = new AbortController();
    let timedOut = false;
    let retryDelayMs: number | undefined;
    const handleCancellation = () => controller.abort();
    const startTimeout = () => setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    let timeoutId = startTimeout();
    const keepAlive = () => {
      clearTimeout(timeoutId);
      timeoutId = startTimeout();
    };
    options.signal?.addEventListener('abort', handleCancellation, { once: true });

    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal
      });

      if (
        !response.ok &&
        isRetryableStatus(response.status, options.retryStatusCodes) &&
        attempt < maxAttempts
      ) {
        if (response.status === 404) {
          consecutiveNotFound += 1;
          if (consecutiveNotFound >= RETRYABLE_STATUS_HINT_THRESHOLD) {
            logger.warn('连续出现 404，请检查 API 端点或模型名称是否正确');
          }
        } else {
          consecutiveNotFound = 0;
        }

        const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
        const delayMs = Math.max(getRetryDelayMs(attempt), retryAfterMs ?? 0);
        const responseDetails = await extractResponseErrorDetails(response);
        logger.warnBlock('API 请求可重试失败', buildResponseLogFields(response, responseDetails, [
          { label: '等待重试', value: `${delayMs}ms` },
          retryAfterMs !== null ? { label: 'Retry-After', value: `${retryAfterMs}ms` } : undefined,
          { label: '重试进度', value: `${attempt}/${maxAttempts - 1}` }
        ]));
        retryDelayMs = delayMs;
      } else {
        consecutiveNotFound = 0;
        return await consumeResponse(response, keepAlive);
      }
    } catch (error) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (attempt < maxAttempts && (timedOut || isRetryableFetchError(error))) {
        const delayMs = getRetryDelayMs(attempt);
        const reason = timedOut ? '请求超时' : '网络异常';
        logger.warnBlock('API 请求异常，准备重试', [
          { label: '原因', value: reason },
          { label: '等待重试', value: `${delayMs}ms` },
          { label: '重试进度', value: `${attempt}/${maxAttempts - 1}` },
          error instanceof Error ? { label: '错误信息', value: error.message } : undefined
        ]);
        retryDelayMs = delayMs;
      } else {
        throw error;
      }
    } finally {
      clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', handleCancellation);
    }

    if (retryDelayMs !== undefined) {
      await waitForDelay(retryDelayMs, options.signal);
      continue;
    }
  }

  throw new Error('API 请求失败');
}
