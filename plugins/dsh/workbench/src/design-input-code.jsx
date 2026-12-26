import React, {useMemo} from 'react';
import {createCssVariablesTheme, createHighlighterCoreSync} from 'shiki/core';
import {createJavaScriptRegexEngine} from 'shiki/engine/javascript';
import verilog from '@shikijs/langs/verilog';
import systemVerilog from '@shikijs/langs/system-verilog';
import {lz} from './i18n.js';

const theme = createCssVariablesTheme({variablePrefix:'--eda-syntax-', fontStyle:false});
const foreground = 'var(--eda-syntax-foreground)';
let highlighter;

export function highlightDesignCode(text, fileName) {
  const lang = /\.svh?$/i.test(fileName) ? 'system-verilog' : /\.vh?$/i.test(fileName) ? 'verilog' : null;
  if (!lang || !text) return null;
  try {
    highlighter ??= createHighlighterCoreSync({langs:[verilog, systemVerilog], themes:[theme], engine:createJavaScriptRegexEngine()});
    return highlighter.codeToTokens(text, {lang, theme:theme.name, tokenizeMaxLineLength:4096, tokenizeTimeLimit:20}).tokens;
  } catch {
    return null;
  }
}

export function DesignInputCode({text, fileName, emptyLabel, focusable = true}) {
  const lines = useMemo(() => highlightDesignCode(text, fileName), [text, fileName]);
  return <pre className="eda-artifact-preview eda-input-code" data-eda-input-preview
    tabIndex={focusable ? 0 : undefined} role={focusable ? 'region' : undefined}
    aria-label={focusable ? lz('文件内容', 'File contents') : undefined}><code>{lines
    ? lines.map((line, index) => <React.Fragment key={index}>
      {index > 0 && '\n'}
      {line.map(({content, color, offset}) => color && color !== foreground
        ? <span key={offset} style={{color}}>{content}</span>
        : content)}
    </React.Fragment>)
    : text || emptyLabel}</code></pre>;
}
