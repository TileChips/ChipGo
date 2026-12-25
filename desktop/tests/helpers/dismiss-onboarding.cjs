// Dismiss upstream first-use dialogs through their visible controls.
module.exports = async function dismissOnboarding(page) {
  const dialogs = page.locator('[role="dialog"]');
  const masks = page.locator('[role="presentation"] [class*="_mask_"]');
  await dialogs.first().waitFor({state:'visible',timeout:3000}).catch(()=>{});
  let quiet = 0;
  for(let i=0;i<24 && quiet<3;i++) {
    if(!await dialogs.count() && !await masks.count()) {
      quiet++;
      await page.waitForTimeout(300);
      continue;
    }
    quiet = 0;
    const proceed=dialogs.getByRole('button',{name:/^(继续|Continue)$/i});
    // The preload may dismiss this dialog between count and isEnabled/click.
    // Bound that race, then re-observe the actual DOM on the next iteration.
    if(await proceed.count() && await proceed.first().isEnabled({timeout:300}).catch(()=>false))await proceed.first().click({timeout:1000}).catch(()=>{});
    else await page.keyboard.press('Escape');
    // Upstream stacks a second dialog and animates the old mask out.
    await page.waitForTimeout(300);
  }
  await require('@playwright/test').expect(dialogs).toHaveCount(0);
  await require('@playwright/test').expect(masks).toHaveCount(0);
};
