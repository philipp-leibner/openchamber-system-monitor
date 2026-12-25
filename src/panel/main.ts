// Rail panel: every value the service measures, with history and per-core bars.
import { mountBadge, mountBanner, mountSpinner } from '@openchamber/sdk/ui';

import { format, type Messages } from '../i18n/messages.ts';
import { blockedText } from '../frame/blocked.ts';
import { describeUnavailable, diskName, formatBytes, formatCelsius, formatCores, formatNumber, formatPercent, formatWatts } from '../frame/format.ts';
import { startFrame } from '../frame/host.ts';
import { readHistory, readProcesses } from '../frame/read-stats.ts';
import { startSidePoller } from '../frame/side-poller.ts';
import { sparkline, SPARKLINE_CSS } from '../frame/sparkline.ts';
import { BASE_CSS, createMeter, element, installStyle } from '../frame/ui.ts';
import {
  diskPercent,
  levelForPercent,
  LONG_HISTORY_INTERVAL_MS,
  LONG_HISTORY_POINTS,
  PROCESS_INTERVAL_MS,
  type CpuStats,
  type DiskStats,
  type GpuStats,
  type IoStats,
  type LongHistory,
  type MemoryStats,
  type NetworkStats,
  type ProcessStats,
  type Stats,
  type Unavailable,
  type Warning,
} from '../shared/stats.ts';

installStyle(`${BASE_CSS}${SPARKLINE_CSS}
html,body{background:var(--oc-bg);min-height:100%}
#root{display:flex;flex-direction:column;gap:18px;padding:14px 14px 20px;container-type:inline-size}
section{display:flex;flex-direction:column;gap:8px;min-width:0}
section+section{border-top:1px solid var(--oc-border);padding-top:14px}
h2{margin:0;font-size:12px;font-weight:600;display:flex;align-items:baseline;gap:8px;min-width:0}
h2 .sub{font-weight:400;color:var(--oc-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.caption{display:flex;justify-content:space-between;gap:8px;color:var(--oc-muted);font-size:11px}
.cores{display:grid;gap:2px;height:28px;align-items:end}
.core{background:color-mix(in srgb,var(--oc-primary) 22%,transparent);border-radius:2px 2px 0 0;height:100%;position:relative;overflow:hidden}
.core>i{position:absolute;left:0;right:0;bottom:0;background:var(--oc-primary)}
.rows{display:flex;flex-direction:column;gap:2px;font-size:11px}
.rows .meter-head{gap:8px}
.rows .title{color:var(--oc-muted)}
.core-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(58px,1fr));gap:3px}
.core-cell{position:relative;display:flex;justify-content:space-between;gap:4px;padding:1px 5px;border-radius:3px;overflow:hidden;font-size:10px;background:color-mix(in srgb,var(--oc-primary) 10%,transparent)}
.core-cell>i{position:absolute;inset:0 auto 0 0;background:color-mix(in srgb,var(--oc-primary) 45%,transparent)}
.core-cell>span{position:relative}
.core-cell>.muted{color:inherit;opacity:.75}
.device{display:flex;flex-direction:column;gap:6px}
.device+.device{margin-top:6px}
.top{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.center{display:flex;align-items:center;gap:8px;color:var(--oc-muted);padding:24px 0}
`);

const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing root');

const section = (title: string, sub: string | null = null): HTMLElement => {
  const node = element('section');
  const heading = element('h2', '', title);
  if (sub) heading.append(element('span', 'sub', sub));
  node.append(heading);
  return node;
};

const unavailableLine = (parent: HTMLElement, source: Unavailable, t: Messages) => {
  parent.append(element('div', 'unavailable', `${t.notAvailable}: ${describeUnavailable(source, t)}`));
};

const warningText = (warning: Warning, stats: Stats, t: Messages): string => {
  if (warning.kind === 'cpu') return t.warnCpu;
  if (warning.kind === 'gpu') return t.warnGpu;
  if (warning.kind === 'memory') return t.warnMemory;
  const disk = stats.disks.status === 'ok' ? stats.disks.items.find((item) => item.mount === warning.target) : undefined;
  return format(t.warnDisk, { target: disk ? diskName(disk, t) : warning.target ?? t.disk });
};

// Both arrive on their own, slower schedule; the next `/stats` render shows them.
let longHistory: LongHistory | Unavailable | null = null;
let processes: ProcessStats | Unavailable | null = null;

