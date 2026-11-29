const COPY_TOOLTIP_STEP = '[data-chat-flow-kind="assistant-step"]';
const COPY_TOOLTIP_BUTTON = `[data-chat-flow] ${COPY_TOOLTIP_STEP} .md-code-block [data-code-block-banner] button[type="button"][aria-label]:not([aria-pressed])`;

export function attachCopyTooltip(view) {
  const { document } = view;
  let active;

  function close() {
    if (!active) return;
    const { button, pointerType, observer } = active;
    active = undefined;
    observer.disconnect();
    if (!button.isConnected) return;

    // React derives onPointerLeave from bubbling pointerout, not pointerleave.
    const options = { bubbles: true, relatedTarget: button.parentElement };
    button.dispatchEvent(typeof view.PointerEvent === 'function'
      ? new view.PointerEvent('pointerout', { ...options, pointerType })
      : new view.MouseEvent('mouseout', options));
  }

  function onEnter(event) {
    if (event.isTrusted === false) return;
    const button = event.target?.closest?.(COPY_TOOLTIP_BUTTON);
    if (active && active.button === button) {
      if (event.pointerType) active.pointerType = event.pointerType;
      return;
    }
    close();
    if (!button?.isConnected) return;

    const observer = new view.MutationObserver(() => {
      if (active?.observer === observer) close();
    });
    observer.observe(button.closest(COPY_TOOLTIP_STEP), {
      attributes: true,
      attributeFilter: ['hidden', 'data-chat-motion', 'data-turn-process-hidden'],
    });
    active = { button, observer, pointerType: event.pointerType || 'mouse' };
  }

  function onScroll(event) {
    if (event.isTrusted === false || !active) return;
    const { target } = event;
    if (target === view || target === document || target?.contains?.(active.button)) close();
  }

  function onBlur(event) {
    if (event.isTrusted !== false) close();
  }

  function onVisibilityChange(event) {
    if (event.isTrusted !== false && document.hidden === true) close();
  }

  function onKeyDown(event) {
    if (event.isTrusted !== false && event.key === 'Escape') close();
  }

  const listeners = [
    [document, 'pointerover', onEnter, true],
    [document, 'focusin', onEnter, true],
    [view, 'scroll', onScroll, true],
    [view, 'blur', onBlur, false],
    [document, 'visibilitychange', onVisibilityChange, false],
    [document, 'keydown', onKeyDown, true],
  ];
  for (const [target, type, handler, capture] of listeners) target.addEventListener(type, handler, capture);
  return () => {
    for (const [target, type, handler, capture] of listeners) target.removeEventListener(type, handler, capture);
    close();
  };
}
