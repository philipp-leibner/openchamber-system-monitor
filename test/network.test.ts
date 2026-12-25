import { describe, expect, test } from 'bun:test';

import { createNetworkCollector } from '../src/service/collectors/network.ts';
import { parseDf } from '../src/service/collectors/parse-disks.ts';
import { networkVolumes, parseCifsStats, parseNetworkMounts, trafficRate } from '../src/service/collectors/parse-network.ts';
import { NETWORK_INTERVAL_MS, NETWORK_STALE_MS, unavailable } from '../src/shared/stats.ts';

const KIB = 1024;
const MOUNTS = '//srv/a /mnt/a cifs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n//srv/a/My\\040Docs /mnt/a/My\\040Docs cifs rw 0 0\nsrv:/x /mnt/x nfs4 rw 0 0\n';
const DF = `Filesystem 1024-blocks Used Available Capacity Mounted on
//srv/a 1000 100 900 10% /mnt/a
//srv/a/My Docs 900000 500000 400000 56% /mnt/a/My Docs
//srv/a/Two 900000 500001 399999 56% /mnt/a/Two
//srv/b/Three 900000 500000 400000 56% /mnt/b/Three
srv:/x 900000 10 899990 1% /mnt/x
`;
const cifs = (read: number, written: number) =>
  `Resources in use\n1) \\\\1.2.3.4\\a\nSMBs: 5\nBytes read: ${read}  Bytes written: ${written}\n2) \\\\1.2.3.4\\a\nBytes read: 10  Bytes written: 0\n`;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('network drives', () => {
  test('mounts by type, with escapes', () => {
    expect(parseNetworkMounts(MOUNTS)).toEqual(['/mnt/a', '/mnt/a/My Docs', '/mnt/x']);
  });

  test('one row per server volume, without the DFS root', () => {
    expect(networkVolumes(parseDf(DF))).toEqual([
      { name: '/mnt/a/…', mounts: ['/mnt/a/My Docs', '/mnt/a/Two', '/mnt/b/Three'], used: 500000 * KIB, total: 900000 * KIB },
      { name: '/mnt/x', mounts: ['/mnt/x'], used: 10 * KIB, total: 900000 * KIB },
    ]);
  });

  test('SMB traffic adds connections up and skips a reconnect', () => {
    const before = parseCifsStats(cifs(1000, 0));
    expect(before.get('\\\\1.2.3.4\\a')).toEqual({ read: 1010, written: 0 });
    expect(trafficRate(before, parseCifsStats(cifs(5000, 2000)), 2000)).toEqual({ readBytes: 2000, writeBytes: 1000 });
    expect(trafficRate(before, parseCifsStats(cifs(0, 0)), 2000)).toEqual({ readBytes: 0, writeBytes: 0 });
  });

  test('a hanging server delays nothing, starts one df only, and shows as failed', async () => {
    let clock = 1_000_000;
    let calls = 0;
    let answer: (stdout: string) => void = () => undefined;
    const collector = createNetworkCollector('linux', () => clock, () => {
      calls += 1;
      return new Promise((resolve) => { answer = resolve; });
    }, async (path) => (path === '/proc/self/mounts' ? MOUNTS : null));

    expect(await collector.read()).toEqual(unavailable('no-device'));
    answer(DF);
    await flush();
    expect((await collector.read()).status).toBe('ok');

    clock += NETWORK_INTERVAL_MS;
    expect((await collector.read()).status).toBe('ok');
    clock += NETWORK_STALE_MS;
    expect(await collector.read()).toEqual(unavailable('failed'));
    expect(calls).toBe(2);
  });

  test('no network drives, no section', async () => {
    const collector = createNetworkCollector('linux', () => 0, async () => '', async () => '/dev/sda1 / ext4 rw 0 0\n');
    expect(await collector.read()).toEqual(unavailable('no-device'));
  });
});