const processRows = (title: string, rows: { name: string; count: number; value: string }[]): HTMLElement => {
  const node = element('div', 'rows');
  node.append(element('div', 'title', title));
  for (const { name, count, value } of rows) {
    const row = element('div', 'meter-head');
    const label = element('span', 'meter-label', count > 1 ? `${name} ×${count}` : name);
    label.title = name;
    row.append(label, element('span', 'meter-value', value));
    node.append(row);
  }
  return node;
};

/** Above this many cores, numbered cells would push everything else off the panel. */
const MAX_CORE_CELLS = 64;

const coreCells = (perCore: number[], t: Messages, locale: string): HTMLElement => {
  const grid = element('div', 'core-grid');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', t.perCore);
  perCore.forEach((value, index) => {
    const cell = element('div', 'core-cell');
    const fill = element('i');
    fill.style.width = `${Math.round(value)}%`;
    cell.append(fill, element('span', 'muted', String(index + 1)), element('span', '', formatPercent(value, locale)));
    grid.append(cell);
  });
  return grid;
};

const cpuSection = (cpu: CpuStats | Unavailable, stats: Stats, t: Messages, locale: string): HTMLElement => {
  const node = section(t.cpu, cpu.status === 'ok' ? cpu.model : null);
  if (cpu.status !== 'ok') {
    unavailableLine(node, cpu, t);
    return node;
  }
  const sustained = stats.warnings.some((warning) => warning.kind === 'cpu');
  const coreText = cpu.limitCores !== null
    ? format(t.coreLimit, { n: formatCores(cpu.limitCores, locale) })
    : format(t.cores, { n: cpu.cores });
  createMeter(node).update({
    label: coreText,
    percent: cpu.total,
    value: formatPercent(cpu.total, locale),
    level: sustained ? 'warn' : null,
  });
  node.append(sparkline(stats.history.cpu, `${t.cpu} · ${t.history}`));
  const caption = element('div', 'caption');
  caption.append(element('span', '', t.history));
  if (cpu.load) {
    caption.append(element('span', '', `${t.load} ${cpu.load.map((value) => formatNumber(value, locale)).join(' · ')}`));
  }
  node.append(caption);
  if (cpu.iowait !== null) node.append(element('div', 'caption', format(t.ioWait, { value: formatPercent(cpu.iowait, locale) })));
  if (cpu.perCore.length > 1 && cpu.perCore.length <= MAX_CORE_CELLS) {
    node.append(element('div', 'caption', t.perCore), coreCells(cpu.perCore, t, locale));
  } else if (cpu.perCore.length > 1) {
    const cores = element('div', 'cores');
    cores.style.gridTemplateColumns = `repeat(${cpu.perCore.length}, minmax(0, 1fr))`;
    cores.setAttribute('role', 'img');
    cores.setAttribute('aria-label', t.perCore);
    cpu.perCore.forEach((value, index) => {
      const core = element('div', 'core');
      core.title = `#${index + 1}: ${formatPercent(value, locale)}`;
      const fill = element('i');
      fill.style.height = `${Math.round(value)}%`;
      core.append(fill);
      cores.append(core);
    });
    node.append(cores);
  }
  if (processes?.status === 'ok' && processes.cpu.length > 0) {
    node.append(processRows(t.topCpu, processes.cpu.map((row) => ({ ...row, value: formatPercent(row.percent, locale, 1) }))));
  }
  return node;
};

const memorySection = (memory: MemoryStats | Unavailable, t: Messages, locale: string): HTMLElement => {
  const node = section(t.memory);
  if (memory.status !== 'ok') {
    unavailableLine(node, memory, t);
    return node;
  }
  const percent = memory.total > 0 ? (memory.used / memory.total) * 100 : 0;
  createMeter(node).update({
    label: formatPercent(percent, locale),
    percent,
    value: format(t.usedOfTotal, { used: formatBytes(memory.used, locale), total: formatBytes(memory.total, locale) }),
    level: levelForPercent(percent),
  });
  if (memory.swapTotal !== null && memory.swapUsed !== null) {
    const swapPercent = memory.swapTotal > 0 ? (memory.swapUsed / memory.swapTotal) * 100 : 0;
    createMeter(node).update({
      label: t.swap,
      percent: swapPercent,
      value: format(t.usedOfTotal, { used: formatBytes(memory.swapUsed, locale), total: formatBytes(memory.swapTotal, locale) }),
      level: null,
    });
  }
  return node;
};

