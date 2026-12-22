/**
 * @name: API Key 存取服务
 * @Descripttion: 使用系统安全存储保存 API Key，并兼容和迁移用户设置中的明文配置
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/apiKey.ts
 */

import * as vscode from 'vscode';
import * as logger from '../utils/logger';

const SECRET_KEY = 'generateGitCommit.apiKey';
const MIGRATION_DISMISSED_KEY = 'apiKeyMigrationDismissed';
const MIGRATE_ACTION = '迁移';
const DISMISS_ACTION = '不再提示';

let extensionContext: vscode.ExtensionContext | undefined;
let migrationOffered = false;

export function initialize(context: vscode.ExtensionContext): void {
  extensionContext = context;
}

/**
 * 读取 API Key；用户设置中的值优先，保证旧配置和手动修改继续生效
 */
export async function getApiKey(): Promise<string> {
  return getPlainTextApiKey() || (await extensionContext?.secrets.get(SECRET_KEY)) || '';
}

/**
 * 弹出密码框设置 API Key，提交空值表示清除；返回当前值，按 Esc 时返回 undefined
 */
export async function promptApiKey(signal?: AbortSignal): Promise<string | undefined> {
  const tokenSource = new vscode.CancellationTokenSource();
  const handleAbort = () => tokenSource.cancel();
  signal?.addEventListener('abort', handleAbort, { once: true });
  try {
    const input = await vscode.window.showInputBox({
      title: '设置 AI API Key',
      prompt: 'Key 将保存到系统安全存储，不写入 settings.json；留空并回车可清除',
      password: true,
      ignoreFocusOut: true
    }, tokenSource.token);
    if (input === undefined) {
      return undefined;
    }
    const apiKey = input.trim();
    await saveApiKey(apiKey);
    return apiKey;
  } finally {
    signal?.removeEventListener('abort', handleAbort);
    tokenSource.dispose();
  }
}

/**
 * 检测到明文 Key 时提示迁移，每次会话最多提示一次
 */
export async function offerMigration(): Promise<void> {
  const plainTextKey = getPlainTextApiKey();
  if (!extensionContext || !plainTextKey || migrationOffered || extensionContext.globalState.get(MIGRATION_DISMISSED_KEY)) {
    return;
  }
  migrationOffered = true;

  const action = await vscode.window.showInformationMessage(
    'API Key 目前以明文保存在 settings.json，是否迁移到系统安全存储？迁移后不再随设置同步到其他设备。',
    MIGRATE_ACTION,
    DISMISS_ACTION
  );
  if (action === MIGRATE_ACTION) {
    try {
      await saveApiKey(plainTextKey);
      vscode.window.showInformationMessage('API Key 已迁移到系统安全存储');
    } catch (error) {
      logger.error('迁移 API Key 失败', error as Error);
      vscode.window.showErrorMessage('迁移 API Key 失败，原有设置未删除');
    }
  } else if (action === DISMISS_ACTION) {
    await extensionContext.globalState.update(MIGRATION_DISMISSED_KEY, true);
  }
}

function getPlainTextApiKey(): string {
  return vscode.workspace.getConfiguration('generateGitCommit').get<string>('apiKey')?.trim() || '';
}

async function saveApiKey(apiKey: string): Promise<void> {
  if (!extensionContext) {
    throw new Error('扩展尚未初始化');
  }
  // 先写入安全存储，成功后再清理明文，避免中途失败丢失 Key
  if (apiKey) {
    await extensionContext.secrets.store(SECRET_KEY, apiKey);
  } else {
    await extensionContext.secrets.delete(SECRET_KEY);
  }
  const config = vscode.workspace.getConfiguration('generateGitCommit');
  if (config.inspect('apiKey')?.globalValue !== undefined) {
    await config.update('apiKey', undefined, vscode.ConfigurationTarget.Global);
  }
  logger.info(apiKey ? 'API Key 已保存到系统安全存储' : 'API Key 已清除');
}
