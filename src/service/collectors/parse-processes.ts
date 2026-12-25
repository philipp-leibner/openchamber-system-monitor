// Pure parsers for the process lists (Linux `/proc` and `nvidia-smi`).

import type { CpuProcess, GpuProcess } from '../../shared/stats.ts';

const MIB = 1024 * 1024;
const MAX_LABEL = 48;
/** Programs whose own name says little; the script they run says more. */
const INTERPRETER = /^(python[\d.]*|node|bun|deno|ruby|perl|bash|sh|zsh)$/;

/** `/proc/<pid>/stat`. The name sits in parentheses and may itself contain them and spaces. */
export const parsePidStat = (text: string): { comm: string; ticks: number; startTime: number } | null => {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const ticks = Number(fields[11]) + Number(fields[12]);
  const startTime = Number(fields[19]);
  if (!Number.isFinite(ticks) || !Number.isFinite(startTime)) return null;
  return { comm: text.slice(open + 1, close), ticks, startTime };
};

/** All CPU time since boot from the summary line of `/proc/stat`, in the same ticks as `/proc/<pid>/stat`. */
export const parseTotalTicks = (text: string): number | null => {
  const line = /^cpu +(.+)$/m.exec(text)?.[1];
  if (!line) return null;
  // The last two columns (guest time) are already part of user and nice.
  const total = line.trim().split(/\s+/).slice(0, 8).reduce((sum, value) => sum + Number(value), 0);
  return Number.isFinite(total) ? total : null;
};

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/**
 * A short name from `/proc/<pid>/cmdline`: the program, plus the script or
 * module for interpreters. Other arguments never leave the service, because
 * they can hold secrets.
 */
export const processLabel = (comm: string, cmdline: string): string => {
  const args = cmdline.split('\0').filter((arg) => arg !== '');
  const first = args[0];
  if (!first) return comm;
  // Programs that rewrite their title put everything into one argument.
  const program = args.length === 1 ? baseName(first.split(/\s+[-/]/)[0] ?? first) : baseName(first);
  let label = program || comm;
  if (INTERPRETER.test(program)) {
    for (let index = 1; index < args.length; index++) {
      const arg = args[index] ?? '';
      if (arg === '-c' || arg === '-e') break;
      if (arg === '-m') {
        label = `${program} ${args[index + 1] ?? ''}`.trim();
        break;
      }
      if (arg.startsWith('-')) continue;
      label = `${program} ${baseName(arg)}`;
      break;
    }
  }
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label;
};

/** Processes with the same name as one row, busiest first. */
export const topCpu = (rows: { name: string; percent: number }[], limit: number): CpuProcess[] => {
  const groups = new Map<string, CpuProcess>();
  for (const { name, percent } of rows) {
    const group = groups.get(name) ?? { name, count: 0, percent: 0 };
    group.count += 1;
    group.percent += percent;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => b.percent - a.percent).slice(0, limit);
};

export const topGpu = (rows: { name: string; memory: number | null }[], limit: number): GpuProcess[] => {
  const groups = new Map<string, GpuProcess>();
  for (const { name, memory } of rows) {
    const group = groups.get(name) ?? { name, count: 0, memory: null };
    group.count += 1;
    if (memory !== null) group.memory = (group.memory ?? 0) + memory;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0)).slice(0, limit);
};

/** `nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits` (MiB). */
export const parseComputeApps = (text: string): { pid: number; memory: number | null }[] => {
  const rows: { pid: number; memory: number | null }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*,\s*(.+?)\s*$/.exec(line);
    if (!match?.[1]) continue;
    const memory = Number(match[2]);
    rows.push({ pid: Number(match[1]), memory: Number.isFinite(memory) ? memory * MIB : null });
  }
  return rows;
};
