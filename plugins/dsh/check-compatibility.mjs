import compatibility from './compatibility.json' with {type: 'json'};

// Read the running CLI's metadata, never a profile dependency or a shell setting.
export function checkCompatibility(load) {
  let version;
  try {
    version = load('@deepseek-ai/dsh/package.json').version;
  } catch (cause) {
    throw Error('Start ChipGO Community from an installed @deepseek-ai/dsh CLI', {cause});
  }
  if (version !== compatibility.dsh)
    throw Error(
      `ChipGO Community requires DSH ${compatibility.dsh}, found ${version}. Check the plugin release before upgrading.`,
    );
  return version;
}
