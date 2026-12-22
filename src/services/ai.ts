/**
 * 提交消息生成流程
 * @author sm
 */

import * as vscode from 'vscode';
import { detectForcedCommitType } from '../utils/commitContext';
import { extractChangedFilePaths } from '../utils/diff';
import { compactDiff } from '../utils/diffFilter';
import {
  buildChangeLines,
  createAbortError,
  createLengthLimitedBatches,
  extractCommitTitle,
  FileChange,
  mapWithConcurrency,
  mergeCommitMessagesLocally,
  normalizeCommitTitle,
  parseCommitTitle,
  parseFileChanges,
  splitDiffIntoChunks
} from '../utils/largeDiff';
import * as logger from '../utils/logger';
import { DEFAULT_OUTPUT_TEMPLATE, renderOutputTemplate, resolveOutputTemplate } from '../utils/outputTemplate';
import {
  buildMergePrompt,
  buildPrompt,
  buildTitleCandidatesPrompt,
  CommitLanguage,
  CommitType,
  PromptContext
} from '../utils/prompt';
import { DEFAULT_REDACT_PATTERNS, redactSensitiveText } from '../utils/redact';
import { ResolvedApiTarget, resolveApiTarget } from '../utils/requestPayload';
import {
  cleanMarkdownCodeBlock,
  getErrorMessage,
  requestAiMessageWithThinkingOutput,
  requestValidatedAiMessage
} from './aiClient';
import { describeChatCompletionsDelivery, GenerateCommitConfig, getConfig } from './aiConfig';
import { RequestWithRetryOptions } from './aiHttp';
import { logUsage } from './aiResponse';

const MAX_MERGE_ROUNDS = 20;

interface RenderOptions {
  template: string;
  forcedType?: CommitType;
  language: CommitLanguage;
}

interface RenderedMessage {
  title: string;
  message: string;
}

export interface GenerateCommitOptions {
  apiKey: string;
  signal?: AbortSignal;
  context?: Omit<PromptContext, 'forcedType' | 'language'>;
  onProgress?: (text: string) => void;
  onPartialText?: (text: string) => void;
}

export interface GeneratedCommit extends RenderedMessage {
  forcedType?: CommitType;
}

/**
 * 调用 AI API 生成提交消息
 */
