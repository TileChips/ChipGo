import React from 'react';
import {
  IconBraces, IconChip, IconFile, IconImage, IconLayers, IconLog, IconOverview,
  IconPackage, IconSettings, IconSpec, IconTerminal, IconTrend, IconWave,
} from './icons.jsx';

const fileTypes = [
  ['data', /\.(?:jsonl?|ndjson)$/i, IconBraces],
  ['log', /\.(?:log(?:\.txt)?|out|err)$/i, IconLog],
  ['rtl', /\.(?:svh?|vh?|vhd|vhdl|blif|edif)$/i, IconChip],
  ['timing', /\.(?:sdc|sdf|spef|sdc\.txt|lib|liberty|vcd|fst|fsdb)$/i, IconWave],
  ['layout', /\.(?:gds(?:ii)?|oas(?:is)?|def|lef|odb|drc|lyrdb)$/i, IconLayers],
  ['report', /\.(?:rpt(?:\.txt)?|report)$/i, IconTrend],
  ['table', /\.(?:csv|tsv|xlsx?)$/i, IconOverview],
  ['script', /(?:^(?:makefile|gnumakefile|dockerfile)$|\.(?:tcl|py|sh|bash|ps1|bat|cmd|mk|js|mjs|cjs|ts|pl|rb|sed|awk)$)/i, IconTerminal],
  ['config', /\.(?:ya?ml|toml|ini|cfg|conf|f)$/i, IconSettings],
  ['image', /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/i, IconImage],
  ['pdf', /\.pdf$/i, IconSpec],
  ['document', /\.(?:md|markdown|txt|rst|docx?)$/i, IconSpec],
  ['archive', /\.(?:zip|tar|tgz|gz|7z|bz2|xz|zst)$/i, IconPackage],
];

export function FileTypeIcon({name}) {
  const match = fileTypes.find(([, pattern]) => pattern.test(name));
  const Icon = match?.[2] ?? IconFile;
  return <Icon size={15} data-file-type={match?.[0] ?? 'file'}/>;
}
