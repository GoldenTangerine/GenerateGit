/**
 * @name: 生成流程测试
 * @Descripttion: 使用本地 HTTP 服务和临时 Git 仓库验证请求、重试、降级、渲染与安全存储流程
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/services/workflow.test.ts
 */

import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type * as vscode from 'vscode';
import type { Repository } from '../types/git';

type Json = Record<string, any>;
type Handler = (body: Json, response: http.ServerResponse, request: http.IncomingMessage) => void;

const NodeModule = require('node:module') as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = NodeModule._load;
const channel = new Proxy({}, { get: () => () => undefined });

let settings: Json = {};
let gitEnabled = true;
let messageAction: string | undefined;
let inputValue: string | undefined;
let warningAction: string | undefined;
let warnings: string[] = [];
let progressMessages: string[] = [];
let cancelFromNotification: (() => void) | undefined;
let repositories: unknown[] = [];
const commands = new Map<string, (...args: unknown[]) => Promise<void>>();

const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (key: string) => settings[key],
      inspect: (key: string) => ({ globalValue: settings[key] }),
      update: async (key: string, value: unknown) => {
        settings[key] = value;
      }
    }),
    asRelativePath: () => 'repo'
  },
  window: {
    createOutputChannel: () => channel,
    showWarningMessage: async (message: string) => {
      warnings.push(message);
      return warningAction;
    },
    showQuickPick: async (items: Json[]) => items[items.length - 1],
    withProgress: async (_options: Json, task: (progress: Json, token: Json) => Promise<unknown>) => task(
      { report: ({ message }: { message: string }) => progressMessages.push(message) },
      {
        onCancellationRequested: (listener: () => void) => {
          cancelFromNotification = listener;
          return { dispose() {} };
        }
      }
    ),
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    showErrorMessage: async () => undefined,
    showInformationMessage: async () => messageAction,
    showInputBox: async () => inputValue
  },
  extensions: {
    getExtension: () => ({
      isActive: true,
      exports: { get enabled() { return gitEnabled; }, getAPI: () => ({ git: { path: 'git' }, repositories }) }
    })
  },
  commands: {
    registerCommand: (name: string, callback: (...args: unknown[]) => Promise<void>) => {
      commands.set(name, callback);
      return { dispose() {} };
    },
    executeCommand: async () => undefined
  },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 15 },
  ThemeColor: class {},
  ConfigurationTarget: { Global: 1 },
  CancellationError: class extends Error {},
  CancellationTokenSource: class {
    token = {};
    cancel() {}
    dispose() {}
  }
};
NodeModule._load = (request, ...rest) => request === 'vscode' ? vscodeStub : originalLoad(request, ...rest);

const ai = require('./ai') as typeof import('./ai');
const git = require('./git') as typeof import('./git');
const extension = require('../extension') as typeof import('../extension');
const apiKeyService = require('./apiKey') as typeof import('./apiKey');

const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
const TITLE = '🐞 fix(a): 修复问题';
const MESSAGE = `${TITLE}\n\n变更内容：\n- [修改] a.ts：修复空值`;

