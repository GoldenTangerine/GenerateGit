/**
 * @name: 脱敏与渲染测试
 * @Descripttion: 验证敏感信息脱敏规则、模板占位符替换和模型输出解析的边界情况
 * @version: 1.0.0
 * @Author: sm
 * @Date: 2026-12-22 13:03:21
 * @LastEditTime: 2026-12-22 13:03:21
 * @FilePath: src/utils/redact.test.ts
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { extractCommitTitle, parseFileChanges } from './largeDiff';
import { DEFAULT_OUTPUT_TEMPLATE, renderOutputTemplate, replaceCommitTitle } from './outputTemplate';
import { DEFAULT_REDACT_PATTERNS, redactSensitiveText } from './redact';

const redact = (text: string) => redactSensitiveText(text, DEFAULT_REDACT_PATTERNS);
const SECRET = 'Ab1'.repeat(14);

test('默认规则覆盖常见密钥、赋值和连接串', () => {
  const samples = [
    `+-----BEGIN PRIVATE KEY-----\n+${SECRET}\n+-----END PRIVATE KEY-----`,
    `+-----BEGIN RSA PRIVATE KEY-----\n+${SECRET}\n+-----END RSA PRIVATE KEY-----`,
    `+const k = 'sk-proj-${SECRET}'`,
    `+const k = 'sk-ant-api03-${SECRET}'`,
    `+const k = 'sk-${SECRET}'`,
    `+  "apiKey": "${SECRET}",`,
    `+  clientSecret: '${SECRET}',`,
    `+API_KEY=${SECRET}`,
    `+DB_PASSWORD=${SECRET}`,
    `+CLIENT_SECRET=${SECRET}`,
    `+token: ${SECRET}`,
    `+url = mysql://root:${SECRET}@localhost/db`
  ];
  for (const sample of samples) {
    const result = redact(sample);
    assert.deepEqual(result.invalidPatterns, []);
    assert.ok(!result.text.includes(SECRET), sample);
    assert.ok(result.text.includes('<redacted>'), sample);
  }
  assert.equal(redact('+DB_PASSWORD=short').text, '+DB_PASSWORD=<redacted>');
  assert.ok(!redact(`id: ${'AKIA'}${'ABCD'.repeat(4)}`).text.includes('ABCD'));
});

test('普通代码不会被误判为敏感信息', () => {
  const code = [
    '+  password: string;',
    '+  const token = await getAccessToken(userId);',
    '+  token: accessTokenFromConfiguration,',
    "+  password: '请输入您的登录密码信息',",
    '+  <div class="sk-loading-spinner-container task-management-list">',
    '+  import x from "https://example.com:8080/a@b";'
  ].join('\n');
  assert.equal(redact(code).text, code);
});

test('私钥脱敏不会跨越文件边界', () => {
  const diff = '+-----BEGIN PRIVATE KEY-----\ndiff --git a/b.ts b/b.ts\n+-----END PRIVATE KEY-----';
  assert.equal(redact(diff).text, diff);
});

test('大文本脱敏耗时可控', () => {
  const text = `+const passwordToken_secret = value;\n+${'a'.repeat(5000)}\n`.repeat(200);
  const startedAt = Date.now();
  redact(text);
  assert.ok(Date.now() - startedAt < 3000);
});

test('扩展配置默认值与代码保持一致', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  const { properties } = manifest.contributes.configuration;
  assert.deepEqual(properties['generateGitCommit.redactPatterns'].default, DEFAULT_REDACT_PATTERNS);
  assert.equal(properties['generateGitCommit.apiEndpoint'].scope, 'application');
  assert.equal(properties['generateGitCommit.apiKey'].scope, 'application');
});

test('模板渲染与标题替换不解释内容中的特殊字符', () => {
  const title = "🐞 fix: 处理 $& 与 $$ 和 {files}";
  const line = "- [修改] a.ts：替换 $' 占位";
  const message = renderOutputTemplate(DEFAULT_OUTPUT_TEMPLATE, title, [line], ['a.ts']);
  assert.equal(message, `${title}\n\n变更内容：\n${line}\n\n涉及组件：\n- a.ts`);
  assert.ok(replaceCommitTitle(`[前端]\n${title}\n正文`, title, '✨ feat: $&').startsWith('[前端]\n✨ feat: $&\n'));
});

test('标题解析跳过开场白、代码块标记和模板固定文字', () => {
  const title = '🐞 fix(a): 修复问题';
  assert.equal(extractCommitTitle(`好的，以下是提交消息：\n\n\`\`\`\n${title}\n\`\`\``), title);
  assert.equal(extractCommitTitle(`[前端]\n${title}`), title);
  assert.equal(extractCommitTitle('更新提交信息\n- a.ts：说明'), '更新提交信息');
});

test('文件描述解析兼容路径包裹、星号列表和特殊路径', () => {
  const files = ['src/a.ts', 'a/b.ts', 'c:d.ts'];
  const parse = (line: string) => parseFileChanges(line, files).map(({ file, type, description }) => [file, type, description]);
  for (const line of ['- [修改] `src/a.ts`：说明', '* [修改] src/a.ts: 说明', '- **[修改]** **src/a.ts**：说明', '- [修改] b/src/a.ts：说明']) {
    assert.deepEqual(parse(line), [['src/a.ts', '修改', '说明']], line);
  }
  assert.deepEqual(parse('- [新增] a/b.ts：说明'), [['a/b.ts', '新增', '说明']]);
  assert.deepEqual(parse('- [新增] c:d.ts：说明：细节'), [['c:d.ts', '新增', '说明：细节']]);
});
