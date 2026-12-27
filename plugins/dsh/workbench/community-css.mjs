import postcss from 'postcss';

// The web profile is user-owned. Keep ChipGO's custom properties on ancestors,
// but never override stock theme tokens, bare elements or private host classes.
export function communityCss(input) {
  const sheet = postcss.parse(input);
  sheet.walkRules((rule) => {
    if (rule.parent.name === 'keyframes') return;
    const local = rule.selectors.filter(
      (selector) =>
        /(?:\.(?:eda|chipgo)-|\[data-(?:eda|chipgo)-)/.test(selector) &&
        !/\.(?:dsh-[\w-]+__|[\w-]{6}_)[\w-]/.test(selector),
    );
    if (local.length) {
      rule.selectors = local;
    } else if (
      rule.selectors.every((selector) =>
        /^(?:html:root(?::lang\(\w+\))?|body(?:\[data-ds-dark-theme\])?)$/.test(selector),
      )
    ) {
      rule.walkDecls((declaration) => {
        if (!declaration.prop.startsWith('--eda-')) declaration.remove();
      });
    } else rule.remove();
  });
  sheet.walkAtRules((rule) => {
    if (
      rule.name === 'font-face' ||
      (rule.name === 'keyframes' && !/^(eda|chipgo)-/.test(rule.params))
    )
      rule.remove();
  });
  return sheet.toString();
}
