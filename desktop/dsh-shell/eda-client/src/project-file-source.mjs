import {lz} from './i18n.js';

export async function collectTreePages(readPage) {
  const entries = [];
  let offset = 0;
  for (;;) {
    const page = await readPage(offset);
    entries.push(...page.entries);
    if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) {
      return {entries, truncated:page.truncated === true};
    }
    offset = page.nextOffset;
  }
}

export async function readProjectTreeFile(reader, cwd, path, reportWindow) {
  const result = await reader({cwd, path, mode:'read', reportWindow});
  if (!result.ok) throw Error(result.message ?? lz('无法预览项目文件', 'Cannot preview project file'));
  return result.value;
}
