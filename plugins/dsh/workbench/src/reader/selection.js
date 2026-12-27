import {baseName} from '../bridge.js';
import {lz} from '../i18n.js';

const MAX_SELECTION = 120;

export function nativeFilePath(file) {
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(file) ? file.replaceAll('/', '\\') : file;
}

export function readerSelection({
  meta,
  anchor,
  setRange,
  setMatch,
  reveal,
  setOverlay,
  range,
  current,
  setCurrent,
  file,
  read,
  setNotice,
  onCite,
  report,
}) {
  const jump = (line, end = line) => {
    if (
      !meta ||
      !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(end) ||
      line < 1 ||
      end < line ||
      end > meta.total ||
      end - line >= MAX_SELECTION
    )
      throw Error(
        lz(
          '请输入可读范围内的行号，一次最多选择 120 行。',
          'Enter a line in the readable range. Select up to 120 lines.',
        ),
      );
    anchor.current = end > line ? line : null;
    setRange(end > line ? [line, end] : null);
    setMatch(null);
    reveal(line, true);
    setOverlay(null);
    return {first: line, last: end, total: meta.total, truncated: meta.truncated};
  };
  const choose = (line, extend) => {
    if (!extend || anchor.current == null) anchor.current = extend ? (range?.[0] ?? current) : line;
    const a = anchor.current;
    setRange([
      Math.max(a - MAX_SELECTION + 1, Math.min(a, line)),
      Math.min(a + MAX_SELECTION - 1, Math.max(a, line)),
    ]);
    setCurrent(line);
    setMatch(null);
  };
  const reference = (path = file, span = range) =>
    `${path}${span ? `:${span[0]}${span[1] !== span[0] ? `-${span[1]}` : ''}` : ''}`;
  const excerpt = async ([line, end]) => {
    const result = await read({mode: 'lines', offset: line - 1, limit: end - line + 1});
    if (result.rows.length !== end - line + 1)
      throw Error(lz('所选行已改变。', 'Selected lines have changed.'));
    return result.rows.map((row) => row.text).join('\n');
  };
  const copy = async (kind) => {
    if (kind === 'lines' && !range) throw Error(lz('请先选择行。', 'Select lines first.'));
    await navigator.clipboard.writeText(
      kind === 'lines'
        ? await excerpt(range)
        : kind === 'path'
          ? nativeFilePath(file)
          : reference(),
    );
    setNotice({text: lz('已复制', 'Copied')});
    return {copied: true, kind};
  };
  const cite = async (prompt) => {
    if (!onCite) throw Error(lz('没有可引用的对话。', 'No conversation is available.'));
    const span = range ?? [current, current],
      value = reference(file, span);
    await onCite({
      path: file,
      first: span[0],
      last: span[1],
      label: reference(baseName(report.path), span),
      reference: value,
      excerpt: (await excerpt(span)).slice(0, 12000),
      prompt,
    });
    return {added: true, reference: value};
  };
  return {jump, choose, copy, cite};
}
