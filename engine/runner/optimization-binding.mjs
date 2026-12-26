// Use the frozen stage bindings. A project cannot supply its own parameter rules.
import path from 'node:path';
import fs from 'node:fs';
import {confirmedFlow, flowStages, isBuiltinOrfs, stageParameters} from './flow-profiles.mjs';
import {canonical} from './task.mjs';
import {confined, digest} from './project.mjs';
import {validateImplementationPatch, taskParameterLocks} from './implementation-changes.mjs';

export function adapterRules(profile) {
  const rules = Object.create(null);
  if (!profile?.adapters || !profile.stages || profile.testOnly) return rules;
  for (const [key, rule] of Object.entries(stageParameters(profile))) {
    const {stage, adapter, type, min: minimum, max: maximum} = rule;
    rules[key] = {stage, adapter, type, minimum, maximum};
  }
  return rules;
}

export function supportsOptimization(profile) {
  return profile?.adapters
    ? Object.keys(adapterRules(profile)).length > 0
    : isBuiltinOrfs(profile?.id);
}

export function taskSupportsOptimization(session, task) {
  if (isBuiltinOrfs(task.definition?.flowProfile)) return true;
  if (!task.definition?.flowDigest) return false;
  try {
    return supportsOptimization(confirmedFlow(session.taskDir, task));
  } catch {
    return false;
  }
}

export function matchesExperiment(profile, before, after, changes) {
  if (!profile?.adapters) return true;
  const parameters = structuredClone(before?.adapterParameters ?? {});
  const rules = adapterRules(profile);
  for (const [key, value] of Object.entries(changes)) {
    if (!rules[key]) return false;
    const {adapter} = rules[key];
    if (!Object.hasOwn(parameters, adapter)) parameters[adapter] = {};
    parameters[adapter][key] = value;
  }
  return canonical({...before, adapterParameters: parameters}) === canonical(after);
}

export function parameterValue(config, name, rule) {
  return rule ? config?.adapterParameters?.[rule.adapter]?.[name] : config?.[name];
}

export function optimizationPatch(profile, config, changes, task) {
  const locks = taskParameterLocks(task);
  if (!profile?.adapters) return validateImplementationPatch(config, changes, {locks});
  const rules = adapterRules(profile);
  let boundary = flowStages.length;
  if (
    !changes ||
    typeof changes !== 'object' ||
    Array.isArray(changes) ||
    !Object.keys(changes).length
  )
    throw Error('Supply adapter parameters');
  for (const [key, value] of Object.entries(changes)) {
    const rule = rules[key];
    if (
      !rule ||
      Object.hasOwn(locks, key) ||
      !Number.isFinite(value) ||
      value < rule.minimum ||
      value > rule.maximum ||
      (rule.type === 'integer' && !Number.isSafeInteger(value))
    )
      throw Error('Unsupported or locked adapter parameter or value: ' + key);
    if (parameterValue(config, key, rule) === value)
      throw Error('Unchanged adapter parameter: ' + key);
    boundary = Math.min(boundary, flowStages.indexOf(rule.stage));
  }
  return {earliestStage: flowStages[boundary], latestAllowed: flowStages[boundary - 1] ?? null};
}

// Only a contiguous, intact producer prefix is reusable. Remote-only handoffs
// are checked again by the execution host before the adapter can restore them.
export function adapterCheckpoints(directory, profile, limit) {
  const choices = [];
  const end = flowStages.indexOf(limit);
  if (end < 0) return choices;
  const read = (root, file) => JSON.parse(fs.readFileSync(confined(root, file), 'utf8'));
  const sha = (file) => digest(confined(directory, file));
  try {
    const manifest = read(path.dirname(directory), 'manifest.json');
    if (!manifest.tool_identity || canonical(manifest.flowProfile) !== canonical(profile))
      return [];
    const lock = sha('input-lock.json');
    for (const [name, expected] of Object.entries(read(directory, 'input-lock.json')))
      if (sha('input/' + name) !== expected) return [];
    const receipts = {};
    for (const [index, stage] of flowStages.slice(0, end + 1).entries()) {
      const file = 'checkpoints/' + stage + '.json';
      const seal = read(directory, file);
      const execution = stage + '-execution.json';
      const report = read(directory, execution);
      receipts[stage] = sha(execution);
      if (
        seal.schema !== 2 ||
        seal.stage !== stage ||
        seal.completed !== index + 1 ||
        report.passed !== true ||
        report.stage !== stage ||
        seal.inputLock !== lock ||
        canonical(seal.toolIdentity) !== canonical(manifest.tool_identity) ||
        canonical(seal.completedReceipts) !== canonical(receipts)
      )
        break;
      if (
        Object.entries(seal.files).some(
          ([name, expected]) => !name.startsWith('steps/' + stage + '/') || sha(name) !== expected,
        )
      )
        break;
      if (
        Object.values(seal.artifacts).some((row) =>
          row.remoteOnly && profile.runtime === 'ssh' ? !row.sha256 : sha(row.path) !== row.sha256,
        )
      )
        break;
      choices.unshift({stage, completed: index + 1, sha256: sha(file)});
    }
  } catch {
    /* Missing or damaged handoff. Keep only the verified prefix. */
  }
  return choices;
}
