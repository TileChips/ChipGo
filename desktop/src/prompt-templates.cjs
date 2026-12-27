'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {writeJsonAtomic} = require('./profile.cjs');

const limits = {count:50, label:60, prompt:32000};
const valid = row => typeof row?.label === 'string' && row.label.trim().length && row.label.length <= limits.label
  && !/[\u0000-\u001f\u007f]/.test(row.label)
  && typeof row.prompt === 'string' && row.prompt.trim().length && row.prompt.length <= limits.prompt
  && !row.prompt.includes('\0');

// Keep private prompt text out of the general settings, logs and workspace files.
function promptTemplates(userData, change) {
  const file = path.join(userData, 'prompt-templates.json');
  let items = [];
  try {
    items = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!Array.isArray(items) || items.length > limits.count ||
        items.some(row => !valid(row) || !/^custom-[a-f0-9-]{36}$/.test(row.id)) ||
        new Set(items.map(row => row.id)).size !== items.length) return {ok:false, error:'read'};
  } catch (error) {
    if (error.code !== 'ENOENT') return {ok:false, error:'read'};
  }
  if (change !== undefined) {
    const index = items.findIndex(row => row.id === change?.id);
    if (change?.action === 'delete' && index >= 0) {
      items.splice(index,1);
    } else if (change?.action === 'save' && valid(change)) {
      if (change.id !== undefined && index < 0) return {ok:false, error:'missing'};
      if (index < 0 && items.length >= limits.count) return {ok:false, error:'limit'};
      const label = change.label.trim().normalize();
      if (items.some((row,i) => i !== index && row.label.toLowerCase() === label.toLowerCase()))
        return {ok:false, error:'duplicate'};
      const row = {id:change.id ?? 'custom-' + randomUUID(), label, prompt:change.prompt.replace(/\r\n?/g,'\n')};
      if (index >= 0) items[index] = row;
      else items.push(row);
    } else return {ok:false, error:'invalid'};
    try { writeJsonAtomic(file,items); }
    catch { return {ok:false, error:'write'}; }
  }
  return {ok:true, items, limits};
}

module.exports = {promptTemplates};
