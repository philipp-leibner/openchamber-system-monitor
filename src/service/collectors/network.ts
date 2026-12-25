import { execFile } from 'node:child_process';

import {
  NETWORK_INTERVAL_MS,
  NETWORK_STALE_MS,
  unavailable,
  type NetworkStats,
  type NetworkVolume,
  type Platform,
  type Unavailable,
} from '../../shared/stats.ts';
import { readText } from './exec.ts';
import { parseDf } from './parse-disks.ts';
import { networkVolumes, parseCifsStats, parseNetworkMounts, trafficRate, type Traffic } from './parse-network.ts';

const DF_TIMEOUT_MS = 10_000;
/** An older baseline would describe the past rather than now. */
const BASELINE_MAX_MS = 30_000;

/** `df` exits with an error when one share fails but still prints the others, so its output counts either way. */
const dfOf = (mounts: string[]): Promise<string> => new Promise((resolve) => {
  execFile('/bin/df', ['-kP', '--', ...mounts], { timeout: DF_TIMEOUT_MS, killSignal: 'SIGKILL' }, (_error, stdout) => resolve(stdout));
});

export type NetworkCollector = { read: () => Promise<NetworkStats | Unavailable> };

export const createNetworkCollector = (
  platform: Platform,
  now: () => number,
  df: (mounts: string[]) => Promise<string> = dfOf,
  read: (path: string) => Promise<string | null> = readText,
): NetworkCollector => {
  if (platform !== 'linux') return { read: async () => unavailable('unsupported') };
  let volumes: { items: NetworkVolume[]; at: number } | null = null;
  let askedAt = -Infinity;
  let asking = false;
  let previous: { shares: Map<string, Traffic>; at: number } | null = null;

  // A server that is gone can block `df` for minutes, even against SIGKILL. Nobody
  // waits for it, and a second one starts only after the first has ended.
  const refresh = (mounts: string[]) => {
    if (asking || now() - askedAt < NETWORK_INTERVAL_MS) return;
    asking = true;
    askedAt = now();
    void df(mounts).then((stdout) => {
      const items = networkVolumes(parseDf(stdout));
      if (items.length > 0) volumes = { items, at: now() };
    }).catch(() => undefined).finally(() => { asking = false; });
  };

  return {
    read: async () => {
      const mounts = parseNetworkMounts(await read('/proc/self/mounts') ?? '');
      if (mounts.length === 0) {
        volumes = null;
        return unavailable('no-device');
      }
      refresh(mounts);
      const text = await read('/proc/fs/cifs/Stats');
      const next = text === null ? null : { shares: parseCifsStats(text), at: now() };
      const before = previous;
      previous = next;
      const rate = before && next && next.at - before.at <= BASELINE_MAX_MS
        ? trafficRate(before.shares, next.shares, next.at - before.at)
        : null;
      const fresh = volumes && now() - volumes.at < NETWORK_STALE_MS;
      // Not measured yet is not a failure; the row appears with the first answer.
      if (!fresh && !volumes && now() - askedAt < DF_TIMEOUT_MS) return unavailable('no-device');
      if (!fresh || !volumes) return unavailable('failed');
      return { status: 'ok', volumes: volumes.items, readBytes: rate?.readBytes ?? null, writeBytes: rate?.writeBytes ?? null };
    },
  };
};
