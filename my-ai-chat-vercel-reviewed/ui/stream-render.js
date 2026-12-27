/** Replaces only what changed, so finished blocks keep their DOM nodes (and any text selected in them). */
export function patchHtml(element, html) {
  const template = element.ownerDocument.createElement('template');
  template.innerHTML = html;
  const next = [...template.content.childNodes];
  let index = 0;
  while (index < next.length && element.childNodes[index]?.isEqualNode(next[index])) index++;
  while (element.childNodes.length > index) element.lastChild.remove();
  element.append(...next.slice(index));
}

/** Coalesces stream events into one paint per frame, and backs off when a paint is slow (long replies, slow phones). */
export function createStreamRenderer(paint, {
  requestFrame = callback => (globalThis.window?.requestAnimationFrame
    ? window.requestAnimationFrame(callback) : setTimeout(callback, 16)),
  now = () => performance.now(),
} = {}) {
  let pending = null, scheduled = false, notBefore = 0;
  const tick = () => {
    if (!pending) { scheduled = false; return; }
    if (now() < notBefore) { requestFrame(tick); return; }
    scheduled = false;
    const args = pending; pending = null;
    const started = now();
    paint(...args);
    const finished = now();
    // Spend at most about a third of the main thread on Markdown.
    notBefore = finished + (finished - started) * 2;
  };
  return {
    schedule(...args) {
      pending = args;
      if (!scheduled) { scheduled = true; requestFrame(tick); }
    },
    cancel() { pending = null; },
  };
}
