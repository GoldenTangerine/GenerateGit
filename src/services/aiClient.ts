/**
 * @name: AI 请求客户端
 * @Descripttion: 按接口模式发起请求，处理流式回退、思考降级和结果校验
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/aiClient.ts
 */

import {
  createAbortError,
  extractCommitTitle,
  parseCommitTitle,
  retryAsyncTask,
  validateCommitMessage
} from '../utils/largeDiff';
import * as logger from '../utils/logger';
import {
  buildChatCompletionStreamPayload,
  buildRequestHeaders,
  buildRequestPayload,
  createStreamDeltaParser,
  extractAnthropicStreamText,
  extractChatCompletionStreamText,
  extractResponsesStreamResult,
  extractResponseThinking,
  requestWithThinkingFallback,
  ResolvedApiMode,
  ResolvedApiTarget,
  sanitizeThinkingResponseText,
  shouldFallbackThinkingRequest
} from '../utils/requestPayload';
import { GenerateCommitConfig } from './aiConfig';
import {
  buildHttpErrorMessage,
  buildResponseLogFields,
  compactText,
  createApiRequestError,
  createTruncatedError,
  extractResponseErrorDetails,
  getRetryDelayMs,
  isApiRequestError,
  isPermanentError,
  requestWithRetry,
  RequestWithRetryOptions,
  RESPONSE_PREVIEW_MAX_CHARS
} from './aiHttp';
import {
  ApiResponse,
  createAnthropicUsageEnvelope,
  createChatCompletionUsageEnvelope,
  extractGeneratedText,
  extractReasoningTokens,
  isTruncatedResponse,
  readStringField,
  shouldRetryWithStream
} from './aiResponse';

// 本次会话内已确认不支持内置思考的接口与模型，避免每次生成都重新探测
const thinkingUnsupportedKeys = new Set<string>();

export interface AiMessageResult {
  text: string;
  thinking?: string;
  reasoningTokens?: number;
  usageData?: ApiResponse;
  truncated?: boolean;
}

async function requestJsonApiData(
  apiTarget: ResolvedApiTarget,
  apiKey: string,
  model: string,
  payload: Record<string, unknown>,
  options: RequestWithRetryOptions
): Promise<ApiResponse> {
  return requestWithRetry(apiTarget.endpoint, {
    method: 'POST',
    headers: buildRequestHeaders(apiTarget.mode, apiKey),
    body: JSON.stringify(payload)
  }, options, async (response) => {
    if (!response.ok) {
      await throwApiResponseError('API 请求失败', response, apiTarget, model);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      const bodyPreview = await response.text();
      const preview = bodyPreview.substring(0, 200);
      logger.errorBlock('API 响应格式异常', [
        { label: '响应类型', value: contentType || '未知' },
        { label: '接口地址', value: apiTarget.endpoint },
        {
          label: '响应预览',
          value: compactText(sanitizeThinkingResponseText(preview), 200) || '响应体为空'
        }
      ]);

      if (bodyPreview.trimStart().startsWith('<') || contentType.includes('text/html')) {
        throw new Error(
          'API 端点返回了 HTML 页面而非 JSON 数据，请检查 API 地址是否正确。当前端点: ' + apiTarget.endpoint
        );
      }

      throw new Error(
        `API 端点返回了非 JSON 格式的数据 (Content-Type: ${contentType})，请检查 API 配置`
      );
    }

    return await response.json() as ApiResponse;
  });
}

/**
 * 按配置的正文获取策略请求消息：优先流式时失败回退非流式，优先非流式时缺少正文回退流式
 */
async function requestAiMessageWithPayload(
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  model: string,
  requestPayload: Record<string, unknown>,
  requestOptions: RequestWithRetryOptions
): Promise<AiMessageResult> {
  if (config.chatCompletionsDelivery === 'stream-first') {
    try {
      return await requestMessageFromStream(apiTarget, config.apiKey, model, requestPayload, requestOptions);
    } catch (error) {
      if (requestOptions.signal?.aborted) {
        throw createAbortError();
      }
      if (isThinkingParameterUnsupportedError(error, apiTarget.mode) || isSameFailureWithoutStream(error, requestOptions)) {
        throw error;
      }
      logger.warnBlock('优先流式解析失败，准备回退到非流式请求', [
        { label: '接口地址', value: apiTarget.endpoint },
        { label: '模型', value: model },
        { label: '错误信息', value: getErrorMessage(error) }
      ]);
    }
  }

  const data = await requestJsonApiData(apiTarget, config.apiKey, model, requestPayload, requestOptions);
  const truncated = isTruncatedResponse(apiTarget.mode, data);
  if (
    config.chatCompletionsDelivery === 'non-stream-first'
    && !truncated
    && shouldRetryWithStream(apiTarget.mode, data)
  ) {
    logger.warnBlock('检测到非流式响应缺少正文，准备回退到流式解析', [
      { label: '接口地址', value: apiTarget.endpoint },
      { label: '模型', value: model },
      { label: '对象类型', value: readStringField(data, 'object') || readStringField(data, 'type') || '未知' }
    ]);
    const result = await requestMessageFromStream(apiTarget, config.apiKey, model, requestPayload, requestOptions);
    return { ...result, usageData: result.usageData || data };
  }

  return {
    text: extractGeneratedText(apiTarget.mode, data),
    thinking: extractResponseThinking(apiTarget.mode, data),
    reasoningTokens: extractReasoningTokens(data),
    usageData: data,
    truncated
  };
}

