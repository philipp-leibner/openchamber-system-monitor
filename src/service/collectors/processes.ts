import { readdir } from 'node:fs/promises';

import { PROCESS_LIMIT, unavailable, type Platform, type ProcessStats, type Unavailable } from '../../shared/stats.ts';
import { readText, run } from './exec.ts';
import { parseComputeApps, parsePidStat, parseTotalTicks, processLabel, topCpu, topGpu } from './parse-processes.ts';

const PRIME_MS = 500;
/** An older baseline would describe the past rather than now. */
const BASELINE_MAX_MS = 30_000;
/** Below this share a process is noise, and reading its command line is wasted work. */
const MIN_PERCENT = 0.05;

type Reading = { at: number; total: number; processes: Map<number, { comm: string; ticks: number; startTime: number }> };

export type ProcessCollector = { read: () => Promise<ProcessStats | Unavailable> };

export const createProcessCollector = (
  platform: Platform,
  now: () => number,
  wait: (ms: number) => Promise<void>,
): ProcessCollector => {
  if (platform !== 'linux') return { read: async () => unavailable('unsupported') };
  let previous: Reading | null = null;
  let running: Promise<ProcessStats | Unavailable> | null = null;

  const readAll = async (): Promise<Reading | null> => {
    const total = parseTotalTicks(await readText('/proc/stat') ?? '');
    if (total === null) return null;
    const pids = (await readdir('/proc').catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
    const processes: Reading['processes'] = new Map();
    await Promise.all(pids.map(async (pid) => {
      // A process can end between the listing and the read.
      const stat = parsePidStat(await readText(`/proc/${pid}/stat`) ?? '');
      if (stat) processes.set(Number(pid), stat);
    }));
    return { at: now(), total, processes };
  };

  const labelOf = async (pid: number, comm: string): Promise<string> =>
    processLabel(comm, await readText(`/proc/${pid}/cmdline`) ?? '');

  const readGpu = async (): Promise<ProcessStats['gpu']> => {
    const result = await run(
      ['nvidia-smi', '/usr/bin/nvidia-smi'],
      ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits'],
    );
    if (!result.ok) return [];
    const rows = await Promise.all(parseComputeApps(result.stdout).map(async ({ pid, memory }) => {
      const stat = parsePidStat(await readText(`/proc/${pid}/stat`) ?? '');
      return { name: await labelOf(pid, stat?.comm ?? `PID ${pid}`), memory };
    }));
    return topGpu(rows, PROCESS_LIMIT);
  };

  const measure = async (): Promise<ProcessStats | Unavailable> => {
    if (!previous || now() - previous.at > BASELINE_MAX_MS) {
      previous = await readAll();
      await wait(PRIME_MS);
    }
    const before = previous;
    const [after, gpu] = await Promise.all([readAll(), readGpu()]);
    previous = after;
    if (!before || !after || after.total <= before.total) return unavailable('failed');
    const busy: { pid: number; comm: string; percent: number }[] = [];
    for (const [pid, process] of after.processes) {
      const old = before.processes.get(pid);
      // Same PID with another start time is another process.
      const base = old?.startTime === process.startTime ? old.ticks : 0;
      const percent = Math.min(100, ((process.ticks - base) / (after.total - before.total)) * 100);
      if (percent >= MIN_PERCENT) busy.push({ pid, comm: process.comm, percent });
    }
    const rows = await Promise.all(busy.map(async ({ pid, comm, percent }) => ({ name: await labelOf(pid, comm), percent })));
    return { status: 'ok', cpu: topCpu(rows, PROCESS_LIMIT), gpu };
  };

  return {
    // Two open panels share one measurement instead of cutting each other's interval short.
    read: () => {
      running ??= measure().finally(() => { running = null; });
      return running;
    },
  };
};