const gpuSection = (gpus: GpuStats | Unavailable, stats: Stats, t: Messages, locale: string): HTMLElement => {
  const node = section(t.gpu);
  if (gpus.status !== 'ok') {
    unavailableLine(node, gpus, t);
    return node;
  }
  const sustained = stats.warnings.some((warning) => warning.kind === 'gpu');
  for (const device of gpus.devices) {
    const block = element('div', 'device');
    createMeter(block).update({
      label: device.name,
      percent: device.utilization,
      value: device.utilization === null ? t.notAvailable : formatPercent(device.utilization, locale),
      unavailable: device.utilization === null,
      level: sustained ? 'warn' : null,
    });
    if (device.memUsed !== null && device.memTotal !== null && device.memTotal > 0) {
      const percent = (device.memUsed / device.memTotal) * 100;
      createMeter(block).update({
        label: t.memory,
        percent,
        value: format(t.usedOfTotal, { used: formatBytes(device.memUsed, locale), total: formatBytes(device.memTotal, locale) }),
        level: null,
      });
    } else if (device.memUsed !== null) {
      block.append(element('div', 'caption', `${t.memory}: ${format(t.inUse, { used: formatBytes(device.memUsed, locale) })}`));
    }
    const sensors: string[] = [];
    if (device.temperature !== null) sensors.push(formatCelsius(device.temperature, locale));
    if (device.power !== null) {
      const used = formatWatts(device.power, locale);
      sensors.push(device.powerLimit === null ? used : format(t.usedOfTotal, { used, total: formatWatts(device.powerLimit, locale) }));
    }
    if (sensors.length > 0) block.append(element('div', 'caption', sensors.join(' · ')));
    node.append(block);
  }
  if (stats.history.gpu.some((point) => point !== null)) {
    node.append(sparkline(stats.history.gpu, `${t.gpu} · ${t.history}`));
    const caption = element('div', 'caption');
    caption.append(element('span', '', t.history));
    node.append(caption);
  }
  if (processes?.status === 'ok' && processes.gpu.length > 0) {
    node.append(processRows(t.topGpu, processes.gpu.map((row) => ({
      ...row,
      value: row.memory === null ? t.notAvailable : formatBytes(row.memory, locale),
    }))));
  }
  return node;
};

const diskSection = (disks: DiskStats | Unavailable, t: Messages, locale: string): HTMLElement => {
  const node = section(t.disks);
  if (disks.status !== 'ok') {
    unavailableLine(node, disks, t);
    return node;
  }
  if (disks.items.length === 0) {
    node.append(element('div', 'unavailable', t.noDisks));
    return node;
  }
  for (const disk of disks.items) {
    const percent = diskPercent(disk);
    const meter = createMeter(node);
    meter.update({
      label: diskName(disk, t),
      percent,
      value: format(t.usedOfTotal, { used: formatBytes(disk.used, locale), total: formatBytes(disk.total, locale) }),
      level: levelForPercent(percent),
    });
    meter.node.title = formatPercent(percent, locale);
  }
  return node;
};

const networkSection = (network: NetworkStats | Unavailable, t: Messages, locale: string): HTMLElement | null => {
  if (network.status !== 'ok' && network.reason !== 'failed') return null;
  const node = section(t.networkDrives);
  if (network.status !== 'ok') {
    unavailableLine(node, network, t);
    return node;
  }
  if (network.readBytes !== null && network.writeBytes !== null) {
    node.append(element('div', 'caption', format(t.diskRates, {
      read: formatBytes(network.readBytes, locale),
      write: formatBytes(network.writeBytes, locale),
    })));
  }
  for (const volume of network.volumes) {
    const percent = diskPercent(volume);
    const meter = createMeter(node);
    meter.update({
      label: volume.name,
      percent,
      value: format(t.usedOfTotal, { used: formatBytes(volume.used, locale), total: formatBytes(volume.total, locale) }),
      level: levelForPercent(percent),
    });
    meter.node.title = [formatPercent(percent, locale), ...volume.mounts].join('\n');
  }
  return node;
};

