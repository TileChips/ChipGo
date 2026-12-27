const base = require('./playwright.config.js');

module.exports = {...base, testMatch: base.testIgnore, testIgnore: []};
