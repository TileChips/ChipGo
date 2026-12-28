const {expect} = require('@playwright/test');

// The native call can return while the old rail is fading, before the grid
// starts moving. Observe the transition itself and include its endpoints even
// when the last animation frame is delivered after transitionend.
module.exports = async function sampleSidebarMotion(page, change, side) {
  const frame = page.locator('.pI_x6G_frame');
  await expect(page.locator('.hHd-Xa_fading')).toHaveCount(0);
  await expect(frame).not.toHaveAttribute('data-eda-frame-resizing', '');
  await frame.evaluate((frame, side) => {
    const left = frame.querySelector('.pI_x6G_sidebarCol');
    const center = frame.querySelector('.pI_x6G_centerCol');
    const right = frame.querySelector('[data-rightbar-col]');
    const body = [...center.querySelectorAll('[data-conversation-scroll], .eda-wb-scroll')].find(node => node.clientWidth);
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
      // Resizing the window can first collapse the opposite rail. Both
      // animations use the same grid property, even when one cancels the other.
      const track = () => frame.style.getPropertyValue('--cm-' + side + '-track');
      const initial = track();
      const samples = [sample()], checkpoints = [];
      let raf, duration, transition;
      const isGrid = event => transition && event.target === frame && event.animation === transition;
      // Read the browser's actual grid interpolation before its first paint.
      // A software compositor may coalesce several of these times into one
      // frame. Never include these layout probes in real frame measurements.
      const probe = new MutationObserver(() => {
        if (track() === initial) return;
        // A zoom resize can replace the target before transitionrun. Only
        // measure the animation that actually starts painting the track.
        const next = frame.getAnimations().find(a => a.transitionProperty === 'grid-template-columns');
        if (!next || next === transition) return;
        transition = next;
        checkpoints.length = 0;
        const time = transition.currentTime;
        duration = transition.effect.getComputedTiming().duration;
        try {
          for (const fraction of [.125, .25, .5, .75]) {
            transition.currentTime = duration * fraction;
            checkpoints.push(sample());
          }
        } finally {
          transition.currentTime = time;
        }
      });
      probe.observe(frame, {attributeFilter:['style']});
      const finish = elapsed => {
        clearTimeout(timeout);
        cancelAnimationFrame(raf);
        probe.disconnect();
        controller.abort();
        resolve({elapsed,samples,checkpoints,duration,ran:raf !== undefined});
      };
      const timeout = setTimeout(()=>finish(null), 5000);
      const read = () => {
        samples.push(sample());
        raf = requestAnimationFrame(read);
      };
      frame.addEventListener('transitionrun', event => {
        if (!isGrid(event) || raf !== undefined) return;
        probe.disconnect();
        read();
      }, options);
      frame.addEventListener('transitionend', event => {
        if (!isGrid(event)) return;
        samples.push(sample());
        finish(event.elapsedTime * 1000);
      }, options);
    });
  }, side);
  await change();
  const {elapsed,samples,checkpoints,duration,ran} = await page.evaluate(() => {
    const result = window.sidebarTransition;
    delete window.sidebarTransition;
    return result;
  });
  expect(ran, 'grid transition must start').toBe(true);
  expect(elapsed, 'grid transition must finish').not.toBeNull();
  expect(elapsed, 'the entire CSS duration must play').toBeCloseTo(duration, 1);
  await expect(frame).not.toHaveAttribute('data-eda-frame-resizing', '');
  const start = samples[0][side], end = samples.at(-1)[side];
  const progress = row => (row[side] - start) / (end - start);
  const widths = rows => rows.map(row => row[side]).join(', ');
  expect(checkpoints).toHaveLength(4);
  expect(checkpoints.every((row,i) => progress(row) > (i ? progress(checkpoints[i-1]) : 0) && progress(row) < 1),
    `${side} grid interpolation: ${start} → ${widths(checkpoints)} → ${end}`).toBe(true);
  expect(samples.some(row => row.resizing && Math.abs(row[side]-start) > .1 && Math.abs(end-row[side]) > .1 && progress(row) > 0 && progress(row) < 1),
    `${side} actual ${duration}ms transition: ${widths(samples)}`).toBe(true);
  return {samples,checkpoints,duration};
};
