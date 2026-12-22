/**
 * @name: 超长 Diff 处理工具
 * @Descripttion: 提供 Diff 无损分段、受限并发和本地提交信息归并能力
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-07-29 14:32:36
 * @LastEditTime: 2026-07-29 14:32:36
 * @FilePath: src/utils/largeDiff.ts
 */

import { COMMIT_TYPES, CommitLanguage, CommitType } from './prompt';

const DIFF_HEADER = 'diff --git ';
const COMMIT_TITLE_PATTERN = /^(?:(\S+)\s+)?([a-z]+)(\([^)]*\))?(!)?\s*[:：]\s*(.+)$/;
const CHANGE_TYPES = new Set<ChangeType>(['新增', '修改', '删除', '重命名']);

export type ChangeType = '新增' | '修改' | '删除' | '重命名' | '未分类';

export interface FileChange {
  file: string;
  type: ChangeType;
  description: string;
}

export interface LocalCommitMergeResult {
  title: string;
  changes: FileChange[];
}

export interface CommitMessageValidationResult {
  valid: boolean;
  missingTitle: boolean;
  missingFiles: string[];
}

export interface RetryAsyncTaskOptions {
  retryCount: number;
  signal?: AbortSignal;
  getDelayMs?: (attempt: number) => number;
  /** 返回 false 时不再重试，直接抛出当前错误 */
  shouldRetry?: (error: unknown) => boolean;
  onRetry?: (error: unknown, attempt: number, maxAttempts: number, delayMs: number) => void;
}

/**
 * 按文件边界优先拆分 Diff，确保每段不超过指定字符数
 */
