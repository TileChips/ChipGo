module.exports = {
  ...require('./playwright.config.js'),
  testMatch: ['keyboard-navigation.spec.js', 'conversation-glass.spec.js'],
  grep: /keyboard/i,
};
