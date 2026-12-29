import { describe, expect, test } from 'bun:test';

import { messagesFor } from '../src/i18n/messages.ts';
import type { Stats } from '../src/shared/stats.ts';
import { lines, type Toggle } from '../src/status/lines.ts';

const sample = (): Stats => ({
  sampledAt: 1,
  environment: { platform: 'linux', container: false },
  cpu: { status: 'ok', total: 20, perCore: [10, 20, 30], load: null, cores: 3, limitCores: null, model: null, iowait: null },
  memory: { status: 'ok', used: 1, total: 2, swapUsed: null, swapTotal: null },
  gpus: { status: 'unavailable', reason: 'no-device', tool: null },
  disks: {
    status: 'ok',
    items: [
      { mount: '/boot/efi', label: null, used: 1, total: 100 },
      { mount: '/mnt/data', label: null, used: 66, total: 100 },
      { mount: '/', label: null, used: 90, total: 100 },
    ],
    sampledAt: 1,
  },
  io: { status: 'unavailable', reason: 'unsupported', tool: null },
  network: { status: 'unavailable', reason: 'no-device', tool: null },
  history: { cpu: [20], gpu: [null], io: [null] },
  warnings: [{ kind: 'disk', target: '/', level: 'warn' }],
});

const toggle = (stats: Stats, kind: Toggle) => lines(stats, messagesFor('en')).find((line) => line.toggle === kind);

describe('Work Status lines', () => {
  test('CPU summary exposes every logical processor', () => {
    const cpu = toggle(sample(), 'cpu');
    expect(cpu).toMatchObject({ name: 'CPU', percent: 20, toggle: 'cpu' });
    expect(cpu?.details?.map(({ name, title, percent }) => ({ name, title, percent }))).toEqual([
      { name: '#1', title: 'Per core #1', percent: 10 },
      { name: '#2', title: 'Per core #2', percent: 20 },
      { name: '#3', title: 'Per core #3', percent: 30 },
    ]);
  });

  test('disk summary is the fullest filesystem and details contain every filesystem', () => {
    const disk = toggle(sample(), 'disk');
    expect(disk).toMatchObject({ name: 'Disk', title: '/', percent: 90, level: 'warn', toggle: 'disk' });
    expect(disk?.details?.map(({ name, title, percent, level }) => ({ name, title, percent, level }))).toEqual([
      { name: 'Disk /boot/efi', title: '/boot/efi', percent: 1, level: null },
      { name: 'Disk /mnt/data', title: '/mnt/data', percent: 66, level: null },
      { name: 'Disk', title: '/', percent: 90, level: 'warn' },
    ]);
  });

  test('single-value sources do not get an empty expander', () => {
    const stats = sample();
    stats.cpu = { status: 'ok', total: 20, perCore: [20], load: null, cores: 1, limitCores: null, model: null, iowait: null };
    stats.disks = { status: 'ok', items: [{ mount: '/', label: null, used: 90, total: 100 }], sampledAt: 1 };
    const result = lines(stats, messagesFor('en'));
    expect(result.some((line) => line.toggle !== undefined)).toBe(false);
    expect(result.find((line) => line.name === 'Disk')?.percent).toBe(90);
  });

  test('unavailable sources keep their notice without an expander', () => {
    const stats = sample();
    stats.cpu = { status: 'unavailable', reason: 'failed', tool: null };
    stats.disks = { status: 'unavailable', reason: 'failed', tool: null };
    const result = lines(stats, messagesFor('en'));
    expect(result.some((line) => line.toggle !== undefined)).toBe(false);
    expect(result.find((line) => line.name === 'CPU')).toMatchObject({ percent: null, missing: 'Could not read the values' });
    expect(result.find((line) => line.name === 'Disk')).toMatchObject({ percent: null, missing: 'Could not read the values' });
  });
});
