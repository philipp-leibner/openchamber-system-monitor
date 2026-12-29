import { describeUnavailable } from '../frame/format.ts';
import type { Messages } from '../i18n/messages.ts';
import {
  busiestDisk,
  busiestGpu,
  diskPercent,
  fullestDisk,
  type Disk,
  type Stats,
  type Unavailable,
  type Warning,
  type WarningLevel,
} from '../shared/stats.ts';

export type Toggle = 'cpu' | 'disk';

export type Line = {
  name: string;
  title?: string;
  percent: number | null;
  level: WarningLevel | null;
  missing?: string;
  toggle?: Toggle;
  details?: Line[];
};

const levelOf = (warnings: Warning[], kind: Warning['kind'], target: string | null = null): WarningLevel | null =>
  warnings.find((warning) => warning.kind === kind && (target === null || warning.target === target))?.level ?? null;

const diskLine = (disk: Disk, warnings: Warning[], t: Messages): Line => {
  const systemDisk = disk.mount === '/' || /^[A-Z]:$/i.test(disk.mount);
  return {
    name: systemDisk ? t.disk : `${t.disk} ${disk.label ?? disk.mount}`,
    title: disk.mount,
    percent: diskPercent(disk),
    level: levelOf(warnings, 'disk', disk.mount),
  };
};

export const lines = (stats: Stats, t: Messages): Line[] => {
  const missing = (source: Unavailable) => describeUnavailable(source, t);
  const result: Line[] = [];
  const { cpu, memory, gpus, disks, warnings } = stats;

  const cpuLine: Line = cpu.status === 'ok'
    ? { name: t.cpu, percent: cpu.total, level: levelOf(warnings, 'cpu') }
    : { name: t.cpu, percent: null, level: null, missing: missing(cpu) };
  if (cpu.status === 'ok' && cpu.perCore.length > 1) {
    cpuLine.toggle = 'cpu';
    cpuLine.details = cpu.perCore.map((percent, index) => ({
      name: `#${index + 1}`,
      title: `${t.perCore} #${index + 1}`,
      percent,
      level: null,
    }));
  }
  result.push(cpuLine);

  result.push(memory.status === 'ok'
    ? { name: t.memory, percent: memory.total > 0 ? (memory.used / memory.total) * 100 : null, level: levelOf(warnings, 'memory') }
    : { name: t.memory, percent: null, level: null, missing: missing(memory) });

  // No GPU at all is normal on servers; the compact view drops the row instead of saying so.
  if (gpus.status === 'ok' || gpus.reason !== 'no-device') {
    const busiest = busiestGpu(gpus);
    result.push(gpus.status === 'ok'
      ? { name: t.gpu, percent: busiest, level: levelOf(warnings, 'gpu'), missing: busiest === null ? t.notAvailable : undefined }
      : { name: t.gpu, percent: null, level: null, missing: missing(gpus) });
  }

  if (disks.status !== 'ok') {
    result.push({ name: t.disk, percent: null, level: null, missing: missing(disks) });
  } else {
    const fullest = fullestDisk(disks);
    if (fullest) {
      const diskSummary = diskLine(fullest, warnings, t);
      if (disks.items.length > 1) {
        diskSummary.toggle = 'disk';
        diskSummary.details = disks.items.map((disk) => diskLine(disk, warnings, t));
      }
      result.push(diskSummary);
    }
  }

  const active = busiestDisk(stats.io);
  if (active) {
    result.push({ name: t.diskIo, title: [active.name, ...active.mounts].join(' '), percent: active.busy, level: null });
  }
  return result;
};