/**
 * 鉴权、地址错误和输出截断与是否流式无关；400 可能是上游不支持流式参数，仍允许回退
 */
function isSameFailureWithoutStream(error: unknown, options: RequestWithRetryOptions): boolean {
  return isPermanentError(error, options.retryStatusCodes)
    && !(isApiRequestError(error) && ![401, 402, 403, 404].includes(error.status));
}

async function requestMessageFromStream(
  apiTarget: ResolvedApiTarget,
  apiKey: string,
  model: string,
  payload: Record<string, unknown>,
  options: RequestWithRetryOptions
): Promise<AiMessageResult> {
  const streamPayload = apiTarget.mode === 'openai-chat'
    ? buildChatCompletionStreamPayload(payload, apiTarget.isOfficialOpenAiHost)
    : { ...payload, stream: true };

  return requestWithRetry(apiTarget.endpoint, {
    method: 'POST',
    headers: buildRequestHeaders(apiTarget.mode, apiKey, true),
    body: JSON.stringify(streamPayload)
  }, options, async (response, keepAlive) => {
    if (!response.ok) {
      await throwApiResponseError('流式请求失败', response, apiTarget, model);
    }

    const rawStream = await readStreamBody(response, options, keepAlive);
    const result = parseStreamMessage(apiTarget.mode, model, rawStream);
    if (result.text) {
      return result;
    }
    if (result.truncated) {
      throw createTruncatedError();
    }

    logger.errorBlock('流式响应未提取到正文', [
      { label: '接口地址', value: apiTarget.endpoint },
      {
        label: '响应预览',
        value: compactText(sanitizeThinkingResponseText(rawStream), RESPONSE_PREVIEW_MAX_CHARS) || '响应体为空'
      }
    ]);
    throw new Error('API 流式响应中未包含可用文本');
  });
}

function parseStreamMessage(mode: ResolvedApiMode, model: string, rawStream: string): AiMessageResult {
  if (mode === 'openai-responses') {
    const result = extractResponsesStreamResult(rawStream);
    const usageData = result.response as unknown as ApiResponse;
    return {
      text: result.text,
      thinking: result.thinking,
      reasoningTokens: extractReasoningTokens(usageData),
      usageData,
      truncated: isTruncatedResponse(mode, usageData)
    };
  }

  if (mode === 'anthropic') {
    const result = extractAnthropicStreamText(rawStream);
    return {
      text: result.text,
      thinking: result.thinking,
      usageData: createAnthropicUsageEnvelope(model, result.usage),
      truncated: result.truncated
    };
  }

  const result = extractChatCompletionStreamText(rawStream);
  return {
    text: result.text,
    thinking: result.thinking,
    reasoningTokens: result.usage?.completion_tokens_details?.reasoning_tokens,
    usageData: createChatCompletionUsageEnvelope(model, result.usage),
    truncated: result.truncated
  };
}

async function throwApiResponseError(
  title: string,
  response: Response,
  apiTarget: ResolvedApiTarget,
  model: string
): Promise<never> {
  const details = await extractResponseErrorDetails(response);
  logger.errorBlock(title, buildResponseLogFields(response, details, [
    { label: '接口地址', value: apiTarget.endpoint },
    { label: '接口模式', value: apiTarget.mode },
    { label: '模型', value: model }
  ]));
  throw createApiRequestError(buildHttpErrorMessage(response, details, apiTarget), response.status, details);
}

/**
 * 读取流式响应体；提供回调时逐块增量解析，实时推送正文与思考内容
 */
