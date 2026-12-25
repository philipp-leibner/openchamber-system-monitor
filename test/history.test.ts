import { describe, expect, test } from 'bun:test';

import { createHistory, foldHistory, parseHistory, type HistoryFile } from '../src/service/history.ts';
import { LONG_HISTORY_MS, LONG_HISTORY_POINTS, unavailable, type Stats } from '../src/shared/stats.ts';

const MINUTE = 60_000;
const DAY_START = 1_800_000_000_000;

const stats = (sampledAt: number, cpu: number): Stats => ({
  sampledAt,
  environment: { platform: 'linux', container: false },
  cpu: { status: 'ok', total: cpu, perCore: [], load: null, cores: 1, limitCores: null, model: null, iowait: null },
  memory: { status: 'ok', used: 1, total: 4, swapUsed: null, swapTotal: null },
  gpus: unavailable('no-device'),
  disks: unavailable('failed'),
  io: { status: 'ok', devices: [{ name: 'sda', mounts: [], readBytes: 0, writeBytes: 0, busy: 80 }] },
  network: unavailable('no-device'),
  history: { cpu: [], gpu: [], io: [] },
  warnings: [],
});

const memoryFile = (initial = '') => {
  const state = { text: initial, replaced: 0 };
  const file: HistoryFile = {
    read: async () => state.text,
    append: async (text) => { state.text += text; },
    replace: async (text) => { state.text = text; state.replaced += 1; },
  };
  return { state, file };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('24-hour history', () => {
  test('averages a minute, saves it and reads it back after a restart', async () => {
    let clock = DAY_START;
    const { state, file } = memoryFile();
    const history = createHistory(file, () => clock);
    await history.load();
    history.add(stats(clock, 10));
    history.add(stats(clock + 10_000, 30));
    clock += MINUTE;
    history.add(stats(clock, 90));
    await settle();
    expect(parseHistory(state.text)).toEqual([{ at: DAY_START, cpu: 20, memory: 25, gpu: null, io: 80 }]);

    const restarted = createHistory(file, () => clock);
    await restarted.load();
    const read = restarted.read();
    expect(read.cpu.length).toBe(LONG_HISTORY_POINTS);
    expect(read.cpu.at(-1)).toBe(20);
    expect(read.gpu.every((point) => point === null)).toBe(true);
  });

  test('the running minute already shows', () => {
    const history = createHistory(memoryFile().file, () => DAY_START);
    history.add(stats(DAY_START, 42));
    expect(history.read().cpu.at(-1)).toBe(42);
  });

  test('time without readings stays a gap', () => {
    const row = { cpu: 50, memory: 50, gpu: 50, io: 50 };
    const folded = foldHistory([{ at: DAY_START - 60 * MINUTE, ...row }, { at: DAY_START, ...row }], DAY_START);
    expect(folded.cpu.filter((point) => point !== null).length).toBe(2);
    expect(folded.cpu.at(-1)).toBe(50);
    expect(folded.cpu.at(-13)).toBe(50);
    expect(folded.cpu.at(-2)).toBeNull();
  });

  test('loading drops old points and a cut-off line', async () => {
    const line = (at: number) => `${JSON.stringify({ at, cpu: 1, memory: 1, gpu: null, io: null })}\n`;
    const { state, file } = memoryFile(`${line(DAY_START - LONG_HISTORY_MS - MINUTE)}${line(DAY_START - MINUTE)}{"at":18`);
    await createHistory(file, () => DAY_START).load();
    await settle();
    expect(state.text).toBe(line(DAY_START - MINUTE));
  });

  test('the file is compacted instead of growing without end', async () => {
    let clock = DAY_START;
    const { state, file } = memoryFile();
    const history = createHistory(file, () => clock);
    for (let index = 0; index < 1440 * 2 + 5; index++) {
      history.add(stats(clock, 5));
      clock += MINUTE;
    }
    await settle();
    expect(state.replaced).toBe(1);
    expect(state.text.split('\n').length).toBeLessThan(1500);
  });

  test('a failing disk does not stop the history', async () => {
    let clock = DAY_START;
    const { file } = memoryFile();
    const original = console.error;
    console.error = () => undefined;
    const history = createHistory({ ...file, append: async () => { throw new Error('ENOSPC'); } }, () => clock);
    history.add(stats(clock, 5));
    clock += MINUTE;
    history.add(stats(clock, 7));
    await settle();
    console.error = original;
    expect(history.read().cpu.at(-1)).toBe(6);
  });
});
