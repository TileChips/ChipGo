const size = 'var\\(--eda-type-(?:11|12|13|14|16|20|24|tag|page|section|verdict|body|data|caption|metric)\\)';
const fontPrefix = '(?:[\\w-]+|var\\(--eda-weight-(?:label|heading)\\))';

module.exports = {
  plugins: ['./scripts/stylelint-eda-design-tokens.mjs'],
  rules: {
    'chipgo/design-tokens': true,
    'color-named': ['never', {ignoreProperties: [/^--/]}],
    'declaration-property-value-allowed-list': {
      'font-size': ['inherit', 'initial', 'unset', `/^${size}$/`],
      font: ['inherit', 'initial', 'unset', `/^(?:${fontPrefix}\\s+)*${size}(?:\\/[^\\s]+)?\\s+.+$/`],
    },
  },
};
