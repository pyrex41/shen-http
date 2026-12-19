// Lightweight safe DOM helper — uses textContent only, zero raw HTML injection.

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'className') {
        node.className = value;
      } else if (key === 'text') {
        node.textContent = String(value);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
        node.value = String(value);
      } else if (key === 'disabled' || key === 'selected' || key === 'checked') {
        node[key] = Boolean(value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function statusColorClass(status) {
  if (status >= 200 && status < 300) return 'text-emerald-700';
  if (status === 401 || status === 403) return 'text-rose-700';
  if (status >= 400 && status < 500) return 'text-amber-700';
  return 'text-rose-700';
}

export function statusLabel(status) {
  if (status === 200) return '200 OK';
  if (status === 201) return '201 Created';
  if (status === 400) return '400 Bad Request';
  if (status === 401) return '401 Unauthorized';
  if (status === 403) return '403 Forbidden';
  if (status === 404) return '404 Not Found';
  if (status === 409) return '409 Conflict';
  if (status === 422) return '422 Unprocessable';
  if (status === 429) return '429 Rate Limited';
  return String(status);
}