async function readStreamBody(
  response: Response,
  options: RequestWithRetryOptions,
  keepAlive: () => void
): Promise<string> {
  const { onTextDelta, onThinkingDelta, onStreamStart } = options;
  if (!response.body) {
    return response.text();
  }

  const isLive = Boolean(onTextDelta || onThinkingDelta);
  const startedAt = Date.now();
  if (isLive) {
    onStreamStart?.();
    logger.info('流式响应已建立，开始接收数据');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parseDelta = createStreamDeltaParser();
  let rawStream = '';
  let text = '';
  let thinkingLength = 0;
  const handleDelta = (chunk: string, isFinal: boolean) => {
    if (!isLive) {
      return;
    }
    const delta = parseDelta(chunk, isFinal);
    if (delta.thinking) {
      if (thinkingLength === 0) {
        logger.info(`开始接收思考内容，耗时 ${Date.now() - startedAt}ms`);
      }
      thinkingLength += delta.thinking.length;
      onThinkingDelta?.(delta.thinking);
    }
    if (delta.text) {
      if (!text) {
        logger.info(`开始接收正文，耗时 ${Date.now() - startedAt}ms`);
      }
      text += delta.text;
      onTextDelta?.(text);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    keepAlive();
    if (done) {
      break;
    }
    const chunk = decoder.decode(value, { stream: true });
    rawStream += chunk;
    handleDelta(chunk, false);
  }
  const tail = decoder.decode();
  rawStream += tail;
  handleDelta(tail, true);
  if (isLive) {
    logger.info(
      `流式响应接收完成，耗时 ${Date.now() - startedAt}ms，正文 ${text.length} 字符，思考 ${thinkingLength} 字符`
    );
  }
  return rawStream;
}

function isThinkingParameterUnsupportedError(error: unknown, mode: ResolvedApiMode): boolean {
  if (!isApiRequestError(error) || (error.status !== 400 && error.status !== 422)) {
    return false;
  }

  const { summary, code, param } = error.responseDetails;
  return shouldFallbackThinkingRequest(mode, error.status, summary, { code, param });
}

/**
 * 使用指定模型调用现有 API 请求链路
 */
async function requestAiMessage(
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  model: string,
  prompt: string,
  requestOptions: RequestWithRetryOptions
): Promise<AiMessageResult> {
  const fallbackKey = JSON.stringify([
    apiTarget.endpoint,
    apiTarget.mode,
    model,
    config.thinkingEffort,
    config.requestBodyOverrides[apiTarget.mode]
  ]);
  if (!config.thinkingEnabled || thinkingUnsupportedKeys.has(fallbackKey)) {
    const requestPayload = buildConfiguredRequestPayload(apiTarget, config, model, prompt, false);
    return requestAiMessageWithPayload(apiTarget, config, model, requestPayload, requestOptions);
  }

  const payloadBySupport = new Map<boolean, Record<string, unknown>>();
  const getPayload = (thinkingEnabled: boolean): Record<string, unknown> => {
    const cachedPayload = payloadBySupport.get(thinkingEnabled);
    if (cachedPayload) {
      return cachedPayload;
    }
    const payload = buildConfiguredRequestPayload(apiTarget, config, model, prompt, thinkingEnabled);
    payloadBySupport.set(thinkingEnabled, payload);
    return payload;
  };

  return requestWithThinkingFallback(
    config.thinkingSupport,
    fallbackKey,
    (thinkingEnabled) => requestAiMessageWithPayload(
      apiTarget,
      config,
      model,
      getPayload(thinkingEnabled),
      requestOptions
    ),
    (error) => isThinkingParameterUnsupportedError(error, apiTarget.mode)
      && JSON.stringify(getPayload(true)) !== JSON.stringify(getPayload(false)),
    (error) => {
      thinkingUnsupportedKeys.add(fallbackKey);
      logger.warnBlock('思考参数不受支持，已关闭内置思考并重试', [
        { label: '接口模式', value: apiTarget.mode },
        { label: '模型', value: model },
        { label: '错误信息', value: getErrorMessage(error) }
      ]);
    }
  );
}

function buildConfiguredRequestPayload(
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  model: string,
  prompt: string,
  thinkingEnabled: boolean
): Record<string, unknown> {
  const built = buildRequestPayload(apiTarget, model, prompt, config.maxOutputTokens, {
    enabled: thinkingEnabled,
    effort: config.thinkingEffort,
    overrides: config.requestBodyOverrides
  });
  built.ignoredOverrideFields.forEach((field) => {
    const warningKey = `${apiTarget.mode}.${field}`;
    if (config.loggedIgnoredOverrideFields.has(warningKey)) {
      return;
    }
    config.loggedIgnoredOverrideFields.add(warningKey);
    logger.warn(`requestBodyOverrides.${warningKey} 为受保护字段，已忽略`);
  });
  return built.payload;
}

/**
 * 发起请求并输出思考内容：liveThinking 为 true 且走流式时边接收边输出，否则在请求结束后整体输出
 */
export async function requestAiMessageWithThinkingOutput(
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  model: string,
  prompt: string,
  requestOptions: RequestWithRetryOptions,
  contextLabel: string,
  liveThinking: boolean
): Promise<AiMessageResult> {
  const thinkingWriter = logger.createLiveThinkingWriter(contextLabel, apiTarget.mode, model);
  const options: RequestWithRetryOptions = liveThinking
    ? {
      ...requestOptions,
      onThinkingDelta: (delta) => thinkingWriter.append(delta),
      onStreamStart: () => thinkingWriter.restart()
    }
    : requestOptions;
  try {
    const result = await requestAiMessage(apiTarget, config, model, prompt, options);
    thinkingWriter.finish(result.thinking, result.reasoningTokens, config.thinkingEnabled);
    return result;
  } catch (error) {
    thinkingWriter.interrupt(requestOptions.signal?.aborted ? '已取消' : '请求失败');
    throw error;
  }
}

/**
 * 对单个 Diff 分段或归并批次执行完整请求重试
 */
export async function requestValidatedAiMessage(
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  model: string,
  prompt: string,
  files: string[],
  requestOptions: RequestWithRetryOptions,
  contextLabel: string,
  liveThinking = false
): Promise<AiMessageResult> {
  let incompleteCount = 0;
  try {
    return await retryAsyncTask(async (attempt) => {
      const result = await requestAiMessageWithThinkingOutput(
        apiTarget,
        config,
        model,
        prompt,
        requestOptions,
        contextLabel,
        liveThinking
      );
      const cleanedText = cleanMarkdownCodeBlock(result.text);
      const validation = validateCommitMessage(cleanedText, files);
      if (!validation.valid) {
        if (result.truncated) {
          throw createTruncatedError();
        }
        incompleteCount += 1;
        const missingFields = [
          validation.missingTitle ? '标题' : undefined,
          validation.missingFiles.length > 0
            ? `文件描述（${validation.missingFiles.join(', ')}）`
            : undefined
        ].filter((value): value is string => Boolean(value));
        const canUseFallback = !validation.missingTitle
          && Boolean(parseCommitTitle(extractCommitTitle(cleanedText) || ''))
          && (incompleteCount > 1 || attempt > requestOptions.retryCount);
        if (!canUseFallback) {
          throw new Error(`API 返回结果缺少${missingFields.join('、')}`);
        }
        logger.warn(`${contextLabel} 仍缺少${missingFields.join('、')}，将使用兜底描述`);
      }

      return {
        ...result,
        text: cleanedText
      };
    }, {
      retryCount: requestOptions.retryCount,
      signal: requestOptions.signal,
      getDelayMs: getRetryDelayMs,
      shouldRetry: (error) => !isPermanentError(error, requestOptions.retryStatusCodes),
      onRetry: (error, attempt, maxAttempts, delayMs) => {
        logger.warnBlock(`${contextLabel} 完整请求失败，准备重试`, [
          { label: '等待重试', value: `${delayMs}ms` },
          { label: '完整重试进度', value: `${attempt}/${maxAttempts - 1}` },
          { label: '错误信息', value: getErrorMessage(error) }
        ]);
      }
    });
  } catch (error) {
    if (requestOptions.signal?.aborted) {
      throw createAbortError();
    }
    const wrappedError = new Error(
      isPermanentError(error, requestOptions.retryStatusCodes)
        ? getErrorMessage(error)
        : `${contextLabel} 完整请求重试耗尽：${getErrorMessage(error)}`,
      error instanceof Error ? { cause: error } : undefined
    );
    if (error instanceof Error) {
      wrappedError.name = error.name;
    }
    throw wrappedError;
  }
}

/**
 * 清理 markdown 代码块包裹
 */
export function cleanMarkdownCodeBlock(text: string): string {
  // 移除开头的 ```xxx 和结尾的 ```
  let cleaned = text;

  // 处理 ```commit 或 ``` 开头的情况
  const codeBlockMatch = cleaned.match(/^```[\w]*\n?([\s\S]*?)\n?```$/);
  if (codeBlockMatch) {
    cleaned = codeBlockMatch[1];
  }

  return cleaned.trim();
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : `${error}`;
}
