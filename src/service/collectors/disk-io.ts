import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { DISK_INTERVAL_MS, unavailable, type IoStats, type Platform, type Unavailable } from '../../shared/stats.ts';
import { readText } from './exec.ts';
import { diskActivity, parseDiskstats, parseMounts, type DiskCounters } from './parse-disk-io.ts';
import { LINUX_HIDDEN_MOUNT } from './parse-disks.ts';

const BLOCK = '/sys/class/block';
/** Optical drives have a device like disks do, but never matter for load. */
const NOT_A_DISK = /^(sr|fd)\d+$/;

const list = (path: string): Promise<string[]> => readdir(path).catch(() => []);

/** Physical disks: loop, zram and device-mapper nodes have no `device` entry. */
const physicalDisks = async (): Promise<string[]> => {
  const names = (await list('/sys/block')).filter((name) => !NOT_A_DISK.test(name));
  const physical = await Promise.all(names.map((name) => realpath(`/sys/block/${name}/device`).then(() => true, () => false)));
  return names.filter((_, index) => physical[index]).sort();
};

/** The disks under a block device: through LVM, LUKS and RAID (`slaves`), then from partition to disk. */
const disksUnder = async (name: string, depth = 0): Promise<string[]> => {
  if (depth > 8) return [];
  const slaves = await list(`${BLOCK}/${name}/slaves`);
  if (slaves.length > 0) return (await Promise.all(slaves.map((slave) => disksUnder(slave, depth + 1)))).flat();
  if ((await readText(`${BLOCK}/${name}/partition`)) === null) return [name];
  const path = await realpath(`${BLOCK}/${name}`).catch(() => null);
  return path ? [basename(dirname(path))] : [];
};

const readDisksWithMounts = async (): Promise<{ name: string; mounts: string[] }[]> => {
  const [names, mountText] = await Promise.all([physicalDisks(), readText('/proc/self/mounts')]);
  const mounts = new Map(names.map((name) => [name, new Set<string>()]));
  await Promise.all(parseMounts(mountText ?? '').map(async ({ source, mount }) => {
    if (LINUX_HIDDEN_MOUNT.test(mount)) return;
    const device = await realpath(source).catch(() => null);
    if (!device) return;
    for (const disk of await disksUnder(basename(device))) mounts.get(disk)?.add(mount);
  }));
  return names.map((name) => ({
    name,
    mounts: [...mounts.get(name) ?? []].sort((a, b) => a.length - b.length || a.localeCompare(b)),
  }));
};

export type DiskIoCollector = {
  /** Takes the baseline the first reading is measured against. */
  prime: () => Promise<void>;
  read: () => Promise<IoStats | Unavailable>;
};

export const createDiskIoCollector = (platform: Platform, container: boolean, now: () => number): DiskIoCollector => {
  // A container's `/proc/diskstats` shows the host's disks, which are not its own load.
  if (platform !== 'linux' || container) {
    return { prime: async () => undefined, read: async () => unavailable('unsupported') };
  }
  let previous: { counters: Map<string, DiskCounters>; at: number } | null = null;
  let disks: { items: { name: string; mounts: string[] }[]; at: number } | null = null;

  const readCounters = async () => {
    const text = await readText('/proc/diskstats');
    return text === null ? null : { counters: parseDiskstats(text), at: now() };
  };

  return {
    prime: async () => {
      previous = await readCounters();
    },
    read: async () => {
      if (!disks || now() - disks.at >= DISK_INTERVAL_MS) disks = { items: await readDisksWithMounts(), at: now() };
      const before = previous;
      const next = await readCounters();
      previous = next;
      if (!before || !next) return unavailable('failed');
      return { status: 'ok', devices: diskActivity(before.counters, next.counters, next.at - before.at, disks.items) };
    },
  };
};
