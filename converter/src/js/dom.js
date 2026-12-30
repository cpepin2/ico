// Just enough DOM tooling: build a tree, then patch the page to match it.
// Patching keeps existing elements, so typing, focus and previews survive updates.

const dispatch = (event) => event.currentTarget.handlers?.[event.type]?.(event);

/**
 * Create an element. `on...` props are event handlers, and `live` holds a node
 * (a player, a canvas) that is put in once and never rebuilt.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'live') node.live = value;
    else if (name.startsWith('on')) {
      (node.handlers ??= {})[name.slice(2)] = value;
      node.addEventListener(name.slice(2), dispatch);
    } else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

function mount(node) {
  if (node.live) node.append(node.live);
  for (const child of node.children ?? []) if (child !== node.live) mount(child);
}

function sync(have, want) {
  if (have.nodeType !== Node.ELEMENT_NODE) {
    if (have.data !== want.data) have.data = want.data;
    return;
  }
  for (const { name } of [...have.attributes]) if (!want.hasAttribute(name)) have.removeAttribute(name);
  for (const { name, value } of want.attributes) if (have.getAttribute(name) !== value) have.setAttribute(name, value);
  for (const type of Object.keys(want.handlers ?? {})) if (!have.handlers?.[type]) have.addEventListener(type, dispatch);
  have.handlers = want.handlers;
  if (have.localName === 'input') {
    if (have.checked !== want.checked) have.checked = want.checked;
    if (have !== document.activeElement && have.value !== want.value) have.value = want.value;
  }
  if (!want.live) patch(have, [...want.childNodes]);
}

/** Make the children of `parent` match `wanted`. Elements are matched by id. */
export function patch(parent, wanted) {
  const byId = new Map([...parent.childNodes].filter((node) => node.id).map((node) => [node.id, node]));
  let cursor = parent.firstChild;
  for (const want of wanted) {
    const have = want.id ? byId.get(want.id) : (cursor && !cursor.id ? cursor : null);
    if (have?.nodeName === want.nodeName) {
      if (have === cursor) cursor = cursor.nextSibling;
      else parent.insertBefore(have, cursor);
      sync(have, want);
    } else {
      parent.insertBefore(want, cursor);
      mount(want);
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}