export async function generateCommitMessage(
  diff: string,
  options: GenerateCommitOptions
): Promise<GeneratedCommit> {
  const { signal } = options;
  if (signal?.aborted) {
    throw createAbortError();
  }
  const config = getConfig(options.apiKey);
  logger.clearThinkingOutput();
  const apiTarget = resolveApiTarget(config.apiEndpoint, config.apiMode);
  if (apiTarget.endpoint !== config.apiEndpoint) {
    logger.info(`API 端点已规范化: ${config.apiEndpoint} -> ${apiTarget.endpoint}`);
  }

  if (!config.apiKey) {
    throw new Error('未配置 API Key');
  }

  const changedFiles = extractChangedFilePaths(diff);
  const forcedType = detectForcedCommitType(changedFiles);
  const compacted = compactDiff(diff, {
    summaryPatterns: config.summaryOnlyPatterns,
    compactDeletedFiles: config.compactDeletedFiles
  });
  if (compacted.compactedFiles.length > 0) {
    logger.info(`以下文件仅发送摘要：${compacted.compactedFiles.join(', ')}（diff ${diff.length} -> ${compacted.text.length} 字符）`);
  }
  const promptContext: PromptContext = {
    ...redactContext(options.context, config),
    forcedType,
    language: config.language
  };
  const redactionResult = redactSensitiveText(compacted.text, resolveRedactPatterns(config));
  if (redactionResult.invalidPatterns.length > 0) {
    logger.warn(`存在无效的脱敏正则：${redactionResult.invalidPatterns.join(', ')}`);
  }
  const resolvedTemplate = resolveOutputTemplate(config.outputTemplate || undefined);
  if (config.outputTemplate && resolvedTemplate === DEFAULT_OUTPUT_TEMPLATE) {
    logger.warn('outputTemplate 缺少必要占位符，已回退为默认模板');
  }

  // 对超长 diff 进行无损分段
  const diffChunks = splitDiffIntoChunks(redactionResult.text, config.maxDiffLength);
  if (config.confirmChunkThreshold > 0 && diffChunks.length > config.confirmChunkThreshold) {
    const confirmed = await vscode.window.showWarningMessage(
      `本次变更共 ${redactionResult.text.length} 字符，将拆分为 ${diffChunks.length} 段分别请求，是否继续生成？`,
      { modal: true },
      '继续生成'
    );
    if (confirmed !== '继续生成') {
      throw new vscode.CancellationError();
    }
  }
  // 用户显式选择非流式优先时（多为代理不支持流式），不为实时预览强制改走流式
  const canStreamPreview = config.chatCompletionsDelivery === 'stream-first' || !config.chatCompletionsDeliveryExplicit;
  // 单段请求时优先走流式，便于实时输出日志与思考；是否写入输入框由 onPartialText 决定
  const preferStream = diffChunks.length === 1 && config.streamToInputBox && canStreamPreview;

  const retryStatusLabel = config.retryStatusCodes.length > 0
    ? config.retryStatusCodes.join(', ')
    : '无';
  logger.infoBlock('准备调用 AI API', [
    { label: '接口地址', value: apiTarget.endpoint },
    { label: '接口模式', value: apiTarget.mode },
    { label: '模型', value: config.model },
    { label: '输出语言', value: config.language },
    forcedType ? { label: '确定性 type', value: forcedType } : undefined,
    { label: '内置思考', value: config.thinkingEnabled ? '开启' : '关闭' },
    config.thinkingEnabled ? { label: '思考强度', value: config.thinkingEffort } : undefined,
    config.requestBodyOverrides[apiTarget.mode]
      ? { label: '请求字段覆盖', value: apiTarget.mode }
      : undefined,
    config.customPrompt
      ? { label: 'Prompt 规则', value: '自定义 Prompt 优先' }
      : { label: '标题/描述长度', value: `${config.titleLengthRange} / ${config.descriptionLengthRange}` },
    { label: '最大输出 Token', value: config.maxOutputTokens },
    { label: 'Diff 分段', value: `${diffChunks.length} 段` },
    { label: '归并方式', value: config.diffMergeMode === 'remote' ? '远程' : '本地' },
    { label: '并发数', value: config.diffConcurrency },
    config.diffMergeMode === 'remote' && diffChunks.length > 1
      ? { label: '归并模型', value: config.mergeModel || config.model }
      : undefined,
    {
      label: '正文获取策略',
      value: describeChatCompletionsDelivery(preferStream ? 'stream-first' : config.chatCompletionsDelivery)
    },
    { label: '重试次数', value: `${config.retryCount} 次` },
    { label: '超时时间', value: `${config.requestTimeoutMs}ms` },
    { label: '重试状态码', value: retryStatusLabel }
  ]);
  if (apiTarget.isOfficialOpenAiHost && apiTarget.mode !== 'anthropic') {
    logger.info('检测到官方 OpenAI 端点，请求将附带 store=false 以避免默认保存 diff 内容');
  }

  try {
    const requestOptions: RequestWithRetryOptions = {
      retryCount: config.retryCount,
      timeoutMs: config.requestTimeoutMs,
      retryStatusCodes: new Set(config.retryStatusCodes),
      signal,
      onTextDelta: preferStream ? options.onPartialText : undefined
    };
    // 实时输出依赖流式响应，失败会自动回退非流式
    const chunkConfig: GenerateCommitConfig = preferStream
      ? { ...config, chatCompletionsDelivery: 'stream-first' }
      : config;
    let completedChunks = 0;
    options.onProgress?.(diffChunks.length > 1 ? `分析 0/${diffChunks.length}` : '分析中');
    const finalOptions: RenderOptions = { template: resolvedTemplate, forcedType, language: config.language };
    // 分段中间结果固定使用默认模板，自定义模板只在最终渲染时应用一次
    const partialOptions: RenderOptions = { ...finalOptions, template: DEFAULT_OUTPUT_TEMPLATE };
    const partialResults = await mapWithConcurrency(
      diffChunks,
      config.diffConcurrency,
      async (chunk, index) => {
        const chunkFiles = extractChangedFilePaths(chunk);
        // 构建 Prompt
        const prompt = buildPrompt(chunk, {
          customPrompt: config.customPrompt || undefined,
          fileList: chunkFiles,
          outputTemplate: resolvedTemplate,
          titleLengthRange: config.titleLengthRange,
          descriptionLengthRange: config.descriptionLengthRange,
          context: promptContext
        });
        logger.info(
          `正在分析 Diff 分段 ${index + 1}/${diffChunks.length}，Diff：${chunk.length} 字符，Prompt：${prompt.length} 字符`
        );
        const contextLabel = `Diff 分段 ${index + 1}/${diffChunks.length}`;
        const result = await requestValidatedAiMessage(
          apiTarget,
          chunkConfig,
          config.model,
          prompt,
          chunkFiles,
          requestOptions,
          contextLabel,
          // 多段并发时实时追加会互相穿插，只在单段请求时实时输出思考
          diffChunks.length === 1
        );
        if (result.usageData) {
          logUsage(apiTarget.mode, result.usageData);
        }
        completedChunks += 1;
        if (diffChunks.length > 1) {
          options.onProgress?.(`分析 ${completedChunks}/${diffChunks.length}`);
        }
        return normalizeCommitMessage(result.text, chunkFiles, diffChunks.length > 1 ? partialOptions : finalOptions);
      },
      signal
    );
    const partialMessages = partialResults.map((result) => result.message);
    const incompleteChunkIndexes = Array.from(
      { length: diffChunks.length },
      (_, index) => partialMessages[index]?.trim() ? undefined : index + 1
    ).filter((index): index is number => index !== undefined);
    if (partialMessages.length !== diffChunks.length || incompleteChunkIndexes.length > 0) {
      throw new Error(`Diff 分段分析结果不完整：${incompleteChunkIndexes.join(', ') || '分段数量不匹配'}`);
    }
    logger.info(
      partialMessages.length > 1
        ? `Diff 分段分析完成，共 ${partialMessages.length} 段，准备归并`
        : 'Diff 分段分析完成，共 1 段'
    );

    let rendered: RenderedMessage;
    if (partialMessages.length === 1) {
      rendered = partialResults[0];
    } else if (config.diffMergeMode === 'remote') {
      options.onProgress?.('归并中');
      rendered = await mergeCommitMessagesRemotely(
        partialMessages,
        changedFiles,
        finalOptions,
        apiTarget,
        config,
        { userHint: promptContext.userHint, forcedType, language: config.language },
        signal
      );
    } else {
      rendered = renderLocalMergedMessage(partialMessages, changedFiles, finalOptions);
    }

    logger.infoBlock('提交消息生成完成', [
      { label: '涉及文件', value: changedFiles.length },
      { label: 'Diff 分段', value: diffChunks.length },
      { label: '输出模板', value: resolvedTemplate === DEFAULT_OUTPUT_TEMPLATE ? '默认模板' : '自定义模板' }
    ]);

    return { ...rendered, forcedType };
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        throw new Error(`API 请求超时（${config.requestTimeoutMs}ms），请稍后重试或检查网络环境`);
      }
      if (error.name === 'TypeError' && error.message.includes('fetch')) {
        throw new Error('网络请求失败，请检查网络连接和 API 端点配置');
      }
      if (error.name === 'SyntaxError') {
        logger.errorBlock('API 响应 JSON 解析失败', [
          { label: '错误信息', value: error.message },
          { label: '接口地址', value: apiTarget.endpoint }
        ]);
        throw new Error(
          'API 响应内容不是有效的 JSON 格式，可能是 API 代理服务异常。请检查 API 端点地址是否正确: ' + apiTarget.endpoint
        );
      }
      throw error;
    }
    throw new Error('未知错误');
  }
}

