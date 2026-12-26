// Runtime translator shared by non-React modules and the EDA workbench panels.
//
// The plugin registers the official locale translator at activation (`setEdaTranslator`),
// so every helper reads the *current* UI language at call time and a language switch
// re-renders the same components. Missing keys fall back to the caller's English default
// instead of leaking the raw key into the UI.
let translator = null;

/** Register the official locale translator bound to the plugin namespace. */
export function setEdaTranslator(fn) {
  translator = typeof fn === 'function' ? fn : null;
}

/**
 * Translate one EDA locale key.
 * @param {string} key - key inside the `eda` locale namespace.
 * @param {string} [fallback] - English text used when the dictionary has no value.
 */
export function tr(key, fallback = '') {
  try {
    if (translator !== null) {
      const value = translator(key);
      if (typeof value === 'string' && value !== '' && value !== key) return value;
    }
  } catch {
    // Locale service failures must never break rendering.
  }
  return fallback !== '' ? fallback : key;
}

/**
 * Localize one inline pair: Chinese for a zh UI, English for an en UI.
 * A tiny sentinel key in the dictionaries reports the active language, so the helper
 * follows the official locale switch without caching the decision.
 * @param {string} zh - Chinese copy.
 * @param {string} en - English copy.
 */
export function lz(zh, en) {
  return tr('__lang', '') === 'en' ? en : zh;
}
