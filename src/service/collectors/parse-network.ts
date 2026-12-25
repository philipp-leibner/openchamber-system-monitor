// Pure parsers for network drives on Linux (SMB and NFS).

import type { NetworkVolume } from '../../shared/stats.ts';
import type { DfRow } from './parse-disks.ts';
import { unescapeMount } from './parse-disk-io.ts';

const NETWORK_TYPE = /^(cifs|smb3|nfs|nfs4)$/;

/** Mount points of network drives from `/proc/self/mounts`. */
export const parseNetworkMounts = (text: string): string[] => {
  const mounts: string[] = [];
  for (const line of text.split('\n')) {
    const [, mount, type] = line.split(' ');
    if (mount && type && NETWORK_TYPE.test(type)) mounts.push(unescapeMount(mount));
  }
  return mounts;
};

const parentOf = (mount: string): string => mount.slice(0, mount.lastIndexOf('/')) || '/';

/** The mount itself, or the folder most of the mounts are in, shown as `/mnt/share/…`. */
const nameOf = (mounts: string[]): string => {
  const [only] = mounts;
  if (only !== undefined && mounts.length === 1) return only;
  const counts = new Map<string, number>();
  for (const mount of mounts) counts.set(parentOf(mount), (counts.get(parentOf(mount)) ?? 0) + 1);
  const parent = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '';
  return `${parent === '/' ? '' : parent}/…`;
};

/**
 * One row per volume on the server. A server often exports one volume through
 * many shares, and all of them report the same figures. The root of a DFS
 * namespace only leads to the shares below it, so its own small volume is left out.
 */
export const networkVolumes = (rows: DfRow[]): NetworkVolume[] => {
  const groups: { row: DfRow; mounts: string[] }[] = [];
  for (const row of rows) {
    if (row.size <= 0) continue;
    // Someone may write between two answers, so nearly equal is equal.
    const group = groups.find((item) => item.row.size === row.size && Math.abs(item.row.used - row.used) < row.size / 1000);
    if (group) group.mounts.push(row.mount);
    else groups.push({ row, mounts: [row.mount] });
  }
  const leadsToOthers = (mount: string) => rows.some((row) => row.mount.startsWith(`${mount}/`));
  return groups
    .filter((group) => !group.mounts.every(leadsToOthers))
    .map(({ row, mounts }) => ({
      name: nameOf(mounts),
      mounts: mounts.sort((a, b) => a.localeCompare(b)),
      used: row.used,
      total: row.used + row.available,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

export type Traffic = { read: number; written: number };

/** Bytes per share since its last connect, from `/proc/fs/cifs/Stats`. Several connections to one share add up. */
export const parseCifsStats = (text: string): Map<string, Traffic> => {
  const shares = new Map<string, Traffic>();
  let share: string | null = null;
  for (const line of text.split('\n')) {
    const heading = /^\d+\) (\\\\.+?)\s*$/.exec(line);
    if (heading?.[1]) {
      share = heading[1];
      continue;
    }
    const bytes = /^Bytes read: (\d+)\s+Bytes written: (\d+)/.exec(line);
    if (!share || !bytes) continue;
    const sum = shares.get(share) ?? { read: 0, written: 0 };
    shares.set(share, { read: sum.read + Number(bytes[1]), written: sum.written + Number(bytes[2]) });
  }
  return shares;
};

/** Bytes per second over all shares. A share that reconnected starts again at 0 and is left out once. */
export const trafficRate = (
  previous: Map<string, Traffic>,
  next: Map<string, Traffic>,
  elapsedMs: number,
): { readBytes: number; writeBytes: number } | null => {
  if (elapsedMs <= 0) return null;
  let read = 0;
  let written = 0;
  for (const [share, after] of next) {
    const before = previous.get(share);
    if (!before || after.read < before.read || after.written < before.written) continue;
    read += after.read - before.read;
    written += after.written - before.written;
  }
  return { readBytes: (read * 1000) / elapsedMs, writeBytes: (written * 1000) / elapsedMs };
};