function resolveRedactPatterns(config: GenerateCommitConfig): string[] {
  return config.redactPatterns.length > 0 ? config.redactPatterns : DEFAULT_REDACT_PATTERNS;
}

/**
 * 提交意图、分支名和近期提交同样会发送给模型，需与 diff 一致脱敏
 */
function redactContext(
  context: GenerateCommitOptions['context'],
  config: GenerateCommitConfig
): GenerateCommitOptions['context'] {
  const patterns = resolveRedactPatterns(config);
  const redact = (text?: string) => text && redactSensitiveText(text, patterns).text;
  return {
    userHint: redact(context?.userHint),
    branchName: redact(context?.branchName),
    recentTitles: context?.recentTitles?.map((title) => redactSensitiveText(title, patterns).text)
  };
}

/**
 * 按长度分批并递归归并提交信息
 */
async function mergeCommitMessagesRemotely(
  messages: string[],
  files: string[],
  renderOptions: RenderOptions,
  apiTarget: ResolvedApiTarget,
  config: GenerateCommitConfig,
  context: PromptContext,
  signal?: AbortSignal
): Promise<RenderedMessage> {
  const batchOptions: RenderOptions = { ...renderOptions, template: DEFAULT_OUTPUT_TEMPLATE };
  const mergeModel = config.mergeModel || config.model;
  const requestOptions: RequestWithRetryOptions = {
    retryCount: config.mergeRetryCount,
    timeoutMs: config.requestTimeoutMs,
    retryStatusCodes: new Set(config.retryStatusCodes),
    signal
  };
  let current = messages;

  for (let round = 1; round <= MAX_MERGE_ROUNDS && current.length > 1; round += 1) {
    const batches = createLengthLimitedBatches(current, config.maxDiffLength);
    logger.info(`正在执行远程归并第 ${round} 轮，共 ${batches.length} 批`);
    current = await mapWithConcurrency(
      batches,
      config.diffConcurrency,
      async (batch, index) => {
        const batchFiles = findReferencedFiles(batch, files);
        logger.info(`正在归并第 ${round} 轮 ${index + 1}/${batches.length}`);
        const prompt = buildMergePrompt(batch, {
          mergePrompt: config.mergePrompt || undefined,
          fileList: batchFiles,
          outputTemplate: DEFAULT_OUTPUT_TEMPLATE,
          titleLengthRange: config.titleLengthRange,
          descriptionLengthRange: config.descriptionLengthRange,
          context
        });
        logger.info(`远程归并 Prompt 长度：${prompt.length} 字符`);
        const contextLabel = `远程归并第 ${round} 轮 ${index + 1}/${batches.length}`;
        const result = await requestValidatedAiMessage(
          apiTarget,
          config,
          mergeModel,
          prompt,
          batchFiles,
          requestOptions,
          contextLabel
        );
        if (result.usageData) {
          logUsage(apiTarget.mode, result.usageData);
        }
        const knownChanges = batch.flatMap((message) => parseFileChanges(message, batchFiles));
        return normalizeCommitMessage(result.text, batchFiles, batchOptions, knownChanges).message;
      },
      signal
    );
  }

  if (current.length !== 1) {
    throw new Error(`远程归并在 ${MAX_MERGE_ROUNDS} 轮内未能收敛，请增大 maxDiffLength 后重试`);
  }
  return normalizeCommitMessage(current[0], files, renderOptions);
}

