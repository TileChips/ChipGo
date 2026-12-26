const {expect} = require('@playwright/test');

// Sample the pinned client's geometry synchronously, before the browser can
// paint. This catches new overrides without keeping a second copy of its CSS.
module.exports = async function expectConversationStyles(page, {chat = false} = {}) {
  const result = await page.evaluate(chat => {
    const sheet = [...document.querySelectorAll('style[data-plugin-css]')]
      .find(tag => tag.textContent.includes('.eda-hero-wafer')).sheet;
    const card = document.querySelector('[data-composer-card]');
    const body = card.closest('[data-conversation-content]');
    const props = (element, names) => {
      const css = getComputedStyle(element);
      return Object.fromEntries(names.map(key => [key, css.getPropertyValue(key)]));
    };
    const surface = ['border-radius','padding','border-width','box-sizing'];
    const capture = () => ({
      width: props(body, ['--dsh-chat-content-width','--dsh-composer-card-max-width','--dsh-composer-side-clearance']),
      card: props(card, [...surface,'max-width']),
      editor: props(card.querySelector('[contenteditable=true]'), ['padding','min-height']),
      add: props(card.querySelector('button[aria-haspopup=listbox]'), ['width','height','border-radius']),
      ...(chat && {
        user: props(body.querySelector('.Sixlwa_userStack'), ['max-width']),
        bubble: props(body.querySelector('[data-message-bubble]'), surface),
        replies: props(body.querySelector('.EvIC1a_column'), ['max-width','padding']),
        dock: props(body.querySelector('[data-composer-seat]'), ['position','padding','margin-inline','bottom']),
      }),
    });
    const current = capture();
    try {
      sheet.disabled = true;
      return {current, original:capture()};
    } finally {
      sheet.disabled = false;
    }
  }, chat);
  expect(result.current).toEqual(result.original);
};
