/**
 * VS Code 扩展入口
 * AI Git Commit Message Generator
 * @author sm
 */

import * as vscode from 'vscode';
import * as gitService from './services/git';
import * as aiService from './services/ai';
import * as apiKeyService from './services/apiKey';
import * as statusBar from './handlers/statusBar';
import { Repository } from './types/git';
import {
  appendIssueFooter,
  extractIssueFromBranch,
  sanitizeRecentTitles,
  sanitizeUserHint
} from './utils/commitContext';
import * as logger from './utils/logger';
import { replaceCommitTitle } from './utils/outputTemplate';

const MAX_USER_HINT_LENGTH = 500;
const MAX_TITLE_CANDIDATES = 5;
const PREVIEW_INTERVAL_MS = 80;
const NOTIFICATION_PREVIEW_INTERVAL_MS = 200;
const MAX_NOTIFICATION_PREVIEW_LENGTH = 60;
const STAGE_ALL_ACTION = '暂存全部并生成';
const WORKING_TREE_ACTION = '分析未暂存改动';

let activeGenerationController: AbortController | undefined;
// 记录各仓库最近一次生成的消息，避免重新生成时把上次结果当作提交意图
const lastGeneratedMessages = new Map<string, string>();

interface WorkflowSettings {
  functionContext: boolean;
  useInputAsHint: boolean;
  recentCommitCount: number;
  appendIssueFooter: boolean;
  titleCandidateCount: number;
  streamToInputBox: boolean;
}

interface InputSnapshot {
  repository: Repository;
  value: string;
  /** 生成前是否已清空输入框 */
  cleared: boolean;
}