/**
 * 从当前归并批次中筛选原始文件清单
 */
function findReferencedFiles(messages: string[], files: string[]): string[] {
  const combined = messages.join('\n');
  return files.filter((file) => combined.includes(file));
}

/**
 * 使用本地归并结果渲染最终输出模板
 */
function renderLocalMergedMessage(messages: string[], files: string[], options: RenderOptions): RenderedMessage {
  const merged = mergeCommitMessagesLocally(messages, files);
  return renderMessage(merged.title, merged.changes, files, options);
}

/**
 * 解析模型输出并按模板重新渲染，文件清单以本地 diff 为准；模型遗漏的文件优先使用 knownChanges 中的描述
 */
function normalizeCommitMessage(
  message: string,
  files: string[],
  options: RenderOptions,
  knownChanges: FileChange[] = []
): RenderedMessage {
  const changes = parseFileChanges(message, files);
  const describedFiles = new Set(changes.map((change) => change.file));
  const restoredChanges = knownChanges.filter((change) => !describedFiles.has(change.file));
  return renderMessage(extractCommitTitle(message), [...changes, ...restoredChanges], files, options);
}

function renderMessage(
  rawTitle: string | undefined,
  changes: FileChange[],
  files: string[],
  { template, forcedType, language }: RenderOptions
): RenderedMessage {
  const fallbackTitle = language === 'en' ? '🐳 chore: update files' : '🐳 chore: 更新提交信息';
  const title = normalizeCommitTitle(rawTitle || fallbackTitle, forcedType).trim();
  if (files.length === 0) {
    return { title, message: title };
  }
  return { title, message: renderOutputTemplate(template, title, buildChangeLines(files, changes, language), files) };
}

