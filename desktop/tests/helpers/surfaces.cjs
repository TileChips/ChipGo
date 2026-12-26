const {expect} = require('@playwright/test');
const connect = require('./native-api.cjs');

async function expectProductTitle(page, locale) {
  expect(['zh', 'en']).toContain(locale);
  await expect(page.locator('html')).toHaveAttribute('lang', new RegExp('^' + locale + '(?:-|$)', 'i'));
  await expect(page).toHaveTitle(locale === 'zh' ? 'ChipGO（芯片设计工作台）' : 'ChipGO (Chip Design Workbench)');
}

async function home(page) {
  await expect(page.locator('[data-phase=hero] [contenteditable=true][role=textbox]').first())
    .toBeVisible({timeout:120000});
  await expect(page.locator('#eda-boot-overlay')).toHaveCount(0,{timeout:30000});
  await expect(page.locator('[data-eda-workbench]')).toHaveCount(0);
}

async function openWorkbench(page, profile) {
  await home(page);
  const api = await connect(profile);
  try {
    await api.native('navigate',{panel:'workbench'});
    await expect(page.locator('[data-eda-workbench]')).toHaveAttribute('data-eda-workbench-status','ready',{timeout:60000});
  } finally {
    api.close();
  }
}

module.exports = {home,openWorkbench,expectProductTitle};
