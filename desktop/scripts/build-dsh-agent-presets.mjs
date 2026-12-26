import {readPinnedClient, replaceOne} from './build-dsh-keyboard.mjs';
import modeConfig from '../../plugins/dsh/agent/src/agent-modes.cjs';

function removeRegion(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  if (first < 0 || last < 0) throw Error(`Missing DSH preset adapter region: ${start}`);
  return source.slice(0, first) + source.slice(last);
}

// Normalized locale tables contain string literals or paragraphs joined by a delimiter.
function removeRetiredCopy(text) {
  const retired = modeConfig.retiredPresets.map(id => id[0].toUpperCase() + id.slice(1)).join('|');
  const keys = '(?:guide|preset)(?:' + retired + ')\\w+|creatorDraft|createPlugin\\w*';
  const literal = /"(?:[^"\\\n]|\\.)*"/.source;
  const paragraphs = String.raw`\[${literal}(?:, ${literal})*\]\.join\(${literal}\)`;
  return text.replace(new RegExp(`, "?(?:${keys})"?: (?:${literal}|${paragraphs})`, 'g'), '');
}

export function compileChipGOPresets(desktopDir) {
  const {bundle, output, licensed} = readPinnedClient(desktopDir, 'agent-preset-client');
  const keys = Object.fromEntries(Object.keys(modeConfig.modes).map(id =>
    [id, {name:`${id}.name`, description:`${id}.description`}]));
  const dictionary = locale => Object.fromEntries(Object.entries(modeConfig.modes).flatMap(([id, mode]) =>
    [[keys[id].name,mode[locale][0]], [keys[id].description,mode[locale][1]], [`${id}.usage`,mode.usage[locale]]]));

  const builtins = bundle.match(/const BUILT_IN_PRESET_KEYS = [^;]+;/)?.[0];
  if (!builtins) throw Error('Missing DSH built-in presets');
  let text = replaceOne(bundle, builtins, `const BUILT_IN_PRESET_KEYS = ${JSON.stringify({
    standard:{name:'presetStandardName',description:'presetStandardDescription'}, ...keys,
  })};`);
  text=replaceOne(text,'preset.name === void 0 && BUILT_IN_PRESET_KEYS[preset.id] !== void 0',
    'Object.hasOwn(BUILT_IN_PRESET_KEYS,preset.id)');
  for (const [locale, guide, oldIntro, intro] of [
    ['en','guideEn','Choose the agent’s tools and how it works. Use Standard mode for everyday tasks, or Creator mode to add capabilities to DSH.',
      'Choose the default agent mode for new conversations.'],
    ['zh','guideZh','选择 Agent 的工具和工作方式。日常任务用「标准模式」，扩展 DSH 的能力用「创造模式」。',
      '选择新会话默认使用的智能体模式。'],
  ]) {
    text = replaceOne(text, `...${guide},`, `...${guide}, ...${JSON.stringify(dictionary(locale))},`);
    text = replaceOne(text, JSON.stringify(oldIntro), JSON.stringify(intro));
  }
  const guides = Object.entries(keys).map(([id, key]) => [id,{
    name:key.name, intro:key.description, explanation:key.description, usage:`${id}.usage`,
  }]);
  const upstreamGuides = text.match(/const guides = .*?new Map\(\[\["standard".*?\]\);/)?.[0];
  if (!upstreamGuides) throw Error('Missing DSH preset guides');
  text = replaceOne(text, upstreamGuides,
    `const guides = new Map([["standard",{name:"presetStandardName",intro:"guideStandardIntro",explanation:"guideStandardExplanation",usage:"guideStandardUsage"}],...${JSON.stringify(guides)}]);`);
  text = removeRegion(text, 'scope.slots.inject("plugins.add.actions"', '\n    });');
  text = replaceOne(text, `const startCreatorDraft = () => {
					const listed = mainBlank()?.projectionValues?.agentPreset;
					if (typeof listed !== "string" || listed === "cordis") (mainBlankSeat() ?? unboundSeat).stage("cordis", true);
					scope.uiWorkspace.startSession(void 0, {
						clearPreviousDraft: false,
						agentPreset: "cordis"
					});
				};`, '');
  text = replaceOne(text, 'creatorDraft = startCreatorDraft;', '');
  text = replaceOne(text, '...creatorDraft === void 0 ? {} : { startCreatorDraft: creatorDraft },', '');
  text = replaceOne(text, 'let creatorDraft;', '');
  text = replaceOne(text, 'creatorDraft = void 0;', '');
  text = removeRegion(text, 'function CreatePluginMenuItem(', 'var ComposerPresetNotice_module_css_default');
  text = removeRegion(text, 'const creator = startCreatorDraft', 'return (0, react_jsx_runtime.jsxs)("section",');
  text = replaceOne(text, 'makeDefault, startCreatorDraft, close: closeSettings, useDeveloperTools, t',
    'makeDefault, useDeveloperTools, t');
  text = replaceOne(text, 'const entry = builtIn ? null : creatorButton;', '');
  text = replaceOne(text, 'if (rows.length === 0 && entry === null)', 'if (rows.length === 0)');
  text = replaceOne(text, '}) }), entry] }, String(builtIn));', '}) })] }, String(builtIn));');
  text = removeRetiredCopy(text);
  // Keep the template control beside the mode even before a workspace is selected.
  text = replaceOne(text, 'inject: seatInjected', 'children: {"chipgo.hero.promptTemplates": {kind:"single", scope:"session-maybe"}}, inject: seatInjected');
  text = replaceOne(text, 'function AgentPresetSeat({ sessionId,', 'function AgentPresetSeat({ renderSlot, sessionId,');
  text=replaceOne(text,'function PresetPicker({ state,','function PresetPicker({ renderSlot, state,');
  text=replaceOne(text,'(PresetPicker, { state, developerTools, select,','(PresetPicker, { renderSlot, state, developerTools, select,');
  text = replaceOne(text, '}), toast !== null &&', '}), renderSlot?.("chipgo.hero.promptTemplates", {styles:{...AgentPresetSeat_module_css_default,...PresetPicker_module_css_default}}), toast !== null &&');
  text = replaceOne(text, 'const option = options.find((entry) => entry.id === preset);',
    `const displayId = ${JSON.stringify(modeConfig.retiredPresets)}.includes(preset) ? "standard" : preset;
      const option = options.find((entry) => entry.id === displayId);`);
  return output(licensed(text));
}
