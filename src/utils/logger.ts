/**
 * 日志工具
 * @author sm
 */

import * as vscode from 'vscode';

type LogLevel = 'info' | 'warn' | 'error';

export interface LogField {
  label: string;
  value: string | number | boolean | undefined | null;
}

let outputChannel: vscode.LogOutputChannel | undefined;
let thinkingOutputChannel: vscode.OutputChannel | undefined;
let disposed = false;

/**
 * 允许扩展重新激活后恢复日志输出
 */
export function initialize(): void {
  disposed = false;
}

/**
 * 获取输出通道
 */
function getChannel(): vscode.LogOutputChannel | undefined {
  if (disposed) {
    return undefined;
  }
  if (!outputChannel) {
    outputChannel = vscode.window.createOutputChannel('AI Git Commit', { log: true });
  }
  return outputChannel;
}

function getThinkingChannel(): vscode.OutputChannel | undefined {
  if (disposed) {
    return undefined;
  }
  if (!thinkingOutputChannel) {
    thinkingOutputChannel = vscode.window.createOutputChannel('AI Git Commit 思考');
  }
  return thinkingOutputChannel;
}

/**
 * 记录信息日志
 */
export function info(message: string): void {
  write('info', message);
}

/**
 * 记录警告日志
 */
export function warn(message: string): void {
  write('warn', message);
}

/**
 * 记录错误日志
 */
export function error(message: string, err?: Error): void {
  write('error', message);
  if (err) {
    write('error', `  Stack: ${err.stack || err.message}`);
  }
}

/**
 * 记录块状信息日志
 */
export function infoBlock(title: string, fields: Array<LogField | undefined> = []): void {
  write('info', formatBlock('ℹ', title, fields));
}

/**
 * 记录块状警告日志
 */
export function warnBlock(title: string, fields: Array<LogField | undefined> = []): void {
  write('warn', formatBlock('⚠', title, fields));
}

/**
 * 记录块状错误日志
 */
export function errorBlock(title: string, fields: Array<LogField | undefined> = [], err?: Error): void {
  write('error', formatBlock('✖', title, fields));
  if (err) {
    write('error', `  Stack: ${err.stack || err.message}`);
  }
}

/**
 * 显示输出通道
 */
export function show(): void {
  getChannel()?.show();
}

export function clearThinkingOutput(): void {
  thinkingOutputChannel?.clear();
}

export function printThinkingOutput(
  context: string,
  mode: string,
  model: string,
  content?: string,
  reasoningTokens?: number
): void {
  const channel = getThinkingChannel();
  if (!channel) {
    return;
  }

  channel.appendLine(`[${context}] ${mode} / ${model}`);
  if (content?.trim()) {
    channel.appendLine(content.trim());
  } else {
    channel.appendLine('未返回思考内容');
  }
  if (typeof reasoningTokens === 'number') {
    channel.appendLine(`思考 Token: ${reasoningTokens}`);
  }
  channel.appendLine('');
}

export interface LiveThinkingWriter {
  /** 新的一次流式读取开始，已输出过内容时加分隔提示 */
  restart(): void;
  /** 追加思考增量 */
  append(delta: string): void;
  /** 本次请求结束；最终思考与实时输出不一致时补打完整内容 */
  finish(finalThinking?: string, reasoningTokens?: number, printWhenEmpty?: boolean): void;
  /** 请求失败或取消时收尾，避免下一段输出接在半行后面 */
  interrupt(reason: string): void;
}

/**
 * 创建思考内容实时输出器，流式响应时边接收边写入「AI Git Commit 思考」通道
 */
export function createLiveThinkingWriter(context: string, mode: string, model: string): LiveThinkingWriter {
  let started = false;
  let streamed = '';

  const reset = () => {
    started = false;
    streamed = '';
  };

  return {
    restart() {
      if (started && streamed) {
        getThinkingChannel()?.appendLine('\n[重新请求，以下为新的思考内容]');
      }
      streamed = '';
    },
    append(delta) {
      const channel = getThinkingChannel();
      if (!channel || !delta) {
        return;
      }
      if (!started) {
        channel.appendLine(`[${context}] ${mode} / ${model}`);
        started = true;
      }
      channel.append(delta);
      streamed += delta;
    },
    finish(finalThinking, reasoningTokens, printWhenEmpty = false) {
      if (!started) {
        reset();
        if (printWhenEmpty || finalThinking?.trim() || (typeof reasoningTokens === 'number' && reasoningTokens > 0)) {
          printThinkingOutput(context, mode, model, finalThinking, reasoningTokens);
        }
        return;
      }
      const channel = getThinkingChannel();
      if (channel) {
        channel.appendLine('');
        const finalText = finalThinking?.trim();
        if (finalText && finalText !== streamed.trim()) {
          channel.appendLine('[完整思考内容]');
          channel.appendLine(finalText);
        }
        if (typeof reasoningTokens === 'number') {
          channel.appendLine(`思考 Token: ${reasoningTokens}`);
        }
        channel.appendLine('');
      }
      reset();
    },
    interrupt(reason) {
      if (started) {
        getThinkingChannel()?.appendLine(`\n[${reason}]\n`);
      }
      reset();
    }
  };
}

/**
 * 销毁输出通道
 */
export function dispose(): void {
  disposed = true;
  if (outputChannel) {
    outputChannel.dispose();
    outputChannel = undefined;
  }
  if (thinkingOutputChannel) {
    thinkingOutputChannel.dispose();
    thinkingOutputChannel = undefined;
  }
}

function write(level: LogLevel, message: string): void {
  const channel = getChannel();
  if (!channel) {
    return;
  }
  const normalized = normalizeMessage(message);

  if (level === 'info') {
    channel.info(normalized);
    return;
  }

  if (level === 'warn') {
    channel.warn(normalized);
    return;
  }

  channel.error(normalized);
}

function formatBlock(icon: string, title: string, fields: Array<LogField | undefined>): string {
  const normalizedFields = fields
    .filter((field): field is LogField => Boolean(field))
    .filter((field) => field.value !== undefined && field.value !== null && `${field.value}`.trim() !== '')
    .map((field) => ({
      label: field.label,
      value: normalizeFieldValue(field.value)
    }));

  if (normalizedFields.length === 0) {
    return `${icon} ${title}`;
  }

  const lines = [`${icon} ${title}`];

  normalizedFields.forEach((field, index) => {
    const prefix = index === normalizedFields.length - 1 ? '└' : '├';
    lines.push(`  ${prefix} ${field.label}: ${field.value}`);
  });

  return lines.join('\n');
}

function normalizeFieldValue(value: LogField['value']): string {
  return `${value}`.replace(/\r?\n+/g, ' ↩ ');
}

function normalizeMessage(message: string): string {
  return message.replace(/\r\n/g, '\n').trimEnd();
}