let server: http.Server;
let handler: Handler;
let requests: Json[] = [];
const tempDirs: string[] = [];

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function sendChat(body: Json, response: http.ServerResponse, content: string, finishReason = 'stop'): void {
  if (!body.stream) {
    sendJson(response, 200, {
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }]
    });
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}\n\n`);
}

function configure(overrides: Json = {}): void {
  settings = {
    apiEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    model: `model-${Math.random()}`,
    retryCount: 1,
    mergeRetryCount: 1,
    ...overrides
  };
}

function generate(diff = DIFF, options: Partial<Parameters<typeof ai.generateCommitMessage>[1]> = {}) {
  return ai.generateCommitMessage(diff, { apiKey: 'test-key', ...options });
}

function createRepository(): { repository: Repository; run: (...args: string[]) => string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'generate-git-'));
  tempDirs.push(dir);
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  run('init', '-q');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'test');
  run('config', 'commit.gpgsign', 'false');
  return { repository: { rootUri: { fsPath: dir } } as unknown as Repository, run, dir };
}

before(async () => {
  server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw) as Json;
      requests.push(body);
      handler(body, response, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(() => {
  NodeModule._load = originalLoad;
  server.closeAllConnections();
  server.close();
  tempDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

beforeEach(() => {
  requests = [];
  warnings = [];
  progressMessages = [];
  cancelFromNotification = undefined;
  warningAction = undefined;
  inputValue = undefined;
  configure();
});

test('鉴权失败只请求一次，并向用户展示服务端原因', async () => {
  configure({ retryCount: 5 });
  handler = (_body, response) => sendJson(response, 401, { error: { message: 'network key is invalid' } });
  await assert.rejects(generate(), /401.*network key is invalid/);
  assert.equal(requests.length, 1);
});

test('可重试状态码仍按配置重试', async () => {
  handler = (body, response) => requests.length === 1
    ? sendJson(response, 503, { error: { message: 'busy' } })
    : sendChat(body, response, MESSAGE);
  assert.equal((await generate()).title, TITLE);
  assert.equal(requests.length, 2);
});

for (const [apiMode, field, param] of [
  ['openai-chat', 'reasoning_effort', 'reasoning_effort'],
  ['openai-responses', 'reasoning', 'reasoning.effort']
]) {
  test(`${apiMode} 不支持思考参数时自动降级，并在后续生成中复用结果`, async () => {
    configure({ apiMode });
    handler = (body, response) => {
      if (body[field]) {
        sendJson(response, 400, {
          error: {
            message: `Unsupported parameter: '${param}' is not supported with this model.`,
            type: 'invalid_request_error',
            param,
            code: 'unsupported_parameter'
          }
        });
      } else if (apiMode === 'openai-chat') {
        sendChat(body, response, MESSAGE);
      } else {
        const completed = { object: 'response', status: 'completed', output: [], usage: { input_tokens: 1 } };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end([
          { type: 'response.output_text.delta', delta: MESSAGE },
          { type: 'response.completed', response: completed }
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      }
    };
    await generate();
    assert.deepEqual(requests.map((body) => Boolean(body[field])), [true, false]);
    await generate();
    assert.deepEqual(requests.map((body) => Boolean(body[field])), [true, false, false]);
  });
}

test('Responses 流式响应实时回调正文，流式无效时回退非流式', async () => {
  configure({ apiMode: 'openai-responses' });
  const partials: string[] = [];
  handler = (_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    [MESSAGE.slice(0, 8), MESSAGE.slice(8)].forEach((delta) => {
      response.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\n`);
    });
    response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`);
  };
  await generate(DIFF, { onPartialText: (text) => partials.push(text) });
  assert.equal(partials.at(-1), MESSAGE);

  requests = [];
  handler = (_body, response) => sendJson(response, 200, {
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: MESSAGE }] }]
  });
  assert.equal((await generate()).title, TITLE);
  assert.equal(requests.at(-1)?.stream, undefined);
});

test('输出被截断时直接提示调整配置，不重复请求', async () => {
  for (const content of ['🐞 fix(a): 修', '']) {
    requests = [];
    handler = (body, response) => sendChat(body, response, content, 'length');
    await assert.rejects(generate(), /maxOutputTokens/);
    assert.equal(requests.length, 1);
  }
});

test('流式响应持续有数据时不受单次超时限制，停滞时才超时', async () => {
  configure({ requestTimeoutMs: 400, retryCount: 0 });
  handler = (_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    let count = 0;
    const timer = setInterval(() => {
      count += 1;
      const content = count === 10 ? MESSAGE : '';
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      if (count === 10) {
        clearInterval(timer);
        response.end();
      }
    }, 80);
  };
  assert.equal((await generate()).title, TITLE);

  handler = (_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[]}\n\n');
  };
  await assert.rejects(generate(), /超时/);
});

test('模型遗漏文件描述时重试一次后使用兜底描述，无有效标题时仍失败', async () => {
  configure({ retryCount: 5 });
  handler = (body, response) => sendChat(body, response, TITLE);
  assert.match((await generate()).message, /- \[未分类\] a\.ts：/);
  assert.equal(requests.length, 2);

  configure({ language: 'en', retryCount: 0 });
  assert.match((await generate()).message, /a\.ts：Update a\.ts/);

  handler = (body, response) => sendChat(body, response, '抱歉，无法处理该请求');
  await assert.rejects(generate(), /缺少文件描述/);
});

test('自定义模板首行不是标题时，单段与多段结果均保留标题', async () => {
  const outputTemplate = '[前端]\n{title}\n\n{changes}\n\n{files}';
  configure({ outputTemplate });
  handler = (body, response) => sendChat(body, response, MESSAGE);
  const single = await generate();
  assert.equal(single.title, TITLE);
  assert.ok(single.message.startsWith(`[前端]\n${TITLE}\n`));

  const largeDiff = DIFF + `+${'x'.repeat(98)}\n`.repeat(12);
  for (const diffMergeMode of ['local', 'remote']) {
    configure({ outputTemplate, diffMergeMode, maxDiffLength: 1000 });
    const merged = await generate(largeDiff);
    assert.ok(merged.message.startsWith(`[前端]\n${TITLE}\n`), diffMergeMode);
    assert.equal(merged.message.split('[前端]').length, 2);
  }
});

test('远程归并遗漏文件时保留分段阶段已有的描述', async () => {
  configure({ diffMergeMode: 'remote', maxDiffLength: 1000 });
  const largeDiff = DIFF + `+${'x'.repeat(98)}\n`.repeat(12);
  handler = (body, response) => sendChat(
    body,
    response,
    JSON.stringify(body.messages).includes('待归并的分段结果') ? TITLE : MESSAGE
  );
  assert.match((await generate(largeDiff)).message, /- \[修改\] a\.ts：修复空值/);
});

test('提交意图、分支名和近期提交在发送前脱敏', async () => {
  const secret = `sk-proj-${'Ab1'.repeat(10)}`;
  handler = (body, response) => sendChat(body, response, MESSAGE);
  const context = { userHint: `hint ${secret}`, branchName: `fix/${secret}`, recentTitles: [`title ${secret}`] };
  const generated = await generate(DIFF, { context });
  await ai.generateTitleCandidates(generated, 2, { apiKey: 'test-key', context });
  assert.equal(requests.length, 2);
  assert.ok(requests.every((body) => !JSON.stringify(body).includes(secret)));
});

test('Git 扩展启用后可重新初始化，且 diff 不受用户前缀配置影响', async () => {
  gitEnabled = false;
  assert.equal(await git.initGitAPI(), false);
  gitEnabled = true;
  assert.equal(await git.initGitAPI(), true);

  const { repository, run, dir } = createRepository();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n');
  run('add', '.');
  for (const key of ['diff.noprefix', 'diff.mnemonicPrefix']) {
    run('config', key, 'true');
    const diff = await git.getDiff(repository, { staged: true, functionContext: true });
    assert.ok(diff?.startsWith('diff --git a/a.ts b/a.ts\n'), key);
    run('config', '--unset', key);
  }
});

test('存在未解决冲突时拒绝暂存全部变更', async () => {
  await git.initGitAPI();
  const { repository, run, dir } = createRepository();
  const file = path.join(dir, 'a.ts');
  const commit = (content: string) => {
    fs.writeFileSync(file, content);
    run('add', '.');
    run('commit', '-qm', content.trim());
  };
  commit('base\n');
  run('checkout', '-qb', 'other');
  commit('other\n');
  run('checkout', '-q', '-');
  commit('main\n');
  assert.throws(() => run('merge', 'other'));

  await assert.rejects(git.stageAllChanges(repository), /未解决的冲突/);
  assert.match(run('status', '--short'), /^(?:UU|AA) a\.ts/);
});

test('API Key 优先兼容用户设置，迁移后清除明文并从安全存储读取', async () => {
  const secrets = new Map<string, string>();
  apiKeyService.initialize({
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => { secrets.set(key, value); },
      delete: async (key: string) => { secrets.delete(key); }
    },
    globalState: { get: () => undefined, update: async () => undefined }
  } as unknown as vscode.ExtensionContext);

  settings = { apiKey: ' plain-key ' };
  assert.equal(await apiKeyService.getApiKey(), 'plain-key');
  messageAction = '迁移';
  await apiKeyService.offerMigration();
  assert.equal(settings.apiKey, undefined);
  assert.equal(await apiKeyService.getApiKey(), 'plain-key');

  inputValue = 'new-key';
  assert.equal(await apiKeyService.promptApiKey(), 'new-key');
  assert.equal(await apiKeyService.getApiKey(), 'new-key');
  inputValue = '';
  await apiKeyService.promptApiKey();
  assert.equal(await apiKeyService.getApiKey(), '');
});

test('生成命令先校验 API Key 再暂存，冲突时停止，选定候选标题后写入输入框', async () => {
  const { repository, run, dir } = createRepository();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n');
  const state = { indexChanges: [], workingTreeChanges: [{}], mergeChanges: [] as unknown[], HEAD: { name: 'fix/12-demo' } };
  Object.assign(repository, {
    rootUri: { fsPath: dir, toString: () => dir },
    state,
    inputBox: { value: '原有内容' }
  });
  repositories = [repository];
  const secrets = new Map<string, string>();
  await extension.activate({
    subscriptions: [],
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } },
    globalState: { get: () => undefined }
  } as unknown as vscode.ExtensionContext);
  const generateCommand = commands.get('generate-git-commit.generate')!;
  warningAction = '暂存全部并生成';

  await generateCommand();
  assert.match(warnings.join(), /未配置 API Key/);
  assert.equal(run('status', '--short'), '?? a.ts\n');

  inputValue = 'test-key';
  state.mergeChanges = [{}];
  await generateCommand();
  assert.match(warnings.join(), /未解决的冲突/);
  assert.equal(run('status', '--short'), '?? a.ts\n');

  state.mergeChanges = [];
  configure({ apiMode: 'openai-chat', titleCandidateCount: 2, outputTemplate: '[前端]\n{title}\n{changes}\n{files}' });
  handler = (body, response) => sendChat(
    body,
    response,
    JSON.stringify(body.messages).includes('候选标题') ? '✨ feat(a): 候选标题' : MESSAGE
  );
  await generateCommand();
  assert.equal(run('status', '--short'), 'A  a.ts\n');
  assert.equal(repository.inputBox.value, '[前端]\n✨ feat(a): 候选标题\n- [修改] a.ts：修复空值\n- a.ts\n\nRefs: #12');

  handler = (_body, response) => sendJson(response, 401, { error: { message: 'bad key' } });
  await generateCommand();
  assert.equal(repository.inputBox.value.startsWith('[前端]'), true);
  extension.deactivate();
});

test('生成期间清空输入框并在通知中预览，失败或取消时恢复，开启开关后逐字写入', async () => {
  const { repository, run, dir } = createRepository();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'a\n');
  run('add', 'a.ts');
  Object.assign(repository, {
    rootUri: { fsPath: dir, toString: () => dir },
    state: { indexChanges: [{}], workingTreeChanges: [], mergeChanges: [], HEAD: { name: 'main' } },
    inputBox: { value: '修复空值' }
  });
  repositories = [repository];
  await extension.activate({
    subscriptions: [],
    secrets: { get: async () => 'test-key' },
    globalState: { get: () => undefined }
  } as unknown as vscode.ExtensionContext);
  const generateCommand = commands.get('generate-git-commit.generate')!;
  const inputDuringRequest: string[] = [];

  // 失败时恢复原内容
  configure({ apiMode: 'openai-chat' });
  handler = (_body, response) => {
    inputDuringRequest.push(repository.inputBox.value);
    sendJson(response, 401, { error: { message: 'bad key' } });
  };
  await generateCommand();
  assert.deepEqual(inputDuringRequest, ['']);
  assert.equal(repository.inputBox.value, '修复空值');

  // 通知中取消时恢复原内容；用户已重新输入时保留新内容
  handler = () => cancelFromNotification?.();
  await generateCommand();
  assert.equal(repository.inputBox.value, '修复空值');
  handler = () => {
    repository.inputBox.value = '新的意图';
    cancelFromNotification?.();
  };
  await generateCommand();
  assert.equal(repository.inputBox.value, '新的意图');

  // 分两次返回正文，在两次之间记录输入框内容
  const streamInTwoParts = (response: http.ServerResponse) => {
    const send = (content: string) => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    send(TITLE);
    setTimeout(() => {
      inputDuringRequest.push(repository.inputBox.value);
      send(MESSAGE.slice(TITLE.length));
      response.end('data: [DONE]\n\n');
    }, 100);
  };
  requests = [];
  progressMessages = [];
  inputDuringRequest.length = 0;
  handler = (_body, response) => streamInTwoParts(response);
  await generateCommand();
  assert.equal(requests[0].stream, true);
  assert.match(JSON.stringify(requests[0].messages), /新的意图/);
  assert.deepEqual(inputDuringRequest, ['']);
  assert.equal(progressMessages.includes(TITLE), true);
  const finalMessage = String(repository.inputBox.value);
  assert.equal(finalMessage.split('\n')[0], TITLE);
  assert.match(finalMessage, /a\.ts/);

  configure({ apiMode: 'openai-chat', streamToInputBox: true });
  inputDuringRequest.length = 0;
  await generateCommand();
  assert.deepEqual(inputDuringRequest, [TITLE]);
  extension.deactivate();
});