export function splitDiffIntoChunks(diff: string, maxLength: number): string[] {
  if (!diff || diff.length <= maxLength) {
    return diff ? [diff] : [];
  }

  const blocks = splitDiffFileBlocks(diff);
  const chunks: string[] = [];
  let current = '';

  for (const block of blocks) {
    if (block.length > maxLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitOversizedBlock(block, maxLength));
      continue;
    }

    if (current && current.length + block.length > maxLength) {
      chunks.push(current);
      current = block;
      continue;
    }

    current += block;
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * 将文本集合按长度组成批次，单条超限时继续按完整行拆分
 */
export function createLengthLimitedBatches(texts: string[], maxLength: number): string[][] {
  const separatorLength = 2;
  const pieces = texts.flatMap((text) => splitTextByLength(text, maxLength));
  const batches: string[][] = [];
  let current: string[] = [];
  let currentLength = 0;

  for (const piece of pieces) {
    const nextLength = currentLength + (current.length > 0 ? separatorLength : 0) + piece.length;
    if (current.length > 0 && nextLength > maxLength) {
      batches.push(current);
      current = [piece];
      currentLength = piece.length;
      continue;
    }

    current.push(piece);
    currentLength = nextLength;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

/**
 * 按并发上限执行任务，并保持返回结果与输入顺序一致
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let stopped = false;
  let hasError = false;
  let firstError: unknown;

  async function runWorker(): Promise<void> {
    while (!stopped && !signal?.aborted && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        stopped = true;
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
      }
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) {
    throw firstError;
  }
  if (signal?.aborted) {
    throw createAbortError();
  }
  return results;
}

/**
 * 独立重试单个异步任务，重试计数不会与其他任务共享
 */
export async function retryAsyncTask<T>(
  task: (attempt: number) => Promise<T>,
  options: RetryAsyncTaskOptions
): Promise<T> {
  const normalizedRetryCount = Number.isFinite(options.retryCount)
    ? Math.max(0, Math.floor(options.retryCount))
    : 0;
  const maxAttempts = normalizedRetryCount + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(options.signal);
    try {
      return await task(attempt);
    } catch (error) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (attempt >= maxAttempts || options.shouldRetry?.(error) === false) {
        throw error;
      }

      const configuredDelayMs = options.getDelayMs?.(attempt) ?? 0;
      const delayMs = Number.isFinite(configuredDelayMs)
        ? Math.max(0, Math.floor(configuredDelayMs))
        : 0;
      options.onRetry?.(error, attempt, maxAttempts, delayMs);
      await waitForDelay(delayMs, options.signal);
    }
  }

  throw new Error('异步任务重试失败');
}

/**
 * 校验模型输出是否包含标题和每个文件的变更描述
 */
export function validateCommitMessage(message: string, files: string[]): CommitMessageValidationResult {
  const missingTitle = !extractCommitTitle(message);
  const describedFiles = new Set(parseFileChanges(message, files).map((change) => change.file));
  const missingFiles = files.filter((file) => !describedFiles.has(file));

  return {
    valid: !missingTitle && missingFiles.length === 0,
    missingTitle,
    missingFiles
  };
}

/**
 * 本地拼接分段提交信息
 */
export function mergeCommitMessagesLocally(messages: string[], files: string[]): LocalCommitMergeResult {
  const changes: FileChange[] = [];
  const seen = new Set<string>();

  for (const message of messages) {
    for (const change of parseFileChanges(message, files)) {
      const key = `${change.file}\0${change.type}\0${change.description}`;
      if (!seen.has(key)) {
        seen.add(key);
        changes.push(change);
      }
    }
  }

  return {
    title: selectPrimaryTitle(messages, files),
    changes
  };
}

/**
 * 按 type 汇总各分段的变更行数，选出主导 type 下权重最高的标题，避免多段标题直接拼接
 */
function selectPrimaryTitle(messages: string[], files: string[]): string {
  const candidates: { title: string; type: string; weight: number }[] = [];
  const typeWeights = new Map<string, number>();

  for (const message of messages) {
    const title = extractCommitTitle(message);
    if (!title) {
      continue;
    }
    const type = title.match(COMMIT_TITLE_PATTERN)?.[2] || '';
    const weight = Math.max(1, parseFileChanges(message, files).length);
    typeWeights.set(type, (typeWeights.get(type) || 0) + weight);
    candidates.push({ title, type, weight });
  }

  let selected = candidates[0];
  for (const candidate of candidates.slice(1)) {
    const candidateTypeWeight = typeWeights.get(candidate.type) || 0;
    const selectedTypeWeight = typeWeights.get(selected.type) || 0;
    if (
      candidateTypeWeight > selectedTypeWeight
      || (candidate.type === selected.type && candidate.weight > selected.weight)
    ) {
      selected = candidate;
    }
  }
  return selected?.title || '';
}

export interface ParsedCommitTitle {
  type: CommitType;
  scope: string;
  breaking: boolean;
  subject: string;
}

/**
 * 解析 `<emoji> <type>(<scope>): <主题>` 格式的标题；type 不在对照表内时返回 undefined
 */
export function parseCommitTitle(title: string): ParsedCommitTitle | undefined {
  const match = title.match(COMMIT_TITLE_PATTERN);
  if (!match || !Object.prototype.hasOwnProperty.call(COMMIT_TYPES, match[2])) {
    return undefined;
  }
  return {
    type: match[2] as CommitType,
    scope: match[3] ? match[3].slice(1, -1) : '',
    breaking: Boolean(match[4]),
    subject: match[5].trim()
  };
}

/**
 * 按对照表校正标题中的 emoji 并统一冒号格式；传入 forcedType 时强制改写 type
 */
export function normalizeCommitTitle(title: string, forcedType?: CommitType): string {
  const parsed = parseCommitTitle(title);
  if (!parsed) {
    return forcedType ? `${COMMIT_TYPES[forcedType].emoji} ${forcedType}: ${title.trim()}` : title;
  }
  const type = forcedType || parsed.type;
  const scope = parsed.scope ? `(${parsed.scope})` : '';
  return `${COMMIT_TYPES[type].emoji} ${type}${scope}${parsed.breaking ? '!' : ''}: ${parsed.subject}`;
}

export function parseFileChanges(message: string, files: string[]): FileChange[] {
  const fileSet = new Set(files);
  const changes: FileChange[] = [];
  const seen = new Set<string>();

  for (const line of message.split(/\r?\n/)) {
    const match = line.trim().match(/^(?:-+|\*(?!\*))\s*(?:\*{0,2}\[([^\]]+)\]\*{0,2}\s*)?(.+)$/);
    const parsed = match && parsePathAndDescription(match[2], fileSet);
    if (!match || !parsed) {
      continue;
    }

    const { file, description } = parsed;

    const type = normalizeChangeType(match[1]);
    const key = `${file}\0${type}\0${description}`;
    if (!seen.has(key)) {
      seen.add(key);
      changes.push({ file, type, description });
    }
  }

  return changes;
}

/**
 * 拆分“路径：描述”；逐个冒号尝试，兼容文件名自身包含冒号的情况
 */
function parsePathAndDescription(
  text: string,
  fileSet: Set<string>
): { file: string; description: string } | undefined {
  for (const separator of text.matchAll(/[:：]/g)) {
    const file = resolvePathToken(text.slice(0, separator.index), fileSet);
    const description = text.slice(separator.index + 1).replace(/^\s*\*\*(?=\s)/, '').trim();
    if (file && description) {
      return { file, description };
    }
  }
  return undefined;
}

