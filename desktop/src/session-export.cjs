// Trajectory export for one DSH conversation.
//
// DSH persists each Session as canonical JSONL (header line + one event per line),
// compressed with zstd in the current generation. The native shell exports either:
//   - JSONL: the exact decompressed session log (full fidelity), or
//   - Markdown: a readable, bounded trajectory summary (conversation, reasoning,
//     tool calls and tool results) for sharing/review.
//
// This module is pure Node and has no Electron dependency, so the renderer and
// unit tests share the same behavior. The main process owns the save dialog.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const {locateSessionDirectory} = require('./session-store.cjs');

const LOG_FILE_PATTERN = /^session(?:\.[A-Za-z0-9]+)*\.jsonl(?:\.zstd)?$/i;
const MAX_JSONL_BYTES = 128 * 1024 * 1024;
const MAX_ASSISTANT_TEXT = 24000;
const MAX_REASONING_TEXT = 2000;
const MAX_TOOL_OUTPUT = 6000;
const MAX_TOOL_ARGUMENTS = 3000;

function clip(text, max) {
  const value = typeof text === 'string' ? text : '';
  if (value.length <= max) return {text: value, clipped: false};
  return {text: value.slice(0, max), clipped: true};
}

/** Pick the newest canonical session log inside one Session directory. */
function findSessionLogFile(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, {withFileTypes: true});
  } catch {
    return {ok: false, code: 'session-unreadable', message: '无法读取会话目录'};
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!LOG_FILE_PATTERN.test(entry.name)) continue;
    try {
      const stat = fs.statSync(path.join(dir, entry.name));
      candidates.push({file: path.join(dir, entry.name), name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs});
    } catch {}
  }
  if (!candidates.length) return {ok: false, code: 'session-log-missing', message: '未找到该对话的会话日志'};
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
  return {ok: true, ...candidates[0]};
}

function decodeLog(buffer, file) {
  if (/\.zstd$/i.test(file)) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      return {ok: false, code: 'zstd-unsupported', message: '当前运行时缺少 zstd 解压支持'};
    }
    try {
      // DSH appends independent Zstandard frames. Node stops at the first frame.
      const chunks = [];
      let offset = 0, bytes = 0;
      while (offset < buffer.length) {
        const decoded = zlib.zstdDecompressSync(buffer.subarray(offset), {info: true, maxOutputLength: MAX_JSONL_BYTES - bytes});
        if (!decoded.engine.bytesWritten) throw Error('Zstandard frame made no progress');
        offset += decoded.engine.bytesWritten;
        bytes += decoded.buffer.length;
        if (bytes > MAX_JSONL_BYTES) throw Error('会话解压后超过导出上限');
        chunks.push(decoded.buffer);
      }
      return {ok: true, text: Buffer.concat(chunks).toString('utf8')};
    } catch (error) {
      return {ok: false, code: 'session-log-decode', message: `会话日志解压失败：${error?.message || error}`};
    }
  }
  return {ok: true, text: buffer.toString('utf8')};
}

/**
 * Read one Session's canonical JSONL text.
 * @param {{dshHome: string, sessionId: string}} input - DSH home and Session identity.
 * @returns {{ok: true, sessionId: string, file: string, name: string, text: string, bytes: number} | {ok: false, code: string, message: string}}
 */
function readSessionLog({dshHome, sessionId} = {}) {
  const located = locateSessionDirectory(dshHome, sessionId);
  if (!located.ok) return located;
  const found = findSessionLogFile(located.dir);
  if (!found.ok) return found;
  if (found.size > MAX_JSONL_BYTES) return {ok: false, code: 'session-log-too-large', message: '会话日志超过导出上限'};
  let buffer;
  try {
    buffer = fs.readFileSync(found.file);
  } catch (error) {
    return {ok: false, code: 'session-log-unreadable', message: `无法读取会话日志：${error?.message || error}`};
  }
  const decoded = decodeLog(buffer, found.file);
  if (!decoded.ok) return decoded;
  return {ok: true, sessionId, file: found.file, name: found.name, text: decoded.text, bytes: buffer.length};
}

