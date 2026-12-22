/**
 * 输出模板工具
 * @author sm
 */

export const DEFAULT_OUTPUT_TEMPLATE = `{title}

变更内容：
{changes}

涉及组件：
{files}`;

const REQUIRED_PLACEHOLDERS = ['{title}', '{changes}', '{files}'];

export function resolveOutputTemplate(template?: string): string {
  const normalized = (template || '').trim();
  if (!normalized) {
    return DEFAULT_OUTPUT_TEMPLATE;
  }

  const hasAll = REQUIRED_PLACEHOLDERS.every((token) => normalized.includes(token));
  if (!hasAll) {
    return DEFAULT_OUTPUT_TEMPLATE;
  }

  return normalized;
}

export function buildOutputTemplatePreview(template: string, files: string[]): string {
  const changeLines = files
    .map((file) => `- [<变更类型>] ${file}：<变更描述>`)
    .join('\n');
  const fileLines = files.map((file) => `- ${file}`).join('\n');

  return fillTemplate(template, '<emoji> <type>(<scope>): <主题>', changeLines, fileLines);
}

/**
 * 单次扫描替换占位符，避免内容中的 $&、{files} 等文本被再次解释
 */
function fillTemplate(template: string, title: string, changes: string, files: string): string {
  const values: Record<string, string> = { title, changes, files };
  return template.replace(/\{(title|changes|files)\}/g, (_match, key: string) => values[key]);
}

/**
 * 将提交消息中的标题替换为选定标题，兼容标题不在首行的自定义模板
 */
export function replaceCommitTitle(message: string, currentTitle: string, nextTitle: string): string {
  return message.replace(currentTitle, () => nextTitle);
}

export function renderOutputTemplate(
  template: string,
  title: string,
  changeLines: string[],
  files: string[]
): string {
  const changes = changeLines.join('\n');
  const fileLines = files.map((file) => `- ${file}`).join('\n');

  return fillTemplate(template, title, changes, fileLines).trim();
}