export function buildChangeLines(
  files: string[],
  changes: FileChange[],
  language: CommitLanguage = 'zh-CN'
): string[] {
  const changesByFile = new Map<string, FileChange[]>();
  for (const change of changes) {
    const values = changesByFile.get(change.file) || [];
    values.push(change);
    changesByFile.set(change.file, values);
  }

  return files.flatMap((file) => {
    const values = changesByFile.get(file);
    if (!values || values.length === 0) {
      return [`- [未分类] ${file}：${buildFallbackDescription(file, language)}`];
    }
    return values.map((change) => `- [${change.type}] ${file}：${change.description}`);
  });
}

function splitDiffFileBlocks(diff: string): string[] {
  const headerIndexes: number[] = [];
  const pattern = /^diff --git /gm;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(diff)) !== null) {
    headerIndexes.push(match.index);
  }

  if (headerIndexes.length === 0) {
    return [diff];
  }

  const blocks: string[] = [];
  for (let index = 0; index < headerIndexes.length; index += 1) {
    const start = index === 0 ? 0 : headerIndexes[index];
    const end = headerIndexes[index + 1] ?? diff.length;
    blocks.push(diff.slice(start, end));
  }
  return blocks;
}

function splitOversizedBlock(block: string, maxLength: number): string[] {
  const firstLineEnd = block.indexOf('\n');
  const header = block.startsWith(DIFF_HEADER) && firstLineEnd >= 0
    ? block.slice(0, firstLineEnd + 1)
    : '';
  const chunks: string[] = [];
  let offset = 0;

  while (offset < block.length) {
    const prefix = offset > 0 && header.length < maxLength ? header : '';
    const contentLimit = maxLength - prefix.length;
    const end = findLineBoundary(block, offset, contentLimit);
    chunks.push(prefix + block.slice(offset, end));
    offset = end;
  }

  return chunks;
}

function splitTextByLength(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const pieces: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const end = findLineBoundary(text, offset, maxLength);
    pieces.push(text.slice(offset, end));
    offset = end;
  }
  return pieces;
}

function findLineBoundary(text: string, offset: number, length: number): number {
  const hardEnd = Math.min(offset + length, text.length);
  if (hardEnd === text.length) {
    return hardEnd;
  }

  const lineEnd = text.lastIndexOf('\n', hardEnd - 1);
  return lineEnd >= offset ? lineEnd + 1 : hardEnd;
}

export function extractCommitTitle(message: string): string | undefined {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'));
  // 优先选取符合规范的标题行，跳过模型附带的开场白或模板中的固定文字
  const conventional = lines.find((line) => !/^[-*]/.test(line) && parseCommitTitle(line));
  if (conventional) {
    return conventional;
  }
  if (lines.length === 0) {
    return undefined;
  }

  const candidate = lines[0];
  if (
    candidate.startsWith('-')
    || candidate === '修改内容：'
    || candidate === '变更内容：'
    || candidate === '涉及组件：'
  ) {
    return undefined;
  }
  return candidate;
}

function normalizeChangeType(value: string | undefined): ChangeType {
  const normalized = value?.trim() as ChangeType | undefined;
  return normalized && CHANGE_TYPES.has(normalized) ? normalized : '未分类';
}

/**
 * 将模型输出的路径对应到文件清单，兼容反引号、加粗、引号包裹以及 ./、a/、b/ 前缀
 */
function resolvePathToken(value: string, fileSet: Set<string>): string | undefined {
  const trimmed = value.trim();
  const unwrapped = trimmed.replace(/^[`*"']+|[`*"']+$/g, '').trim();
  const withoutDot = unwrapped.replace(/^\.\//, '');
  return [trimmed, unwrapped, withoutDot, withoutDot.replace(/^[ab]\//, '')]
    .find((candidate) => fileSet.has(candidate));
}

function buildFallbackDescription(file: string, language: CommitLanguage): string {
  const name = file.split('/').pop() || file;
  if (language === 'en') {
    return `Update ${name}`;
  }
  if (name.endsWith('.vue')) {
    return `调整 ${name.replace('.vue', '')} 组件逻辑`;
  }
  if (name.endsWith('.ts')) {
    return `优化 ${name.replace('.ts', '')} 相关实现`;
  }
  if (name.endsWith('.js')) {
    return `更新 ${name.replace('.js', '')} 相关逻辑`;
  }

  return `更新 ${name} 相关逻辑`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function createAbortError(): Error {
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  return error;
}

export function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener('abort', handleAbort);
      resolve();
    }, ms);
    const handleAbort = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', handleAbort);
      reject(createAbortError());
    };

    if (signal?.aborted) {
      handleAbort();
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });
  });
}