function parseEvents(text) {
  const lines = String(text || '').split(/\r?\n/).filter(line => line.trim() !== '');
  const events = [];
  let invalid = 0;
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') events.push(value);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  const header = events.length && events[0].type === 'session' ? events[0] : null;
  return {header, events, invalid};
}

/** Return the durable conversation title used by the official Session log. */
function sessionTitle(text, fallback = '') {
  const parsed = parseEvents(text);
  const explicit = parsed.events.find(event =>
    event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim(),
  )?.data.title;
  if (explicit) return explicit.trim();
  const firstUser = parsed.events.find(event => event.type === 'user/message');
  const content = messageText(firstUser?.data);
  return content.trim() || String(fallback || '').trim();
}

/** Build a filesystem-safe, conversation-related export filename. */
function suggestedExportName({text = '', sessionId = '', format = 'markdown', locale = 'zh', exportedAt = new Date().toISOString()} = {}) {
  const extension = format === 'jsonl' ? 'jsonl' : 'md';
  const title = sessionTitle(text, sessionId)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 72) || (locale === 'en' ? 'Untitled conversation' : '未命名对话');
  const safeId = String(sessionId || 'session').replace(/[^A-Za-z0-9_-]/g, '_').slice(-12);
  const stamp = String(exportedAt).replace(/[:.]/g, '-').replace('T', '-');
  return `ChipGO-${locale === 'en' ? 'Trajectory' : '轨迹'}-${title}-${safeId}-${stamp}.${extension}`;
}

function eventText(data) {
  if (!data || typeof data !== 'object') return '';
  const content = data.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  return eventText({content: message.content});
}

