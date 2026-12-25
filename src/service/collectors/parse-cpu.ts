// Pure CPU math and cgroup parsers.

export type CoreTimes = { user: number; nice: number; sys: number; idle: number; irq: number; iowait?: number };

/**
 * Per-core times from Linux `/proc/stat`. `os.cpus()` leaves out I/O wait, so
 * shares computed from it read too high while cores wait for a disk.
 */
export const parseProcStat = (text: string): CoreTimes[] => {
  const cores: CoreTimes[] = [];
  for (const line of text.split('\n')) {
    if (!/^cpu\d+ /.test(line)) continue;
    const [user, nice, sys, idle, iowait, irq, softirq] = line.trim().split(/\s+/).slice(1).map(Number);
    if ([user, nice, sys, idle, iowait, irq, softirq].some((value) => value === undefined || !Number.isFinite(value))) return [];
    cores.push({ user: user!, nice: nice!, sys: sys!, idle: idle!, iowait: iowait!, irq: irq! + softirq! });
  }
  return cores;
};

const clampPercent = (value: number): number => Math.min(100, Math.max(0, value));

/** Busy share per core and overall between two `os.cpus()` readings. */
export const cpuUsage = (previous: CoreTimes[], next: CoreTimes[]): { total: number; perCore: number[] } | null => {
  if (previous.length === 0 || previous.length !== next.length) return null;
  let busyAll = 0;
  let totalAll = 0;
  const perCore: number[] = [];
  for (let index = 0; index < next.length; index++) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after) return null;
    const busy = (after.user - before.user) + (after.nice - before.nice) + (after.sys - before.sys) + (after.irq - before.irq);
    // The kernel's I/O wait counter can step back a little.
    const total = busy + (after.idle - before.idle) + Math.max(0, (after.iowait ?? 0) - (before.iowait ?? 0));
    busyAll += busy;
    totalAll += total;
    perCore.push(total > 0 ? clampPercent((busy / total) * 100) : 0);
  }
  if (totalAll <= 0) return null;
  return { total: clampPercent((busyAll / totalAll) * 100), perCore };
};

/** Share of all core time spent idle with a disk request pending, or `null` when not reported. */
export const ioWaitShare = (previous: CoreTimes[], next: CoreTimes[]): number | null => {
  if (previous.length === 0 || previous.length !== next.length) return null;
  let waited = 0;
  let total = 0;
  for (let index = 0; index < next.length; index++) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after || before.iowait === undefined || after.iowait === undefined) return null;
    const wait = Math.max(0, after.iowait - before.iowait);
    waited += wait;
    total += wait + (after.user - before.user) + (after.nice - before.nice) + (after.sys - before.sys)
      + (after.irq - before.irq) + (after.idle - before.idle);
  }
  return total > 0 ? clampPercent((waited / total) * 100) : null;
};

/** cgroup v2 `cpu.max` (`200000 100000` → 2 cores, `max 100000` → no limit). */
export const parseCpuMax = (text: string | null): number | null => {
  const [quota, period] = (text ?? '').trim().split(/\s+/);
  if (!quota || !period || quota === 'max') return null;
  const cores = Number(quota) / Number(period);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
};

/** cgroup v1 `cpu.cfs_quota_us` / `cpu.cfs_period_us` (`-1` → no limit). */
export const parseCfsQuota = (quota: string | null, period: string | null): number | null => {
  const quotaValue = Number((quota ?? '').trim());
  const periodValue = Number((period ?? '').trim());
  if (!Number.isFinite(quotaValue) || !Number.isFinite(periodValue) || quotaValue <= 0 || periodValue <= 0) return null;
  return quotaValue / periodValue;
};

/** cgroup v2 `cpu.stat` `usage_usec`, in microseconds. */
export const parseCpuStatUsage = (text: string | null): number | null => {
  const match = /^usage_usec (\d+)$/m.exec(text ?? '');
  return match?.[1] ? Number(match[1]) : null;
};

/** Share of a CPU limit used between two cgroup usage readings (microseconds). */
export const limitedCpuUsage = (
  previousUsec: number,
  nextUsec: number,
  elapsedMs: number,
  limitCores: number,
): number | null => {
  if (elapsedMs <= 0 || limitCores <= 0 || nextUsec < previousUsec) return null;
  const usedMs = (nextUsec - previousUsec) / 1000;
  return clampPercent((usedMs / (elapsedMs * limitCores)) * 100);
};
