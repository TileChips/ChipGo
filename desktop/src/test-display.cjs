// Only used for isolated macOS UI tests. Never fall back to the user's primary display.
const placements = new WeakMap();

function showSecondary(window, screen) {
  if (placements.has(window)) return placements.get(window)();
  const place = () => {
    const primary = screen.getPrimaryDisplay();
    const display = screen.getAllDisplays().find(candidate => candidate.id !== primary.id);
    const [width, height] = window.getSize();
    if (!display) {
      // Preserve capture in single-monitor CI without displaying or focusing the window.
      window.setOpacity(0);
      if (!window.isVisible()) window.showInactive();
      return;
    }
    const area = display.workArea;
    // Let an oversized test viewport extend away from the primary display.
    // Hiding a wide window stops the compositor and can hang capturePage().
    const spare = area.width - width;
    const offset = spare >= 0 ? Math.floor(spare / 2) : area.x < primary.bounds.x ? spare : 0;
    window.setPosition(area.x + offset, area.y + Math.max(0, Math.floor((area.height - height) / 2)));
    const bounds = window.getBounds();
    const intersects = screen.getAllDisplays().some(({id, bounds: b}) =>
      id !== display.id && bounds.x < b.x + b.width && bounds.x + bounds.width > b.x &&
      bounds.y < b.y + b.height && bounds.y + bounds.height > b.y);
    window.setOpacity(intersects ? 0 : 1);
    if (!window.isVisible()) window.showInactive();
  };
  window.setFocusable(false);
  window.setIgnoreMouseEvents(true);
  window.on('resize', place);
  const events = ['display-added', 'display-removed', 'display-metrics-changed'];
  for (const event of events) screen.on(event, place);
  window.once('closed', () => {
    for (const event of events) screen.off(event, place);
    placements.delete(window);
  });
  placements.set(window, place);
  place();
}

module.exports = {showSecondary};
