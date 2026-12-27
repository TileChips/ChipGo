const {expect} = require('@playwright/test');

// The native call can return while the old rail is fading, before the grid
// starts moving. Observe the transition itself and include its endpoints even
// when the last animation frame is delivered after transitionend.
module.exports = async function sampleSidebarMotion(page, change) {
  const frame = page.locator('.pI_x6G_frame');
  await expect(page.locator('.hHd-Xa_fading')).toHaveCount(0);
  await expect(frame).not.toHaveAttribute('data-eda-frame-resizing', '');
  await frame.evaluate(frame => {
    const left = frame.querySelector('.pI_x6G_sidebarCol');
    const center = frame.querySelector('.pI_x6G_centerCol');
    const right = frame.querySelector('[data-rightbar-col]');
    const body = center.querySelector('[data-conversation-scroll], .eda-wb-scroll');
    const sample = () => {
      const rail = left.getBoundingClientRect(), main = center.getBoundingClientRect(), dock = right.getBoundingClientRect();
      return {
        at:performance.now(), left:rail.width, right:dock.width,
        gap:dock.left-main.right, leftGap:main.left-rail.right,
        resizing:frame.hasAttribute('data-eda-frame-resizing'),
        contentWidth:body?.clientWidth, filter:getComputedStyle(left,'::before').backdropFilter,
      };
    };
    window.sidebarTransition = new Promise(resolve => {
      const controller = new AbortController();
      const options = {signal:controller.signal};
      const isGrid = event => event.target === frame && event.propertyName === 'grid-template-columns';
      const samples = [sample()];
      let raf;
      const finish = completed => {
        clearTimeout(timeout);
        cancelAnimationFrame(raf);
        controller.abort();
        resolve({completed,samples});
      };
      const timeout = setTimeout(()=>finish(false), 5000);
      const read = () => {
        samples.push(sample());
        raf = requestAnimationFrame(read);
      };
      frame.addEventListener('transitionrun', event => {
        if (isGrid(event) && raf === undefined) read();
      }, options);
      frame.addEventListener('transitionend', event => {
        if (!isGrid(event)) return;
        samples.push(sample());
        finish(true);
      }, options);
    });
  });
  await change();
  const {completed,samples} = await page.evaluate(() => {
    const result = window.sidebarTransition;
    delete window.sidebarTransition;
    return result;
  });
  expect(completed, 'grid transition must finish').toBe(true);
  await expect(frame).not.toHaveAttribute('data-eda-frame-resizing', '');
  return samples;
};
