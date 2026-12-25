// Pure parsers for Linux disk activity.

import type { DiskActivity } from '../../shared/stats.ts';

/** `/proc/diskstats` counts 512-byte sectors, whatever the device's own sector size. */
const SECTOR = 512;

export type DiskCounters = { readSectors: number; writtenSectors: number; busyMs: number };

/** `/proc/diskstats`: major, minor, name, then the counters since boot. */
export const parseDiskstats = (text: string): Map<string, DiskCounters> => {
  const devices = new Map<string, DiskCounters>();
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    if (!name || fields.length < 14) continue;
    const readSectors = Number(fields[5]);
    const writtenSectors = Number(fields[9]);
    const busyMs = Number(fields[12]);
    if (![readSectors, writtenSectors, busyMs].every(Number.isFinite)) continue;
    devices.set(name, { readSectors, writtenSectors, busyMs });
  }
  return devices;
};

/** Rates and busy time of `disks` between two readings. A disk without both readings is left out. */
export const diskActivity = (
  previous: Map<string, DiskCounters>,
  next: Map<string, DiskCounters>,
  elapsedMs: number,
  disks: { name: string; mounts: string[] }[],
): DiskActivity[] => {
  if (elapsedMs <= 0) return [];
  const result: DiskActivity[] = [];
  for (const { name, mounts } of disks) {
    const before = previous.get(name);
    const after = next.get(name);
    if (!before || !after) continue;
    const read = after.readSectors - before.readSectors;
    const written = after.writtenSectors - before.writtenSectors;
    const busy = after.busyMs - before.busyMs;
    // Counters go backwards when a device is replaced under the same name.
    if (read < 0 || written < 0 || busy < 0) continue;
    result.push({
      name,
      mounts,
      readBytes: (read * SECTOR * 1000) / elapsedMs,
      writeBytes: (written * SECTOR * 1000) / elapsedMs,
      busy: Math.min(100, (busy / elapsedMs) * 100),
    });
  }
  return result;
};

/** Spaces, tabs and backslashes in `/proc/self/mounts` are octal escapes. */
export const unescapeMount = (value: string): string =>
  value.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

/** `/proc/self/mounts` rows backed by a device. */
export const parseMounts = (text: string): { source: string; mount: string }[] => {
  const rows: { source: string; mount: string }[] = [];
  for (const line of text.split('\n')) {
    const [source, mount] = line.split(' ');
    if (!source?.startsWith('/dev/') || source.startsWith('/dev/loop') || !mount) continue;
    rows.push({ source: unescapeMount(source), mount: unescapeMount(mount) });
  }
  return rows;
};
