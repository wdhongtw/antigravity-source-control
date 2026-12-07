/**
 * @fileoverview Shared theme-adaptive 16x16 SVG icon registry for Source Control.
 *
 * Every icon uses `currentColor` so inline `<svg>` elements automatically inherit
 * parent CSS color tokens across dark/light themes and hover/disabled/danger states.
 */
(() => {
  const ICON_PATHS = Object.freeze({
    'chevron-right': '<path d="M6 3.75 10.25 8 6 12.25"/>',
    'chevron-down': '<path d="M3.75 6 8 10.25 12.25 6"/>',
    'arrow-up': '<path d="M8 12.5v-9M4.25 7.25 8 3.5l3.75 3.75"/>',
    'arrow-down': '<path d="M8 3.5v9M4.25 8.75 8 12.5l3.75-3.75"/>',
    'expand-all': '<path d="M4.5 6.25 8 2.75l3.5 3.5M4.5 9.75 8 13.25l3.5-3.5"/>',
    'collapse-all': '<path d="M4.5 3.25 8 6.75l3.5-3.5M4.5 12.75 8 9.25l3.5 3.5"/>',
    plus: '<path d="M8 3.25v9.5M3.25 8h9.5"/>',
    minus: '<path d="M3.25 8h9.5"/>',
    x: '<path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75"/>',
    undo: '<path d="M5.25 3.25 2.5 6l2.75 2.75"/><path d="M2.5 6h6.75a3.75 3.75 0 1 1 0 7.5H6"/>',
    'open-file': '<path d="M9.5 2.75h3.75V6.5M13.25 2.75 7.5 8.5"/><path d="M12.25 9.25v3a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1h3"/>',
    copy: '<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.25"/><path d="M10.5 5.5V3.75a1 1 0 0 0-1-1H3.75a1 1 0 0 0-1 1V9.5a1 1 0 0 0 1 1H5.5"/>',
    clipboard: '<path d="M6 2.75h4a.75.75 0 0 1 .75.75v1a.75.75 0 0 1-.75.75H6a.75.75 0 0 1-.75-.75v-1A.75.75 0 0 1 6 2.75Z"/><path d="M5.25 3.75H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1.25"/>',
    link: '<path d="M6.5 9.5 9.5 6.5"/><path d="M5.75 7.25 4.25 8.75a2.475 2.475 0 0 0 3.5 3.5l1.5-1.5"/><path d="M10.25 8.75 11.75 7.25a2.475 2.475 0 0 0-3.5-3.5l-1.5 1.5"/>',
    comment: '<path d="M3 3.25h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.25L3.25 13.5V11.25H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"/>',
    pencil: '<path d="M10.8 2.95a1.25 1.25 0 0 1 1.77 0l.48.48a1.25 1.25 0 0 1 0 1.77L6.1 12.15 3 13l.85-3.1 6.95-6.95Z"/><path d="m9.5 4.25 2.25 2.25"/>',
    send: '<path d="M13.5 2.5 7.25 8.75"/><path d="M13.5 2.5 9.5 13.5 7.25 8.75 2.5 6.5 13.5 2.5Z"/>',
    trash: '<path d="M2.75 4.25h10.5M6 4.25V3a.75.75 0 0 1 .75-.75h2.5A.75.75 0 0 1 10 3v1.25"/><path d="M4.25 4.25 4.9 12.8a1 1 0 0 0 1 .95h4.2a1 1 0 0 0 1-.95l.65-8.55"/><path d="M6.75 7v4M9.25 7v4"/>',
    layers: '<path d="M8 2.25 2.25 5.25 8 8.25l5.75-3L8 2.25Z"/><path d="M2.25 8.25 8 11.25l5.75-3"/><path d="M2.25 11.25 8 14.25l5.75-3"/>',
    'circle-dot': '<circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.75" fill="currentColor" stroke="none"/>',
    'shield-check': '<path d="M8 1.75 2.75 4v4c0 3.45 2.2 5.95 5.25 6.75 3.05-.8 5.25-3.3 5.25-6.75V4L8 1.75Z"/><path d="M5.5 8.1l1.7 1.7 3.5-3.6"/>',
    'git-branch': '<circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="6.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 8.1c0 2-2.2 2.9-7 2.9"/>',
    'alert-triangle': '<path d="M8 2.2 14 13H2L8 2.2Z"/><path d="M8 6.2v3.2"/><circle cx="8" cy="11.2" r="0.75" fill="currentColor" stroke="none"/>',
  });

  function svg(name, opts = {}) {
    const inner = ICON_PATHS[name];
    if (!inner) return '';
    const size = Number(opts.size) || 14;
    const strokeWidth = opts.strokeWidth ?? 1.4;
    const cls = opts.className ? `sc-icon ${opts.className}` : 'sc-icon';
    return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  function hydrateIcons(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const nodes = root.querySelectorAll('[data-icon]');
    for (const el of nodes) {
      const name = el.dataset.icon;
      if (!name || !ICON_PATHS[name]) continue;
      const size = Number(el.dataset.size) || 14;
      const className = el.dataset.iconClass || '';
      el.innerHTML = svg(name, { size, className });
    }
  }

  window.SCIcons = Object.freeze({
    ICON_PATHS,
    svg,
    hydrateIcons,
  });
})();