/**
 * 基于已生成的提交消息请求多个候选标题；首项始终为原标题，失败时仅返回原标题
 */
export async function generateTitleCandidates(
  generated: GeneratedCommit,
  count: number,
  options: Pick<GenerateCommitOptions, 'apiKey' | 'context' | 'signal'>
): Promise<string[]> {
  const originalTitle = generated.title;
  const config = getConfig(options.apiKey);
  const apiTarget = resolveApiTarget(config.apiEndpoint, config.apiMode);
  const prompt = buildTitleCandidatesPrompt(generated.message, {
    count,
    titleLengthRange: config.titleLengthRange,
    context: { ...redactContext(options.context, config), forcedType: generated.forcedType, language: config.language }
  });

  // 与主消息保持一致：允许时优先流式，便于实时输出思考与进度
  const preferStream = config.streamToInputBox
    && (config.chatCompletionsDelivery === 'stream-first' || !config.chatCompletionsDeliveryExplicit);
  const requestConfig: GenerateCommitConfig = preferStream
    ? { ...config, chatCompletionsDelivery: 'stream-first' }
    : config;
  const startedAt = Date.now();
  logger.info(`开始生成 ${count} 个候选标题，Prompt：${prompt.length} 字符`);

  try {
    const result = await requestAiMessageWithThinkingOutput(apiTarget, requestConfig, config.model, prompt, {
      retryCount: config.retryCount,
      timeoutMs: config.requestTimeoutMs,
      retryStatusCodes: new Set(config.retryStatusCodes),
      signal: options.signal
    }, '候选标题', true);
    if (result.usageData) {
      logUsage(apiTarget.mode, result.usageData);
    }
    const titles = cleanMarkdownCodeBlock(result.text)
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^(?:[-*]|\d+[.、)])\s*/, ''))
      .filter((line) => parseCommitTitle(line))
      .map((line) => normalizeCommitTitle(line, generated.forcedType));
    const candidates = Array.from(new Set([originalTitle, ...titles])).slice(0, count + 1);
    logger.infoBlock('候选标题生成完成', [
      { label: '耗时', value: `${Date.now() - startedAt}ms` },
      { label: '有效候选', value: `${candidates.length - 1} 个` },
      ...candidates.map((title, index) => ({ label: index === 0 ? '原标题' : `候选 ${index}`, value: title }))
    ]);
    return candidates;
  } catch (error) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    logger.warn(`候选标题生成失败，保留原标题：${getErrorMessage(error)}`);
    return [originalTitle];
  }
}
