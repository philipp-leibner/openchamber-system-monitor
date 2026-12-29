// Compact Work Status section: expandable CPU and disk details, memory, busiest GPU and busiest disk I/O.
// It also owns the rail badge, because it is the frame most likely to be on screen.
import { mountButton, mountProgress, mountSpinner } from '@openchamber/sdk/ui';

import type { Messages } from '../i18n/messages.ts';
import { formatPercent } from '../frame/format.ts';
import { startFrame } from '../frame/host.ts';
import { BASE_CSS, element, installStyle, toneFor } from '../frame/ui.ts';
import { warningKey } from '../shared/stats.ts';
import { blockedText } from '../frame/blocked.ts';
import { lines, type Line, type Toggle } from './lines.ts';

installStyle(`${BASE_CSS}
html,body{background:transparent;overflow:auto;scrollbar-width:thin;scrollbar-color:var(--oc-border) transparent}
#root{display:grid;grid-template-columns:auto minmax(40px,1fr) auto;column-gap:8px;row-gap:4px;align-items:center;padding:2px 0 4px}
.line{display:contents}
.line .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px}
.line .name .label{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis}
.line button.name{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:0;display:flex;align-items:center;gap:5px;cursor:pointer;text-align:left}
.line button.name:hover{color:var(--oc-primaryText)}
.line button.name:focus-visible{outline:2px solid var(--oc-focus);outline-offset:2px;border-radius:2px}
.chevron{width:5px;height:5px;flex:none;border-right:1px solid currentColor;border-bottom:1px solid currentColor;transform:rotate(-45deg);transition:transform 120ms ease}
[aria-expanded="true"]>.chevron{transform:rotate(45deg)}
.details{grid-column:1/-1;display:grid;grid-template-columns:auto minmax(40px,1fr) auto;column-gap:8px;row-gap:4px;align-items:center;max-height:180px;overflow-y:auto;overscroll-behavior:contain;padding:2px 4px 2px 14px;scrollbar-width:thin;scrollbar-color:var(--oc-border) transparent}
.details .name{max-width:106px}
.line .pct{text-align:right;color:var(--oc-muted);min-width:34px}
.line .pct.warn{color:var(--oc-warning-text)}
.line .pct.critical{color:var(--oc-error-text)}
.line .na{grid-column:2/4;color:var(--oc-muted);font-style:italic;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.line .oc-sdk-progress-label{display:none}
.note,.tag{grid-column:1/-1}
.note{display:flex;align-items:center;gap:8px;color:var(--oc-muted);min-height:20px}
.tag{color:var(--oc-muted);font-size:11px}
`);

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing root');

const expanded: Record<Toggle, boolean> = { cpu: false, disk: false };

const drawRow = (line: Line, locale: string, name: HTMLElement): HTMLElement => {
  const node = element('div', 'line');
  name.append(element('span', 'label', line.name));
  if (line.title) name.title = line.title;
  node.append(name);
  if (line.missing || line.percent === null) {
    node.append(element('span', 'na', line.missing ?? ''));
    return node;
  }
  const slot = element('div');
  mountProgress(slot, { value: line.percent, tone: toneFor(line.level), label: line.name });
  node.append(slot, element('span', `pct${line.level ? ` ${line.level}` : ''}`, formatPercent(line.percent, locale)));
  return node;
};

const drawLine = (line: Line, locale: string, t: Messages): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const toggle = line.toggle;
  const details = line.details ?? [];
  let name: HTMLElement;
  let detailNode: HTMLElement | null = null;

  if (toggle && details.length > 0) {
    const button = element('button', 'name toggle');
    button.type = 'button';
    button.dataset.toggle = toggle;
    button.title = toggle === 'cpu' ? t.perCore : t.disks;
    button.setAttribute('aria-controls', `${toggle}-details`);
    button.setAttribute('aria-expanded', String(expanded[toggle]));
    button.append(element('span', 'chevron'));
    detailNode = element('div', 'details');
    detailNode.id = `${toggle}-details`;
    detailNode.hidden = !expanded[toggle];
    detailNode.setAttribute('role', 'group');
    detailNode.setAttribute('aria-label', toggle === 'cpu' ? t.perCore : t.disks);
    button.addEventListener('click', () => {
      expanded[toggle] = !expanded[toggle];
      button.setAttribute('aria-expanded', String(expanded[toggle]));
      if (detailNode) detailNode.hidden = !expanded[toggle];
    });
    name = button;
  } else {
    name = element('span', 'name');
  }

  fragment.append(drawRow(line, locale, name));
  if (toggle && details.length > 0 && detailNode) {
    for (const detail of details) detailNode.append(drawLine(detail, locale, t));
    fragment.append(detailNode);
  }
  return fragment;
};

let badgeKey: string | null = null;

const host = startFrame(({ state, t, locale, retry }) => {
  if (state.kind === 'loading') {
    const note = element('div', 'note');
    mountSpinner(note, { size: 'sm', label: t.measuring });
    root.replaceChildren(note);
    return;
  }
  if (state.kind === 'blocked') {
    const note = element('div', 'note');
    note.append(element('span', '', blockedText(state.reason, t).body));
    if (state.reason === 'failed') mountButton(note, { label: t.retry, size: 'xs', variant: 'ghost', onClick: retry });
    root.replaceChildren(note);
    return;
  }
  const { stats } = state;
  const focusedToggle = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.toggle : undefined;
  const scroll = {
    cpu: root.querySelector<HTMLElement>('#cpu-details')?.scrollTop ?? 0,
    disk: root.querySelector<HTMLElement>('#disk-details')?.scrollTop ?? 0,
    frame: document.scrollingElement?.scrollTop ?? 0,
  };
  const nodes: Node[] = lines(stats, t).map((line) => drawLine(line, locale, t));
  if (stats.environment.container) {
    const tag = element('div', 'tag', t.container);
    tag.title = t.containerHint;
    nodes.push(tag);
  }
  root.replaceChildren(...nodes);
  for (const toggle of ['cpu', 'disk'] as const) {
    const details = root.querySelector<HTMLElement>(`#${toggle}-details`);
    if (details) details.scrollTop = scroll[toggle];
  }
  if (focusedToggle) root.querySelector<HTMLElement>(`[data-toggle="${focusedToggle}"]`)?.focus({ preventScroll: true });
  window.scrollTo(0, scroll.frame);
}, {
  // The badge counts active warnings and changes only when they do, so opening
  // the panel (which clears it) does not bring it straight back.
  onStats: (stats, client) => {
    const key = warningKey(stats.warnings);
    if (key === badgeKey) return;
    badgeKey = key;
    void client.setBadge(stats.warnings.length > 0 ? stats.warnings.length : null).catch(() => undefined);
  },
});

// The Work Status panel sizes this frame to its content.
let reportedHeight = -1;
new ResizeObserver(() => {
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (height === reportedHeight) return;
  reportedHeight = height;
  void host.setHeight(height).catch(() => undefined);
}).observe(root);
