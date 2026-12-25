// One averaged point per minute, kept for a day and across restarts.
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';

import {
  busiestDisk,
  busiestGpu,
  LONG_HISTORY_MS,
  LONG_HISTORY_POINTS,
  type LongHistory,
  type Stats,
} from '../shared/stats.ts';

const MINUTE_MS = 60_000;
const MINUTES = LONG_HISTORY_MS / MINUTE_MS;
const KEYS = ['cpu', 'memory', 'gpu', 'io'] as const;

type Values = Record<(typeof KEYS)[number], number | null>;
/** `at` is the start of the minute. */
export type MinutePoint = { at: number } & Values;

export type HistoryFile = {
  read: () => Promise<string>;
  append: (text: string) => Promise<void>;
  replace: (text: string) => Promise<void>;
};

export const historyFile = (path: string): HistoryFile => ({
  read: () => readFile(path, 'utf8').catch(() => ''),
  append: (text) => appendFile(path, text, { mode: 0o600 }),
  replace: async (text) => {
    await writeFile(`${path}.tmp`, text, { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  },
});

const isValue = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value));

/** One JSON object per line. A line cut off by a crash is skipped. */
export const parseHistory = (text: string): MinutePoint[] => {
  const points: MinutePoint[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (typeof row !== 'object' || row === null) continue;
      const at: unknown = Reflect.get(row, 'at');
      if (typeof at !== 'number' || !KEYS.every((key) => isValue(Reflect.get(row, key)))) continue;
      points.push(row as MinutePoint);
    } catch {
      // Skipped.
    }
  }
  return points;
};

const average = (values: (number | null)[]): number | null => {
  const known = values.filter((value) => value !== null);
  if (known.length === 0) return null;
  return Math.round((known.reduce((sum, value) => sum + value, 0) / known.length) * 10) / 10;
};

const averageAll = (rows: Values[]): Values => ({
  cpu: average(rows.map((row) => row.cpu)),
  memory: average(rows.map((row) => row.memory)),
  gpu: average(rows.map((row) => row.gpu)),
  io: average(rows.map((row) => row.io)),
});

/** Minutes folded into `LONG_HISTORY_POINTS` equal steps that end now. A step without a minute stays `null`. */
export const foldHistory = (points: MinutePoint[], now: number): LongHistory => {
  const step = LONG_HISTORY_MS / LONG_HISTORY_POINTS;
  // Fixed step borders keep old points still while time moves on.
  const start = (Math.floor(now / step) + 1) * step - LONG_HISTORY_MS;
  const steps: MinutePoint[][] = Array.from({ length: LONG_HISTORY_POINTS }, () => []);
  for (const point of points) steps[Math.floor((point.at - start) / step)]?.push(point);
  const folded = steps.map(averageAll);
  return {
    status: 'ok',
    cpu: folded.map((row) => row.cpu),
    memory: folded.map((row) => row.memory),
    gpu: folded.map((row) => row.gpu),
    io: folded.map((row) => row.io),
  };
};

export type History = {
  load: () => Promise<void>;
  add: (stats: Stats) => void;
  read: () => LongHistory;
};

export const createHistory = (file: HistoryFile, now: () => number): History => {
  let points: MinutePoint[] = [];
  let minute = 0;
  let samples: Values[] = [];
  let linesInFile = 0;
  let writing: Promise<void> = Promise.resolve();
  let warned = false;

  const serialize = (rows: MinutePoint[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
  const trim = () => {
    const oldest = now() - LONG_HISTORY_MS;
    points = points.filter((point) => point.at >= oldest && point.at <= now());
  };

  const write = (job: () => Promise<void>) => {
    writing = writing.then(job).catch((error: unknown) => {
      // A full disk must not stop the monitor; say it once.
      if (!warned) console.error('History could not be saved:', error);
      warned = true;
    });
  };

  const closeMinute = () => {
    if (samples.length === 0) return;
    const point = { at: minute, ...averageAll(samples) };
    samples = [];
    points.push(point);
    trim();
    linesInFile += 1;
    if (linesInFile > MINUTES * 2) {
      linesInFile = points.length;
      const text = serialize(points);
      write(() => file.replace(text));
    } else {
      write(() => file.append(serialize([point])));
    }
  };

  return {
    load: async () => {
      const text = await file.read();
      points = parseHistory(text);
      trim();
      // Rewriting also drops a cut-off last line, which the next append would extend.
      linesInFile = points.length;
      const kept = serialize(points);
      if (kept !== text) write(() => file.replace(kept));
    },
    add: (stats) => {
      const current = Math.floor(stats.sampledAt / MINUTE_MS) * MINUTE_MS;
      if (current !== minute) {
        closeMinute();
        minute = current;
      }
      const { cpu, memory } = stats;
      samples.push({
        cpu: cpu.status === 'ok' ? cpu.total : null,
        memory: memory.status === 'ok' && memory.total > 0 ? (memory.used / memory.total) * 100 : null,
        gpu: busiestGpu(stats.gpus),
        io: busiestDisk(stats.io)?.busy ?? null,
      });
    },
    read: () => {
      trim();
      const open = samples.length > 0 ? [{ at: minute, ...averageAll(samples) }] : [];
      return foldHistory([...points, ...open], now());
    },
  };
};