function fenceFor(text, language = '') {
  const runs = ((String(text).match(/`+/g) || []).map(run => run.length));
  const longest = Math.max(3, ...runs);
  const fence = '`'.repeat(Math.min(longest + 1, 12));
  return `${fence}${language}\n${text}\n${fence}`;
}

function contentSummary(parts, label) {
  if (!Array.isArray(parts)) return '';
  const counts = {};
  for (const part of parts) {
    if (part && typeof part.type === 'string') counts[part.type] = (counts[part.type] || 0) + 1;
  }
  const labels = Object.entries(counts).map(([type, count]) => `${type}×${count}`);
  return labels.join(label('、', ', '));
}

function renderToolCall(name, args, label) {
  const raw = typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2);
  const clipped = clip(raw, MAX_TOOL_ARGUMENTS);
  return `**${label('工具调用', 'Tool call')} \`${name || 'unknown'}\`**\n\n${fenceFor(clipped.text + (clipped.clipped ? '\n' + label('…（参数已截断）', '… (arguments truncated)') : ''), 'json')}`;
}

function renderToolResult(name, result, toolCallId, label) {
  const message = result?.message || {};
  const isError = result?.isError === true || message.isError === true;
  const text = messageText(message) || eventText(result);
  const reason = result?.error || message?.error || (typeof result?.content === 'string' ? result.content : '');
  const body = text || (typeof reason === 'string' ? reason : '') || contentSummary(message.content, label) || label('（无文本输出）', '(no text output)');
  const clipped = clip(body, MAX_TOOL_OUTPUT);
  const heading = `**${label('工具结果', 'Tool result')} \`${name || toolCallId || 'unknown'}\`**${label('（',' (')}${isError ? label('错误','error') : label('正常','ok')}${label('）',')')}`;
  return `${heading}\n\n${fenceFor(clipped.text + (clipped.clipped ? '\n' + label('…（结果已截断，完整内容见 JSONL 导出）', '… (result truncated; see the JSONL export for full output)') : ''), 'text')}`;
}

/**
 * Render a readable trajectory Markdown document from canonical session JSONL.
 * The export is bounded: long reasoning/tool payloads are clipped with a note, and
 * the JSONL format remains the lossless option.
 * @param {string} text - canonical JSONL text.
 * @param {{sessionId?: string, file?: string, exportedAt?: string, locale?: string}} meta - provenance shown in the header.
 * @returns {{markdown: string, stats: object}}
 */
function renderTrajectoryMarkdown(text, meta = {}) {
  const label = (zh, en) => meta.locale === 'en' ? en : zh;
  const {header, events, invalid} = parseEvents(text);
  const stats = {events: events.length, invalid, turns: 0, steps: 0, toolCalls: 0, toolResults: 0, toolErrors: 0, userMessages: 0, assistantMessages: 0};
  const lines = [];
  const callNames = new Map();
  const renderedCalls = new Set();
  const title = events.find(event => event.type === 'session/title' && typeof event.data?.title === 'string')?.data.title;
  const model = events.find(event => event.type === 'request/header')?.data?.header?.config;

  lines.push(label('# ChipGO 会话轨迹', '# ChipGO Trajectory'));
  lines.push('');
  lines.push(`- Session: \`${meta.sessionId || header?.id || 'unknown'}\``);
  if (title) lines.push(`- ${label('标题', 'Title')}: ${title}`);
  if (header?.cwd) lines.push(`- ${label('工作目录', 'Working directory')}: \`${header.cwd}\``);
  if (header?.createdAt) lines.push(`- ${label('创建时间', 'Created at')}: ${new Date(header.createdAt).toISOString()}`);
  if (model?.provider || model?.model) lines.push(`- ${label('模型', 'Model')}: ${[model.provider, model.model].filter(Boolean).join(' / ')}`);
  lines.push(`- ${label('导出时间', 'Exported at')}: ${meta.exportedAt || new Date().toISOString()}`);
  if (meta.file) lines.push(`- ${label('来源日志', 'Source log')}: \`${path.basename(meta.file)}\``);
  lines.push(label('- 说明: 工具输出/思考过程超长时会截断；需要完整数据请选择 JSONL 导出。', 'Long tool output and reasoning are truncated. Export JSONL for the full session.'));
  lines.push('');
  lines.push(label('> 轨迹来自会话事件记录。验收结论请参阅对应运行的独立验证报告。', '> This trajectory comes from recorded session events. Refer to the independent verification report for the run’s acceptance results.'));

  const counters = {events: 0};
  const emit = (markdown, event) => {
    if (event) {
      counters.events += 1;
      if (event.type === 'turn/start') stats.turns += 1;
      if (event.type === 'step/start') stats.steps += 1;
      if (event.type === 'user/message') stats.userMessages += 1;
      if (event.type === 'assistant/message') stats.assistantMessages += 1;
    }
    lines.push('');
    lines.push(markdown);
  };

  for (const event of events) {
    const data = event.data || {};
    switch (event.type) {
      case 'turn/start':
        emit(label(`## 第 ${data.turn ?? stats.turns + 1} 轮`, `## Turn ${data.turn ?? stats.turns + 1}`), event);
        break;
      case 'user/message': {
        const userText = eventText(data);
        if (!userText) break;
        emit(`### 👤 ${label('用户', 'User')}${data.step ? ` · step ${data.step}` : ''}\n\n${userText}`, event);
        break;
      }
      case 'assistant/message': {
        const message = data.message || {};
        const parts = Array.isArray(message.content) ? message.content : [];
        const texts = parts.filter(part => part?.type === 'text' && part.text).map(part => part.text);
        const reasoning = parts.filter(part => part?.type === 'reasoning' && part.text).map(part => part.text).join('\n\n');
        const toolCalls = parts.filter(part => part?.type === 'tool-call');
        if (texts.length || reasoning || toolCalls.length || parts.length) {
          const heading = `### 🤖 ${label('助手', 'Assistant')}${data.step ? ` · step ${data.step}` : ''}`;
          let block = heading;
          if (reasoning) {
            const clipped = clip(reasoning, MAX_REASONING_TEXT);
            block += `\n\n<details><summary>${label('思考过程', 'Reasoning')}</summary>\n\n${clipped.text}${clipped.clipped ? '\n\n' + label('…（思考已截断）', '… (reasoning truncated)') : ''}\n\n</details>`;
          }
          if (texts.length) {
            const clipped = clip(texts.join('\n\n'), MAX_ASSISTANT_TEXT);
            block += `\n\n${clipped.text}${clipped.clipped ? '\n\n' + label('…（回复已截断）', '… (reply truncated)') : ''}`;
          }
          emit(block, event);
        }
        for (const call of toolCalls) {
          const callId = call.id || `call-${stats.toolCalls + 1}`;
          if (renderedCalls.has(callId)) continue;
          renderedCalls.add(callId);
          callNames.set(callId, call.name || 'unknown');
          stats.toolCalls += 1;
          emit(renderToolCall(call.name, call.arguments, label), null);
        }
        break;
      }
      case 'tool/call': {
        const callId = data.callId || data.id;
        if (callId && renderedCalls.has(callId)) break;
        if (callId) renderedCalls.add(callId);
        callNames.set(callId || `call-${stats.toolCalls + 1}`, data.name || 'unknown');
        stats.toolCalls += 1;
        emit(renderToolCall(data.name, data.arguments, label), null);
        break;
      }
      case 'tool/result': {
        stats.toolResults += 1;
        const callId = data.toolCallId || data.callId || data.message?.toolCallId || data.message?.source?.callId;
        const name = callNames.get(callId) || data.name || data.message?.name || null;
        const failed = data.isError === true || data.message?.isError === true;
        if (failed) stats.toolErrors += 1;
        emit(renderToolResult(name, data, callId, label), null);
        break;
      }
      case 'command/run': {
        const command = data.args || data.name || '';
        emit(`> ${label('执行命令', 'Command')}: ${typeof command === 'string' ? command.slice(0, 1200) : JSON.stringify(command).slice(0, 1200)}`, null);
        break;
      }
      case 'goal/change': {
        if (data.kind === 'goal/change' && data.operation === 'create') emit(label('> 目标已创建', '> Goal created'), null);
        else emit(label(`> 目标${data.operation || '更新'}`, `> Goal: ${data.operation || 'updated'}`), null);
        break;
      }
      case 'todo/write': {
        const todos = Array.isArray(data.todos) ? data.todos : [];
        if (todos.length) {
          const rows = todos.map(todo => `- [${todo.status === 'completed' ? 'x' : ' '}] ${todo.content || ''}`).join('\n');
          emit(`**${label('任务清单', 'Task list')}**\n\n${rows}`, null);
        }
        break;
      }
      case 'deliverables/presented': {
        const files = Array.isArray(data.files) ? data.files : [];
        if (files.length) {
          const rows = files.map(file => `- \`${file.path || file.name || ''}\`${file.description ? ` — ${file.description}` : ''}`).join('\n');
          emit(`**${label('交付文件', 'Deliverables')}**\n\n${rows}`, null);
        }
        break;
      }
      case 'session/title':
        break;
      default:
        break;
    }
  }

  if (!stats.userMessages && !stats.assistantMessages && !stats.toolCalls) {
    lines.push('');
    lines.push(label('_该会话日志中没有可导出的对话/工具事件（可能是空会话）。_', '_This session contains no conversation or tool events to export._'));
  }
  stats.events = counters.events;
  lines.push('');
  lines.push('---');
  lines.push(label(`统计: ${stats.turns} 轮 / ${stats.steps} 步 / ${stats.toolCalls} 次工具调用 / ${stats.toolResults} 个结果 / ${stats.toolErrors} 个工具错误 / ${stats.invalid} 行无法解析`,
    `Totals: ${stats.turns} turns / ${stats.steps} steps / ${stats.toolCalls} tool calls / ${stats.toolResults} results / ${stats.toolErrors} tool errors / ${stats.invalid} unreadable lines`));
  lines.push('');
  return {markdown: lines.join('\n'), stats};
}

module.exports = {
  LOG_FILE_PATTERN,
  findSessionLogFile,
  readSessionLog,
  parseEvents,
  sessionTitle,
  suggestedExportName,
  renderTrajectoryMarkdown,
};