const ioSection = (io: IoStats | Unavailable, stats: Stats, t: Messages, locale: string): HTMLElement | null => {
  // Only Linux reports it; elsewhere the section would never say anything.
  if (io.status !== 'ok' ? io.reason === 'unsupported' : io.devices.length === 0) return null;
  const node = section(t.diskIo);
  if (io.status !== 'ok') {
    unavailableLine(node, io, t);
    return node;
  }
  for (const device of io.devices) {
    const block = element('div', 'device');
    const mount = device.mounts[0];
    createMeter(block).update({
      label: mount ? `${diskName({ mount, label: null }, t)} · ${device.name}` : device.name,
      percent: device.busy,
      value: formatPercent(device.busy, locale),
      level: null,
    });
    block.title = device.mounts.join('\n');
    block.append(element('div', 'caption', format(t.diskRates, {
      read: formatBytes(device.readBytes, locale),
      write: formatBytes(device.writeBytes, locale),
    })));
    node.append(block);
  }
  node.append(sparkline(stats.history.io, `${t.diskIo} · ${t.history}`), element('div', 'caption', t.history));
  return node;
};

const longHistorySection = (t: Messages, locale: string): HTMLElement | null => {
  if (longHistory?.status !== 'ok') return null;
  const node = section(t.history24h);
  const rows: [string, (number | null)[]][] = [
    [t.cpu, longHistory.cpu], [t.memory, longHistory.memory], [t.gpu, longHistory.gpu], [t.diskIo, longHistory.io],
  ];
  for (const [name, points] of rows) {
    const known = points.filter((point) => point !== null);
    if (known.length === 0) continue;
    const mean = known.reduce((sum, value) => sum + value, 0) / known.length;
    const block = element('div', 'device');
    block.append(sparkline(points, `${name} · ${t.history24h}`, LONG_HISTORY_POINTS));
    const caption = element('div', 'caption');
    caption.append(element('span', '', name), element('span', '', format(t.average, { value: formatPercent(mean, locale) })));
    block.append(caption);
    node.append(block);
  }
  return node.childElementCount > 1 ? node : null;
};

const host = startFrame(({ state, t, locale, retry }) => {
  if (state.kind === 'loading') {
    const note = element('div', 'center');
    mountSpinner(note, { size: 'sm', label: t.measuring });
    root.replaceChildren(note);
    return;
  }
  if (state.kind === 'blocked') {
    const slot = element('div');
    const text = blockedText(state.reason, t);
    mountBanner(slot, {
      tone: state.reason === 'failed' ? 'error' : 'warning',
      title: text.title,
      body: text.body,
      action: state.reason === 'failed' ? { label: t.retry, onClick: retry } : undefined,
    });
    root.replaceChildren(slot);
    return;
  }

  const { stats } = state;
  const nodes: HTMLElement[] = [];
  if (stats.environment.container || stats.warnings.length > 0) {
    const top = element('div', 'top');
    if (stats.environment.container) {
      const badge = element('span');
      badge.title = t.containerHint;
      mountBadge(badge, { label: t.container, tone: 'info' });
      top.append(badge);
    }
    nodes.push(top);
    if (stats.warnings.length > 0) {
      const slot = element('div');
      const critical = stats.warnings.some((warning) => warning.level === 'critical');
      mountBanner(slot, {
        tone: critical ? 'error' : 'warning',
        title: t.warnings,
        body: stats.warnings.map((warning) => warningText(warning, stats, t)).join('\n'),
      });
      nodes.push(slot);
    }
  }
  const network = networkSection(stats.network, t, locale);
  const day = longHistorySection(t, locale);
  const io = ioSection(stats.io, stats, t, locale);
  nodes.push(
    cpuSection(stats.cpu, stats, t, locale),
    memorySection(stats.memory, t, locale),
    gpuSection(stats.gpus, stats, t, locale),
    ...(io ? [io] : []),
    diskSection(stats.disks, t, locale),
    ...(network ? [network] : []),
    ...(day ? [day] : []),
  );
  root.replaceChildren(...nodes.filter((node) => node.childNodes.length > 0));
});

startSidePoller(host, '/processes', PROCESS_INTERVAL_MS, readProcesses, (value) => { processes = value; });
startSidePoller(host, '/history', LONG_HISTORY_INTERVAL_MS, readHistory, (value) => { longHistory = value; });