function getWorkflowSettings(): WorkflowSettings {
  const config = vscode.workspace.getConfiguration('generateGitCommit');
  const toInteger = (value: number | undefined, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return {
    functionContext: config.get<string>('diffContext') !== 'standard',
    useInputAsHint: config.get<boolean>('useInputAsHint') ?? true,
    recentCommitCount: Math.max(0, toInteger(config.get<number>('recentCommitCount'), 10)),
    appendIssueFooter: config.get<boolean>('appendIssueFooter') ?? true,
    titleCandidateCount: Math.min(
      MAX_TITLE_CANDIDATES,
      Math.max(1, toInteger(config.get<number>('titleCandidateCount'), 1))
    ),
    streamToInputBox: config.get<boolean>('streamToInputBox') ?? false
  };
}

/**
 * 扩展激活时调用
 */
export async function activate(context: vscode.ExtensionContext) {
  logger.initialize();
  logger.info('AI Git Commit Message Generator 扩展正在激活...');

  apiKeyService.initialize(context);

  // 创建状态栏项
  const statusBarItem = statusBar.createStatusBarItem();
  context.subscriptions.push(statusBarItem);

  // 注册生成提交消息的命令
  const generateCommand = vscode.commands.registerCommand(
    'generate-git-commit.generate',
    (...args: unknown[]) => generateCommitMessageCommand(args.length <= 1 ? args[0] : args)
  );
  const cancelCommand = vscode.commands.registerCommand(
    statusBar.CANCEL_GENERATION_COMMAND,
    cancelCommitMessageGeneration
  );
  const setApiKeyCommand = vscode.commands.registerCommand('generate-git-commit.setApiKey', setApiKeyHandler);
  context.subscriptions.push(generateCommand, cancelCommand, setApiKeyCommand);

  // 命令注册后再初始化 Git API；失败时会在生成前重新尝试
  if (!await gitService.initGitAPI()) {
    logger.warn('Git API 初始化失败，将在生成时重试');
  }

  logger.info('AI Git Commit Message Generator 扩展已激活');
}

async function setApiKeyHandler(): Promise<void> {
  try {
    const apiKey = await apiKeyService.promptApiKey();
    if (apiKey !== undefined) {
      vscode.window.showInformationMessage(apiKey ? 'API Key 已保存' : 'API Key 已清除');
    }
  } catch (error) {
    logger.error('保存 API Key 失败', error as Error);
    vscode.window.showErrorMessage('保存 API Key 失败，请查看 AI Git Commit 日志');
  }
}

/**
 * 生成提交消息的命令处理函数
 */
async function generateCommitMessageCommand(commandContext?: unknown) {
  if (activeGenerationController) {
    vscode.window.showInformationMessage('提交消息正在生成');
    return;
  }

  const controller = new AbortController();
  activeGenerationController = controller;
  // 生成期间会清空或实时写入输入框，失败或取消时需要恢复用户原有内容
  let originalInput: InputSnapshot | undefined;

  // 设置加载状态
  statusBar.setLoadingState();
  logger.info('开始生成提交消息...');

  try {
    const repository = await gitService.resolveRepository(commandContext, {
      promptOnAmbiguous: true,
      signal: controller.signal
    });
    if (controller.signal.aborted) {
      throw new vscode.CancellationError();
    }

    if (!repository) {
      statusBar.setNormalState();
      vscode.window.showWarningMessage('未能确定当前 Git 仓库，请在目标仓库的 SCM 面板中重试');
      logger.warn('未能确定目标仓库，取消生成');
      return;
    }

    const repositoryLabel = gitService.getRepositoryLabel(repository);
    const repositoryKey = repository.rootUri.toString();
    const settings = getWorkflowSettings();

    // 先确认 API Key，避免暂存变更后才发现无法生成
    const apiKey = await apiKeyService.getApiKey() || await apiKeyService.promptApiKey(controller.signal);
    if (controller.signal.aborted) {
      throw new vscode.CancellationError();
    }
    if (!apiKey) {
      statusBar.setNormalState();
      vscode.window.showWarningMessage('未配置 API Key，已取消生成');
      logger.warn('未配置 API Key，取消生成');
      return;
    }

    // 暂存区为空时，询问是暂存全部还是只分析未暂存改动
    let staged = true;
    if (!gitService.hasStagedChanges(repository)) {
      if (gitService.hasMergeConflicts(repository)) {
        statusBar.setNormalState();
        vscode.window.showWarningMessage(`[${repositoryLabel}] 存在未解决的冲突，请解决并暂存后再生成`);
        logger.warn(`仓库 ${repositoryLabel} 存在未解决的冲突，取消生成`);
        return;
      }
      if (!gitService.hasWorkingTreeChanges(repository)) {
        statusBar.setNormalState();
        vscode.window.showWarningMessage(`[${repositoryLabel}] 没有可提交的变更`);
        logger.info(`仓库 ${repositoryLabel} 没有任何变更，取消生成`);
        return;
      }
      const action = await vscode.window.showWarningMessage(
        `[${repositoryLabel}] 暂存区没有变更`,
        {
          modal: true,
          detail: `“${STAGE_ALL_ACTION}”会执行 git add -A，包含未跟踪的新文件；“${WORKING_TREE_ACTION}”只读取已跟踪文件的修改，不包含新文件，也不会改动暂存区。`
        },
        STAGE_ALL_ACTION,
        WORKING_TREE_ACTION
      );
      if (!action) {
        statusBar.setNormalState();
        logger.info('用户取消选择变更范围');
        return;
      }
      if (controller.signal.aborted) {
        throw new vscode.CancellationError();
      }
      if (action === STAGE_ALL_ACTION) {
        await gitService.stageAllChanges(repository, controller.signal);
      } else {
        staged = false;
      }
    }

    const [diff, recentMessages] = await Promise.all([
      gitService.getDiff(repository, {
        staged,
        functionContext: settings.functionContext,
        signal: controller.signal
      }),
      gitService.getRecentCommitMessages(repository, settings.recentCommitCount)
    ]);
    if (controller.signal.aborted) {
      throw new vscode.CancellationError();
    }

    if (!diff) {
      if (!staged) {
        statusBar.setNormalState();
        vscode.window.showWarningMessage(
          `[${repositoryLabel}] 未暂存的改动只有新文件，git diff 无法读取，请重新生成并选择“${STAGE_ALL_ACTION}”`
        );
        return;
      }
      statusBar.setErrorState();
      vscode.window.showWarningMessage(`[${repositoryLabel}] 无法获取暂存区的变更内容`);
      return;
    }

    const branchName = gitService.getCurrentBranch(repository);
    const generationContext = {
      userHint: resolveUserHint(repository, settings),
      branchName,
      recentTitles: sanitizeRecentTitles(recentMessages)
    };
    if (generationContext.userHint) {
      logger.info(`使用输入框内容作为提交意图：${generationContext.userHint}`);
    }

    // 定稿前默认不写入输入框，避免用户提前提交不完整的消息；需要选择候选标题时始终如此
    const needsTitlePick = settings.titleCandidateCount > 1;
    const streamToInputBox = settings.streamToInputBox && !needsTitlePick;
    originalInput = { repository, value: repository.inputBox.value, cleared: !streamToInputBox };
    if (!streamToInputBox) {
      repository.inputBox.value = '';
    }

    const { generated, titles } = await withGenerationProgress(repositoryLabel, async (report) => {
      const reportProgress = (text: string) => {
        statusBar.setLoadingState(text);
        report(text);
      };
      const previewInterval = streamToInputBox ? PREVIEW_INTERVAL_MS : NOTIFICATION_PREVIEW_INTERVAL_MS;
      let lastPreviewAt = 0;
      const message = await aiService.generateCommitMessage(diff, {
        apiKey,
        signal: controller.signal,
        context: generationContext,
        onProgress: reportProgress,
        onPartialText: (text) => {
          // 限制刷新频率；完整结果会在结束后统一写入
          const now = Date.now();
          if (now - lastPreviewAt < previewInterval) {
            return;
          }
          lastPreviewAt = now;
          const content = text.replace(/^```[\w-]*\n?/, '');
          if (streamToInputBox) {
            repository.inputBox.value = content;
          } else {
            report(formatNotificationPreview(content));
          }
        }
      });
      if (!needsTitlePick || controller.signal.aborted) {
        return { generated: message, titles: [] };
      }
      reportProgress('生成候选标题');
      return {
        generated: message,
        titles: await aiService.generateTitleCandidates(message, settings.titleCandidateCount, {
          apiKey,
          context: generationContext,
          signal: controller.signal
        })
      };
    });
    if (controller.signal.aborted) {
      throw new vscode.CancellationError();
    }

    let commitMessage = generated.message;
    let commitTitle = generated.title;
    if (needsTitlePick) {
      if (titles.length > 1) {
        logger.info('等待选择提交标题...');
      }
      const pickedTitle = await pickTitle(titles, controller.signal);
      if (controller.signal.aborted) {
        throw new vscode.CancellationError();
      }
      if (pickedTitle) {
        commitMessage = replaceCommitTitle(commitMessage, commitTitle, pickedTitle);
        commitTitle = pickedTitle;
      }
      logger.info(`已确定提交标题：${commitTitle}`);
    }
    if (settings.appendIssueFooter) {
      commitMessage = appendIssueFooter(commitMessage, extractIssueFromBranch(branchName));
    }

    // 设置到 SCM 输入框
    const success = gitService.setCommitMessage(repository, commitMessage);

    if (success) {
      originalInput = undefined;
      lastGeneratedMessages.set(repositoryKey, commitMessage.trim());
      statusBar.setSuccessState();
      vscode.window.showInformationMessage(`[${repositoryLabel}] 提交消息已生成`);

      // 自动聚焦到 SCM 视图
      vscode.commands.executeCommand('workbench.view.scm');
      void apiKeyService.offerMigration();
    } else {
      restoreInput(originalInput);
      statusBar.setErrorState();
      vscode.window.showErrorMessage('无法设置提交消息');
    }
  } catch (error) {
    restoreInput(originalInput);
    if (controller.signal.aborted || error instanceof vscode.CancellationError) {
      statusBar.setNormalState();
      logger.info('已取消生成提交消息');
      return;
    }

    statusBar.setErrorState();

    const errorMessage = error instanceof Error ? error.message : '未知错误';
    logger.error('生成提交消息失败', error as Error);

    vscode.window.showErrorMessage(`生成提交消息失败: ${errorMessage}`);
  } finally {
    if (activeGenerationController === controller) {
      activeGenerationController = undefined;
    }
  }
}

/**
 * 读取输入框中开发者预先填写的提交意图；与上次生成结果相同或处于合并/变基时忽略
 */
function resolveUserHint(repository: Repository, settings: WorkflowSettings): string | undefined {
  const value = repository.inputBox.value.trim();
  if (
    !settings.useInputAsHint
    || !value
    || value === lastGeneratedMessages.get(repository.rootUri.toString())
    || gitService.isMergeOrRebaseInProgress(repository)
  ) {
    return undefined;
  }
  return sanitizeUserHint(value, MAX_USER_HINT_LENGTH);
}

/**
 * 弹出候选标题列表，关闭列表时返回 undefined 并保留原标题
 */
async function pickTitle(titles: string[], signal: AbortSignal): Promise<string | undefined> {
  if (titles.length <= 1) {
    return undefined;
  }
  const tokenSource = new vscode.CancellationTokenSource();
  const handleAbort = () => tokenSource.cancel();
  signal.addEventListener('abort', handleAbort, { once: true });
  try {
    const picked = await vscode.window.showQuickPick(
      titles.map((title, index) => ({ label: title, description: index === 0 ? '当前标题' : undefined })),
      { placeHolder: '选择提交标题，按 Esc 保留当前标题', ignoreFocusOut: true },
      tokenSource.token
    );
    return picked?.label;
  } finally {
    signal.removeEventListener('abort', handleAbort);
    tokenSource.dispose();
  }
}

/**
 * 恢复生成前的输入框内容；清空后用户又输入了新内容时保留新内容
 */
function restoreInput(snapshot?: InputSnapshot): void {
  if (!snapshot || (snapshot.cleared && snapshot.repository.inputBox.value)) {
    return;
  }
  if (snapshot.repository.inputBox.value !== snapshot.value) {
    snapshot.repository.inputBox.value = snapshot.value;
  }
}

/**
 * 在通知中展示生成进度，点击通知上的取消按钮时中止生成
 */
async function withGenerationProgress<T>(
  repositoryLabel: string,
  task: (report: (text: string) => void) => Promise<T>
): Promise<T> {
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: `[${repositoryLabel}] 正在生成提交消息`,
    cancellable: true
  }, async (progress, token) => {
    const cancelListener = token.onCancellationRequested(cancelCommitMessageGeneration);
    try {
      return await task((message) => progress.report({ message }));
    } finally {
      cancelListener.dispose();
    }
  });
}

/**
 * 通知只适合展示单行内容，取流式正文最新的非空行并截断
 */
function formatNotificationPreview(text: string): string {
  const line = text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).pop() ?? '';
  const characters = Array.from(line);
  return characters.length > MAX_NOTIFICATION_PREVIEW_LENGTH
    ? `${characters.slice(0, MAX_NOTIFICATION_PREVIEW_LENGTH).join('')}…`
    : line;
}

function cancelCommitMessageGeneration(): void {
  if (!activeGenerationController) {
    return;
  }

  logger.info('正在取消生成提交消息...');
  activeGenerationController.abort();
}

/**
 * 扩展停用时调用
 */
export function deactivate() {
  logger.info('AI Git Commit Message Generator 扩展正在停用...');
  activeGenerationController?.abort();
  activeGenerationController = undefined;
  statusBar.dispose();
  logger.dispose();
}
