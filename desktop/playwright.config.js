module.exports = {
  testDir: './tests',
  testMatch: '**/*.spec.js',
  // These suites require a provisioned backend or retained evidence.
  testIgnore: ['**/backend-reference-api.spec.js', '**/flow-profiles.spec.js'],
  timeout: 90000,
  workers: 1,
  reporter: 'list',
  outputDir: '.runtime/test-results',
};
