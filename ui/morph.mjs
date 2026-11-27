// Minimal keyed DOM morpher preserving element identity, scroll positions, and active inputs.

const KEY_ATTRS = ['data-morph-key', 'data-card-id', 'data-inspector-card', 'data-conv', 'id'];

function morphKeyOf(node) {
  if (!(node instanceof Element)) return null;
  for (const attr of KEY_ATTRS) {
    const val = node.getAttribute(attr);
    if (val) return `${node.tagName}:${attr}:${val}`;
  }
  return null;
}

function syncAttributes(from, to) {
  for (const attr of [...from.attributes]) {
    if (!to.hasAttribute(attr.name)) from.removeAttribute(attr.name);
  }
  for (const attr of [...to.attributes]) {
    if (from.getAttribute(attr.name) !== attr.value) {
      from.setAttribute(attr.name, attr.value);
    }
  }
}

function shouldFreezeNode(node) {
  const active = document.activeElement;
  if (!active) return false;
  return (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && node.contains(active);
}

export function morphNode(from, to) {
  if (!from || !to) return to;
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) {
    from.replaceWith(to);
    return to;
  }
  if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return from;
  }
  if (!(from instanceof Element) || !(to instanceof Element)) return from;

  if (shouldFreezeNode(from)) return from;
  syncAttributes(from, to);

  if (from.hasAttribute('data-morph-static')) return from;
  morphChildren(from, to);
  return from;
}

export function morphChildren(fromParent, toParent) {
  const keyedExisting = new Map();
  for (const child of [...fromParent.childNodes]) {
    const key = morphKeyOf(child);
    if (key) keyedExisting.set(key, child);
  }

  let cursor = fromParent.firstChild;
  for (const nextChild of [...toParent.childNodes]) {
    const nextKey = morphKeyOf(nextChild);
    let matched = null;

    if (nextKey && keyedExisting.has(nextKey)) {
      matched = keyedExisting.get(nextKey);
      keyedExisting.delete(nextKey);
    } else if (!nextKey && cursor && !morphKeyOf(cursor) && cursor.nodeName === nextChild.nodeName) {
      matched = cursor;
    }

    if (matched) {
      if (matched !== cursor) fromParent.insertBefore(matched, cursor);
      const updated = morphNode(matched, nextChild);
      cursor = updated.nextSibling;
    } else {
      const inserted = nextChild;
      fromParent.insertBefore(inserted, cursor);
    }
  }

  while (cursor) {
    const removeTarget = cursor;
    cursor = cursor.nextSibling;
    removeTarget.remove();
  }
}

export function patchElementHtml(element, html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const next = tpl.content.firstElementChild;
  if (!next) return element;
  return morphNode(element, next);
}
