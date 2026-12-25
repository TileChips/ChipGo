import stylelint from 'stylelint';

const ruleName = 'chipgo/design-tokens';
const messages = stylelint.utils.ruleMessages(ruleName, {
  color: 'Use a color token or derive a color from token channels',
  radius: 'Use a radius token, 0, or 999px for a pill',
  weight: 'Use font weight 400, 500, or 600',
});

const rule = (enabled) => (root, result) => {
  if (!enabled) return;
  const report = (node, message) => stylelint.utils.report({ruleName, result, node, message});
  root.walkDecls(node => {
    if (node.prop.startsWith('--')) return;
    const value = node.value.replace(/url\([^)]*\)/gi, '');
    const radius = /^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/;
    if (/#(?:[\da-f]{3,8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*[+-]?(?:\d|\.\d)|\bcolor\(\s*[\w-]+\s+[+-]?(?:\d|\.\d)/i.test(value)) {
      report(node, messages.color);
    }
    if (radius.test(node.prop) && /(?:^|[^\w.-])(?!999px\b)\d+(?:\.\d+)?(?:(?:px|rem|em|vw|vh)\b|%)/i.test(value)) {
      report(node, messages.radius);
    }
    if (node.parent.name === 'font-face') return;
    if (node.prop === 'font-weight' && !/^(?:400|500|600|inherit|initial|unset|revert|var\(--[\w-]+\))$/.test(value)) {
      report(node, messages.weight);
    }
    if (node.prop === 'font' && /(?:^|\s)(?!(?:400|500|600)\b)(?:\d{3}|bold|bolder|lighter)(?:\s|$)/.test(value.split(/var\(--eda-type-/)[0])) {
      report(node, messages.weight);
    }
  });
};

rule.ruleName = ruleName;
rule.messages = messages;
export default stylelint.createPlugin(ruleName, rule);
