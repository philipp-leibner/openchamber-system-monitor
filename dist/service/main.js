// src/service/main.ts
import http from "node:http";
import { join } from "node:path";

// src/service/collectors/cpu-mem.ts
import os from "node:os";

// src/shared/stats.ts
var SAMPLE_INTERVAL_MS = 2000;
var HISTORY_LENGTH = 60;
var IDLE_STOP_MS = 30000;
var BACKGROUND_INTERVAL_MS = 1e4;
var LONG_HISTORY_MS = 24 * 60 * 60000;
var LONG_HISTORY_POINTS = 288;
var DISK_INTERVAL_MS = 30000;
var NETWORK_INTERVAL_MS = 60000;
var NETWORK_STALE_MS = 180000;
var PROCESS_LIMIT = 5;
var RETRY_UNAVAILABLE_MS = 60000;
var FAILURES_BEFORE_UNAVAILABLE = 3;
var WARN_PERCENT = 90;
var CRITICAL_PERCENT = 95;
var levelForPercent = (percent) => {
  if (percent >= CRITICAL_PERCENT)
    return "critical";
  if (percent >= WARN_PERCENT)
    return "warn";
  return null;
};
var unavailable = (reason, tool = null) => ({
  status: "unavailable",
  reason,
  tool
});
var busiestGpu = (gpus) => {
  if (gpus.status !== "ok")
    return null;
  let busiest = null;
  for (const device of gpus.devices) {
    if (device.utilization !== null && (busiest === null || device.utilization > busiest))
      busiest = device.utilization;
  }
  return busiest;
};
var busiestDisk = (io) => {
  if (io.status !== "ok")
    return null;
  let busiest = null;
  for (const device of io.devices) {
    if (!busiest || device.busy > busiest.busy)
      busiest = device;
  }
  return busiest;
};
var diskPercent = (disk) => disk.total > 0 ? disk.used / disk.total * 100 : 0;

// src/service/collectors/exec.ts
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
var EXEC_TIMEOUT_MS = 3000;
var run = async (commands, args, timeout = EXEC_TIMEOUT_MS, env = process.env) => {
  for (const command of commands) {
    const result = await new Promise((resolve) => {
      execFile(command, args, { timeout, env, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }
        resolve({ ok: false, missing: "code" in error && error.code === "ENOENT" });
      });
    });
    if (result.ok || !result.missing)
      return result;
  }
  return { ok: false, missing: true };
};
var readText = async (path) => {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
};

// src/service/collectors/parse-memory.ts
var KIB = 1024;
var MIB = 1024 * 1024;
var field = (text, pattern) => {
  const match = pattern.exec(text);
  if (!match?.[1])
    return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
};
var parseVmStat = (text) => {
  const pageSize = field(text, /page size of (\d+) bytes/);
  const anonymous = field(text, /^Anonymous pages:\s+(\d+)\./m);
  const purgeable = field(text, /^Pages purgeable:\s+(\d+)\./m);
  const wired = field(text, /^Pages wired down:\s+(\d+)\./m);
  const compressed = field(text, /^Pages occupied by compressor:\s+(\d+)\./m);
  if (pageSize === null || anonymous === null || wired === null || compressed === null)
    return null;
  const app = Math.max(0, anonymous - (purgeable ?? 0));
  return (app + wired + compressed) * pageSize;
};
var SWAP_UNITS = { K: KIB, M: MIB, G: MIB * 1024 };
var parseSwapUsage = (text) => {
  const read = (name) => {
    const match = new RegExp(`${name} = ([\\d.]+)([KMG])`).exec(text);
    if (!match?.[1] || !match[2])
      return null;
    const unit = SWAP_UNITS[match[2]];
    const value = Number(match[1]);
    return unit && Number.isFinite(value) ? Math.round(value * unit) : null;
  };
  const total = read("total");
  const used = read("used");
  return total === null || used === null ? null : { used, total };
};
var parseMeminfo = (text) => {
  const read = (name) => field(text, new RegExp(`^${name}:\\s+(\\d+) kB`, "m"));
  const total = read("MemTotal");
  const available = read("MemAvailable");
  if (total === null || available === null)
    return null;
  return {
    total: total * KIB,
    available: available * KIB,
    swapTotal: (read("SwapTotal") ?? 0) * KIB,
    swapFree: (read("SwapFree") ?? 0) * KIB
  };
};
var parseCgroupMemory = (input) => {
  const limitText = input.limit?.trim();
  const usageText = input.usage?.trim();
  if (!limitText || !usageText || limitText === "max")
    return null;
  const limit = Number(limitText);
  const usage = Number(usageText);
  if (!Number.isFinite(limit) || !Number.isFinite(usage) || limit <= 0 || limit >= 2 ** 60)
    return null;
  const inactive = input.stat ? field(input.stat, /^(?:total_)?inactive_file (\d+)$/m) ?? 0 : 0;
  return { used: Math.max(0, usage - inactive), total: limit };
};

// src/service/collectors/parse-cpu.ts
var parseProcStat = (text) => {
  const cores = [];
  for (const line of text.split(`
`)) {
    if (!/^cpu\d+ /.test(line))
      continue;
    const [user, nice, sys, idle, iowait, irq, softirq] = line.trim().split(/\s+/).slice(1).map(Number);
    if ([user, nice, sys, idle, iowait, irq, softirq].some((value) => value === undefined || !Number.isFinite(value)))
      return [];
    cores.push({ user, nice, sys, idle, iowait, irq: irq + softirq });
  }
  return cores;
};
var clampPercent = (value) => Math.min(100, Math.max(0, value));
var cpuUsage = (previous, next) => {
  if (previous.length === 0 || previous.length !== next.length)
    return null;
  let busyAll = 0;
  let totalAll = 0;
  const perCore = [];
  for (let index = 0;index < next.length; index++) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after)
      return null;
    const busy = after.user - before.user + (after.nice - before.nice) + (after.sys - before.sys) + (after.irq - before.irq);
    const total = busy + (after.idle - before.idle) + Math.max(0, (after.iowait ?? 0) - (before.iowait ?? 0));
    busyAll += busy;
    totalAll += total;
    perCore.push(total > 0 ? clampPercent(busy / total * 100) : 0);
  }
  if (totalAll <= 0)
    return null;
  return { total: clampPercent(busyAll / totalAll * 100), perCore };
};
var ioWaitShare = (previous, next) => {
  if (previous.length === 0 || previous.length !== next.length)
    return null;
  let waited = 0;
  let total = 0;
  for (let index = 0;index < next.length; index++) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after || before.iowait === undefined || after.iowait === undefined)
      return null;
    const wait = Math.max(0, after.iowait - before.iowait);
    waited += wait;
    total += wait + (after.user - before.user) + (after.nice - before.nice) + (after.sys - before.sys) + (after.irq - before.irq) + (after.idle - before.idle);
  }
  return total > 0 ? clampPercent(waited / total * 100) : null;
};
var parseCpuMax = (text) => {
  const [quota, period] = (text ?? "").trim().split(/\s+/);
  if (!quota || !period || quota === "max")
    return null;
  const cores = Number(quota) / Number(period);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
};
var parseCfsQuota = (quota, period) => {
  const quotaValue = Number((quota ?? "").trim());
  const periodValue = Number((period ?? "").trim());
  if (!Number.isFinite(quotaValue) || !Number.isFinite(periodValue) || quotaValue <= 0 || periodValue <= 0)
    return null;
  return quotaValue / periodValue;
};
var parseCpuStatUsage = (text) => {
  const match = /^usage_usec (\d+)$/m.exec(text ?? "");
  return match?.[1] ? Number(match[1]) : null;
};
var limitedCpuUsage = (previousUsec, nextUsec, elapsedMs, limitCores) => {
  if (elapsedMs <= 0 || limitCores <= 0 || nextUsec < previousUsec)
    return null;
  const usedMs = (nextUsec - previousUsec) / 1000;
  return clampPercent(usedMs / (elapsedMs * limitCores) * 100);
};

// src/service/collectors/cpu-mem.ts
var CGROUP = "/sys/fs/cgroup";
var SWAP_INTERVAL_MS = 1e4;
var readCoreTimes = async (platform) => {
  if (platform === "linux") {
    const cores = parseProcStat(await readText("/proc/stat") ?? "");
    if (cores.length > 0)
      return cores;
  }
  return os.cpus().map((cpu) => cpu.times);
};
var readCgroupCpu = async () => {
  const v2Limit = await readText(`${CGROUP}/cpu.max`);
  if (v2Limit !== null) {
    return { limitCores: parseCpuMax(v2Limit), usageUsec: parseCpuStatUsage(await readText(`${CGROUP}/cpu.stat`)) };
  }
  for (const dir of ["cpu,cpuacct", "cpu"]) {
    const quota = await readText(`${CGROUP}/${dir}/cpu.cfs_quota_us`);
    if (quota === null)
      continue;
    const limitCores = parseCfsQuota(quota, await readText(`${CGROUP}/${dir}/cpu.cfs_period_us`));
    const usageNs = Number((await readText(`${CGROUP}/${dir}/cpuacct.usage`) ?? await readText(`${CGROUP}/cpuacct/cpuacct.usage`) ?? "").trim());
    return { limitCores, usageUsec: Number.isFinite(usageNs) && usageNs > 0 ? usageNs / 1000 : null };
  }
  return { limitCores: null, usageUsec: null };
};
var readCgroupMemory = async () => {
  const v2 = parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory.max`),
    usage: await readText(`${CGROUP}/memory.current`),
    stat: await readText(`${CGROUP}/memory.stat`)
  });
  if (v2)
    return v2;
  return parseCgroupMemory({
    limit: await readText(`${CGROUP}/memory/memory.limit_in_bytes`),
    usage: await readText(`${CGROUP}/memory/memory.usage_in_bytes`),
    stat: await readText(`${CGROUP}/memory/memory.stat`)
  });
};
var createCpuMemCollector = (platform, container, now) => {
  let previousTimes = [];
  let previousCgroup = null;
  let swap = null;
  const readSwap = async () => {
    const at = now();
    if (swap && at - swap.at < SWAP_INTERVAL_MS)
      return swap.value;
    const result = await run(["/usr/sbin/sysctl", "sysctl"], ["vm.swapusage"]);
    swap = { value: result.ok ? parseSwapUsage(result.stdout) : null, at };
    return swap.value;
  };
  const readCgroupBaseline = async () => {
    if (!container)
      return;
    const { usageUsec } = await readCgroupCpu();
    previousCgroup = usageUsec === null ? null : { usageUsec, at: now() };
  };
  return {
    prime: async () => {
      previousTimes = await readCoreTimes(platform);
      await readCgroupBaseline();
    },
    cpu: async () => {
      const times = await readCoreTimes(platform);
      const host = cpuUsage(previousTimes, times);
      const iowait = ioWaitShare(previousTimes, times);
      previousTimes = times;
      const load = platform === "win32" ? null : os.loadavg();
      const base = {
        cores: times.length,
        model: os.cpus()[0]?.model.trim() || null,
        load: load ? [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0] : null
      };
      if (container) {
        const { limitCores, usageUsec } = await readCgroupCpu();
        const before = previousCgroup;
        const at = now();
        previousCgroup = usageUsec === null ? null : { usageUsec, at };
        if (limitCores !== null) {
          const total = before && usageUsec !== null ? limitedCpuUsage(before.usageUsec, usageUsec, at - before.at, limitCores) : null;
          if (total === null)
            return unavailable("failed");
          return { status: "ok", total, perCore: [], limitCores, iowait: null, ...base };
        }
      }
      if (!host)
        return unavailable("failed");
      return { status: "ok", total: host.total, perCore: host.perCore, limitCores: null, iowait: container ? null : iowait, ...base };
    },
    memory: async () => {
      if (container) {
        const limited = await readCgroupMemory();
        if (limited)
          return { status: "ok", used: limited.used, total: limited.total, swapUsed: null, swapTotal: null };
      }
      if (platform === "linux") {
        const info = parseMeminfo(await readText("/proc/meminfo") ?? "");
        if (!info)
          return unavailable("failed");
        return {
          status: "ok",
          used: info.total - info.available,
          total: info.total,
          swapUsed: info.swapTotal > 0 ? info.swapTotal - info.swapFree : null,
          swapTotal: info.swapTotal > 0 ? info.swapTotal : null
        };
      }
      if (platform === "darwin") {
        const [vm, swapUsage] = await Promise.all([run(["/usr/bin/vm_stat", "vm_stat"], []), readSwap()]);
        if (!vm.ok)
          return unavailable(vm.missing ? "tool-missing" : "failed", "vm_stat");
        const used = parseVmStat(vm.stdout);
        if (used === null)
          return unavailable("failed");
        return {
          status: "ok",
          used,
          total: os.totalmem(),
          swapUsed: swapUsage && swapUsage.total > 0 ? swapUsage.used : null,
          swapTotal: swapUsage && swapUsage.total > 0 ? swapUsage.total : null
        };
      }
      const total = os.totalmem();
      return { status: "ok", used: total - os.freemem(), total, swapUsed: null, swapTotal: null };
    }
  };
};

// src/service/collectors/disk-io.ts
import { readdir, realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";

// src/service/collectors/parse-disk-io.ts
var SECTOR = 512;
var parseDiskstats = (text) => {
  const devices = new Map;
  for (const line of text.split(`
`)) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    if (!name || fields.length < 14)
      continue;
    const readSectors = Number(fields[5]);
    const writtenSectors = Number(fields[9]);
    const busyMs = Number(fields[12]);
    if (![readSectors, writtenSectors, busyMs].every(Number.isFinite))
      continue;
    devices.set(name, { readSectors, writtenSectors, busyMs });
  }
  return devices;
};
var diskActivity = (previous, next, elapsedMs, disks) => {
  if (elapsedMs <= 0)
    return [];
  const result = [];
  for (const { name, mounts } of disks) {
    const before = previous.get(name);
    const after = next.get(name);
    if (!before || !after)
      continue;
    const read = after.readSectors - before.readSectors;
    const written = after.writtenSectors - before.writtenSectors;
    const busy = after.busyMs - before.busyMs;
    if (read < 0 || written < 0 || busy < 0)
      continue;
    result.push({
      name,
      mounts,
      readBytes: read * SECTOR * 1000 / elapsedMs,
      writeBytes: written * SECTOR * 1000 / elapsedMs,
      busy: Math.min(100, busy / elapsedMs * 100)
    });
  }
  return result;
};
var unescapeMount = (value) => value.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
var parseMounts = (text) => {
  const rows = [];
  for (const line of text.split(`
`)) {
    const [source, mount] = line.split(" ");
    if (!source?.startsWith("/dev/") || source.startsWith("/dev/loop") || !mount)
      continue;
    rows.push({ source: unescapeMount(source), mount: unescapeMount(mount) });
  }
  return rows;
};

// src/service/collectors/parse-disks.ts
var KIB2 = 1024;
var parseDf = (text) => {
  const rows = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const match = /^(\S.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
    if (!match?.[1] || !match[5])
      continue;
    rows.push({
      filesystem: match[1],
      size: Number(match[2]) * KIB2,
      used: Number(match[3]) * KIB2,
      available: Number(match[4]) * KIB2,
      mount: match[5]
    });
  }
  return rows;
};
var DARWIN_HIDDEN = /^\/(System\/Volumes\/(?!Data$)|Volumes\/Recovery$|private\/var\/vm$|Library\/Developer\/CoreSimulator\/)/;
var darwinDisks = (rows) => {
  const containers = new Map;
  for (const row of rows) {
    if (!row.filesystem.startsWith("/dev/") || DARWIN_HIDDEN.test(row.mount) || row.size <= 0)
      continue;
    const key = `${row.size}:${row.available}`;
    const entry = containers.get(key) ?? { mounts: [], size: row.size, available: row.available };
    entry.mounts.push(row.mount);
    containers.set(key, entry);
  }
  return [...containers.values()].map((entry) => {
    const mount = entry.mounts.includes("/") ? "/" : entry.mounts.sort((a, b) => a.length - b.length)[0] ?? "/";
    const label = mount.startsWith("/Volumes/") ? mount.slice("/Volumes/".length) || null : null;
    return { mount, label, used: entry.size - entry.available, total: entry.size };
  }).sort(byMount);
};
var LINUX_HIDDEN_MOUNT = /^\/(proc|sys|dev|run|snap)(\/|$)|^\/etc\//;
var linuxDisks = (rows, container) => {
  const byDevice = new Map;
  for (const row of rows) {
    const real = row.filesystem.startsWith("/dev/") && !row.filesystem.startsWith("/dev/loop");
    const containerRoot = container && row.mount === "/";
    if (!(real || containerRoot) || LINUX_HIDDEN_MOUNT.test(row.mount) || row.size <= 0)
      continue;
    const existing = byDevice.get(row.filesystem);
    if (!existing || row.mount.length < existing.mount.length)
      byDevice.set(row.filesystem, row);
  }
  const byFigures = new Map;
  for (const row of byDevice.values()) {
    const key = `${row.size}:${row.used}:${row.available}`;
    const existing = byFigures.get(key);
    if (!existing || row.mount === "/" || existing.mount !== "/" && row.mount.length < existing.mount.length) {
      byFigures.set(key, row);
    }
  }
  return [...byFigures.values()].map((row) => ({ mount: row.mount, label: null, used: row.used, total: row.used + row.available })).sort(byMount);
};
var parseWindowsDisks = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text.trim() || "null");
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed) ? parsed : parsed === null ? [] : [parsed];
  const disks = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null)
      continue;
    const mount = Reflect.get(row, "DeviceID");
    const label = Reflect.get(row, "VolumeName");
    const size = Number(Reflect.get(row, "Size"));
    const free = Number(Reflect.get(row, "FreeSpace"));
    if (typeof mount !== "string" || !Number.isFinite(size) || !Number.isFinite(free) || size <= 0)
      continue;
    disks.push({ mount, label: typeof label === "string" && label.trim() ? label.trim() : null, used: size - free, total: size });
  }
  return disks.sort(byMount);
};
function byMount(left, right) {
  if (left.mount === "/")
    return -1;
  if (right.mount === "/")
    return 1;
  return left.mount.localeCompare(right.mount);
}

// src/service/collectors/disk-io.ts
var BLOCK = "/sys/class/block";
var NOT_A_DISK = /^(sr|fd)\d+$/;
var list = (path) => readdir(path).catch(() => []);
var physicalDisks = async () => {
  const names = (await list("/sys/block")).filter((name) => !NOT_A_DISK.test(name));
  const physical = await Promise.all(names.map((name) => realpath(`/sys/block/${name}/device`).then(() => true, () => false)));
  return names.filter((_, index) => physical[index]).sort();
};
var disksUnder = async (name, depth = 0) => {
  if (depth > 8)
    return [];
  const slaves = await list(`${BLOCK}/${name}/slaves`);
  if (slaves.length > 0)
    return (await Promise.all(slaves.map((slave) => disksUnder(slave, depth + 1)))).flat();
  if (await readText(`${BLOCK}/${name}/partition`) === null)
    return [name];
  const path = await realpath(`${BLOCK}/${name}`).catch(() => null);
  return path ? [basename(dirname(path))] : [];
};
var readDisksWithMounts = async () => {
  const [names, mountText] = await Promise.all([physicalDisks(), readText("/proc/self/mounts")]);
  const mounts = new Map(names.map((name) => [name, new Set]));
  await Promise.all(parseMounts(mountText ?? "").map(async ({ source, mount }) => {
    if (LINUX_HIDDEN_MOUNT.test(mount))
      return;
    const device = await realpath(source).catch(() => null);
    if (!device)
      return;
    for (const disk of await disksUnder(basename(device)))
      mounts.get(disk)?.add(mount);
  }));
  return names.map((name) => ({
    name,
    mounts: [...mounts.get(name) ?? []].sort((a, b) => a.length - b.length || a.localeCompare(b))
  }));
};
var createDiskIoCollector = (platform, container, now) => {
  if (platform !== "linux" || container) {
    return { prime: async () => {
      return;
    }, read: async () => unavailable("unsupported") };
  }
  let previous = null;
  let disks = null;
  const readCounters = async () => {
    const text = await readText("/proc/diskstats");
    return text === null ? null : { counters: parseDiskstats(text), at: now() };
  };
  return {
    prime: async () => {
      previous = await readCounters();
    },
    read: async () => {
      if (!disks || now() - disks.at >= DISK_INTERVAL_MS)
        disks = { items: await readDisksWithMounts(), at: now() };
      const before = previous;
      const next = await readCounters();
      previous = next;
      if (!before || !next)
        return unavailable("failed");
      return { status: "ok", devices: diskActivity(before.counters, next.counters, next.at - before.at, disks.items) };
    }
  };
};

// src/service/collectors/windows.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
var systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
var POWERSHELL = [`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, "powershell.exe"];
var NVIDIA_SMI_WIN32 = ["nvidia-smi.exe", `${systemRoot}\\System32\\nvidia-smi.exe`];
var POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
var powerShellEnv = (source = process.env) => {
  const hasModulePath = Object.keys(source).some((name) => name.toUpperCase() === "PSMODULEPATH");
  return hasModulePath ? source : { ...source, PSModulePath: "" };
};
var runPowerShell = (script, timeout) => run(POWERSHELL, [...POWERSHELL_ARGS, script], timeout, powerShellEnv());
var gpuLoopScript = (parentPid) => `
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  if (-not (Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue)) { exit }
  $e = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter "Name LIKE '%engtype_3D'" | Select-Object Name, UtilizationPercentage)
  $m = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Select-Object Name, DedicatedUsage)
  [Console]::Out.WriteLine((@{ engines = $e; memory = $m } | ConvertTo-Json -Compress -Depth 3))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 2
}
`;
var createGpuLoop = () => {
  let child = null;
  let line = null;
  let missing = false;
  let waiters = [];
  const wake = () => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending)
      resolve();
  };
  const start = (candidates) => {
    const [command, ...rest] = candidates;
    if (!command) {
      missing = true;
      wake();
      return;
    }
    const proc = spawn(command, [...POWERSHELL_ARGS, gpuLoopScript(process.pid)], {
      env: powerShellEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    });
    child = proc;
    proc.once("error", (error) => {
      if (child !== proc)
        return;
      child = null;
      if ("code" in error && error.code === "ENOENT")
        start(rest);
      else
        wake();
    });
    proc.once("exit", () => {
      if (child === proc)
        child = null;
      wake();
    });
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (next) => {
        if (!next.trim().startsWith("{"))
          return;
        line = next;
        wake();
      });
    }
  };
  return {
    latest: async (waitMs) => {
      if (missing)
        return { missing: true };
      if (!child) {
        line = null;
        start(POWERSHELL);
      }
      if (line === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            waiters = waiters.filter((waiter) => waiter !== done);
            resolve();
          }, waitMs);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.push(done);
        });
      }
      if (missing)
        return { missing: true };
      return line === null ? { missing: false } : { line };
    },
    stop: () => {
      const proc = child;
      child = null;
      line = null;
      proc?.kill();
    }
  };
};

// src/service/collectors/disks.ts
var WINDOWS_DISKS = 'Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID, VolumeName, Size, FreeSpace | ConvertTo-Json -Compress';
var WINDOWS_TIMEOUT_MS = 1e4;
var DF = ["/bin/df", "/usr/bin/df", "df"];
var readDf = async () => {
  const local = await run(DF, ["-kPl"]);
  if (local.ok)
    return local;
  const all = await run(DF, ["-kP"]);
  if (all.ok)
    return all;
  return unavailable(all.missing ? "tool-missing" : "failed", "df");
};
var readDisks = async (platform, container) => {
  if (platform === "win32") {
    const result = await runPowerShell(WINDOWS_DISKS, WINDOWS_TIMEOUT_MS);
    if (!result.ok)
      return unavailable(result.missing ? "tool-missing" : "failed", "powershell");
    return parseWindowsDisks(result.stdout) ?? unavailable("failed");
  }
  if (platform === "darwin" || platform === "linux") {
    const df = await readDf();
    if (!("ok" in df))
      return df;
    const rows = parseDf(df.stdout);
    if (rows.length === 0)
      return unavailable("failed");
    return platform === "darwin" ? darwinDisks(rows) : linuxDisks(rows, container);
  }
  return unavailable("unsupported");
};

// src/service/collectors/gpu.ts
import { readdir as readdir2 } from "node:fs/promises";

// src/service/collectors/parse-gpu.ts
var MIB2 = 1024 * 1024;
var NO_SENSORS = { temperature: null, power: null, powerLimit: null };
var percent = (value) => value === null || !Number.isFinite(value) ? null : Math.min(100, Math.max(0, value));
var numberOrNull = (text) => {
  if (text === undefined)
    return null;
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) ? value : null;
};
var parseIoreg = (text) => {
  const devices = [];
  for (const block of text.split(/^\+-o /m).slice(1)) {
    const stats = /"PerformanceStatistics" = \{([^}]*)\}/.exec(block)?.[1];
    if (stats === undefined)
      continue;
    const read = (key) => {
      const match = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\%]/g, "\\$&")}"=(\\d+)`).exec(stats);
      return match?.[1] ? Number(match[1]) : null;
    };
    const model = /"model" = (?:"([^"]+)"|<"([^"]+)">)/.exec(block);
    const className = /^(\S+)/.exec(block)?.[1] ?? "GPU";
    devices.push({
      name: model?.[1] ?? model?.[2] ?? className,
      utilization: percent(read("Device Utilization %") ?? read("GPU Activity(%)")),
      memUsed: read("In use system memory") ?? read("vramUsedBytes"),
      memTotal: null,
      ...NO_SENSORS
    });
  }
  return devices;
};
var parseNvidiaSmi = (text) => {
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim())
      continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 7)
      continue;
    const powerLimit = numberOrNull(parts.pop());
    const power = numberOrNull(parts.pop());
    const temperature = numberOrNull(parts.pop());
    const total = numberOrNull(parts.pop());
    const used = numberOrNull(parts.pop());
    const utilization = numberOrNull(parts.pop());
    devices.push({
      name: parts.join(", ") || "NVIDIA GPU",
      utilization: percent(utilization),
      memUsed: used === null ? null : used * MIB2,
      memTotal: total === null ? null : total * MIB2,
      temperature,
      power,
      powerLimit
    });
  }
  return devices;
};
var parseAmdCards = (cards) => cards.filter((card) => card.vendor?.trim() === "0x1002" && card.busy !== null).map((card) => ({
  name: `AMD GPU (${card.card})`,
  utilization: percent(numberOrNull(card.busy ?? undefined)),
  memUsed: numberOrNull(card.vramUsed ?? undefined),
  memTotal: numberOrNull(card.vramTotal ?? undefined),
  ...NO_SENSORS
}));
var asArray = (value) => {
  if (Array.isArray(value))
    return value;
  return value === null || value === undefined ? [] : [value];
};
var LUID = /luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i;
var toNumber = (value) => {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : null;
  if (typeof value === "string")
    return numberOrNull(value);
  return null;
};
var toName = (value) => typeof value === "string" ? value : null;
var parseWindowsGpu = (line) => {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null)
    return null;
  const record = (value, key) => typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
  const luidOf = (value) => LUID.exec(toName(record(value, "Name")) ?? "")?.[1]?.toLowerCase() ?? null;
  const adapters = new Map;
  for (const engine of asArray(record(parsed, "engines"))) {
    const luid = luidOf(engine);
    const value = toNumber(record(engine, "UtilizationPercentage"));
    if (!luid || value === null)
      continue;
    const entry = adapters.get(luid) ?? { utilization: 0, memUsed: null };
    entry.utilization += value;
    adapters.set(luid, entry);
  }
  for (const row of asArray(record(parsed, "memory"))) {
    const luid = luidOf(row);
    const value = toNumber(record(row, "DedicatedUsage"));
    const entry = luid ? adapters.get(luid) : undefined;
    if (!entry || value === null)
      continue;
    entry.memUsed = (entry.memUsed ?? 0) + value;
  }
  const devices = [...adapters.entries()].sort(([left], [right]) => left.localeCompare(right));
  return devices.map(([, entry], index) => ({
    name: devices.length === 1 ? "GPU" : `GPU ${index + 1}`,
    utilization: percent(entry.utilization),
    memUsed: entry.memUsed,
    memTotal: null,
    ...NO_SENSORS
  }));
};

// src/service/collectors/gpu.ts
var NVIDIA_ARGS = ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit", "--format=csv,noheader,nounits"];
var WINDOWS_FIRST_SAMPLE_MS = 8000;
var found = (devices) => devices.length > 0 ? { status: "ok", devices } : unavailable("no-device");
var readNvidia = async (commands) => {
  const result = await run(commands, NVIDIA_ARGS);
  if (!result.ok)
    return { missing: result.missing };
  return { devices: parseNvidiaSmi(result.stdout) };
};
var readAmdCards = async () => {
  const entries = await readdir2("/sys/class/drm").catch(() => []);
  const cards = entries.filter((name) => /^card\d+$/.test(name));
  return Promise.all(cards.map(async (card) => {
    const base = `/sys/class/drm/${card}/device`;
    const [vendor, busy, vramUsed, vramTotal] = await Promise.all([
      readText(`${base}/vendor`),
      readText(`${base}/gpu_busy_percent`),
      readText(`${base}/mem_info_vram_used`),
      readText(`${base}/mem_info_vram_total`)
    ]);
    return { card, vendor, busy, vramUsed, vramTotal };
  }));
};
var createGpuCollector = (platform) => {
  if (platform === "darwin") {
    return {
      read: async () => {
        const result = await run(["/usr/sbin/ioreg", "ioreg"], ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]);
        if (!result.ok)
          return unavailable(result.missing ? "tool-missing" : "failed", "ioreg");
        return found(parseIoreg(result.stdout));
      },
      stop: () => {
        return;
      }
    };
  }
  if (platform === "linux") {
    return {
      read: async () => {
        const nvidia = await readNvidia(["nvidia-smi", "/usr/bin/nvidia-smi"]);
        if ("devices" in nvidia && nvidia.devices.length > 0)
          return { status: "ok", devices: nvidia.devices };
        const amd = parseAmdCards(await readAmdCards());
        if (amd.length > 0)
          return { status: "ok", devices: amd };
        if ("missing" in nvidia && !nvidia.missing)
          return unavailable("failed", "nvidia-smi");
        return unavailable("no-device");
      },
      stop: () => {
        return;
      }
    };
  }
  if (platform === "win32") {
    const loop = createGpuLoop();
    let useNvidia = true;
    return {
      read: async () => {
        if (useNvidia) {
          const nvidia = await readNvidia(NVIDIA_SMI_WIN32);
          if ("devices" in nvidia && nvidia.devices.length > 0)
            return { status: "ok", devices: nvidia.devices };
          if ("missing" in nvidia && nvidia.missing)
            useNvidia = false;
        }
        const sample = await loop.latest(WINDOWS_FIRST_SAMPLE_MS);
        if ("missing" in sample)
          return sample.missing ? unavailable("tool-missing", "powershell") : unavailable("failed");
        const devices = parseWindowsGpu(sample.line);
        return devices === null ? unavailable("failed") : found(devices);
      },
      stop: () => {
        useNvidia = true;
        loop.stop();
      }
    };
  }
  return { read: async () => unavailable("unsupported"), stop: () => {
    return;
  } };
};

// src/service/collectors/network.ts
import { execFile as execFile2 } from "node:child_process";

// src/service/collectors/parse-network.ts
var NETWORK_TYPE = /^(cifs|smb3|nfs|nfs4)$/;
var parseNetworkMounts = (text) => {
  const mounts = [];
  for (const line of text.split(`
`)) {
    const [, mount, type] = line.split(" ");
    if (mount && type && NETWORK_TYPE.test(type))
      mounts.push(unescapeMount(mount));
  }
  return mounts;
};
var parentOf = (mount) => mount.slice(0, mount.lastIndexOf("/")) || "/";
var nameOf = (mounts) => {
  const [only] = mounts;
  if (only !== undefined && mounts.length === 1)
    return only;
  const counts = new Map;
  for (const mount of mounts)
    counts.set(parentOf(mount), (counts.get(parentOf(mount)) ?? 0) + 1);
  const parent = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
  return `${parent === "/" ? "" : parent}/…`;
};
var networkVolumes = (rows) => {
  const groups = [];
  for (const row of rows) {
    if (row.size <= 0)
      continue;
    const group = groups.find((item) => item.row.size === row.size && Math.abs(item.row.used - row.used) < row.size / 1000);
    if (group)
      group.mounts.push(row.mount);
    else
      groups.push({ row, mounts: [row.mount] });
  }
  const leadsToOthers = (mount) => rows.some((row) => row.mount.startsWith(`${mount}/`));
  return groups.filter((group) => !group.mounts.every(leadsToOthers)).map(({ row, mounts }) => ({
    name: nameOf(mounts),
    mounts: mounts.sort((a, b) => a.localeCompare(b)),
    used: row.used,
    total: row.used + row.available
  })).sort((a, b) => a.name.localeCompare(b.name));
};
var parseCifsStats = (text) => {
  const shares = new Map;
  let share = null;
  for (const line of text.split(`
`)) {
    const heading = /^\d+\) (\\\\.+?)\s*$/.exec(line);
    if (heading?.[1]) {
      share = heading[1];
      continue;
    }
    const bytes = /^Bytes read: (\d+)\s+Bytes written: (\d+)/.exec(line);
    if (!share || !bytes)
      continue;
    const sum = shares.get(share) ?? { read: 0, written: 0 };
    shares.set(share, { read: sum.read + Number(bytes[1]), written: sum.written + Number(bytes[2]) });
  }
  return shares;
};
var trafficRate = (previous, next, elapsedMs) => {
  if (elapsedMs <= 0)
    return null;
  let read = 0;
  let written = 0;
  for (const [share, after] of next) {
    const before = previous.get(share);
    if (!before || after.read < before.read || after.written < before.written)
      continue;
    read += after.read - before.read;
    written += after.written - before.written;
  }
  return { readBytes: read * 1000 / elapsedMs, writeBytes: written * 1000 / elapsedMs };
};

// src/service/collectors/network.ts
var DF_TIMEOUT_MS = 1e4;
var BASELINE_MAX_MS = 30000;
var dfOf = (mounts) => new Promise((resolve) => {
  execFile2("/bin/df", ["-kP", "--", ...mounts], { timeout: DF_TIMEOUT_MS, killSignal: "SIGKILL" }, (_error, stdout) => resolve(stdout));
});
var createNetworkCollector = (platform, now, df = dfOf, read = readText) => {
  if (platform !== "linux")
    return { read: async () => unavailable("unsupported") };
  let volumes = null;
  let askedAt = -Infinity;
  let asking = false;
  let previous = null;
  const refresh = (mounts) => {
    if (asking || now() - askedAt < NETWORK_INTERVAL_MS)
      return;
    asking = true;
    askedAt = now();
    df(mounts).then((stdout) => {
      const items = networkVolumes(parseDf(stdout));
      if (items.length > 0)
        volumes = { items, at: now() };
    }).catch(() => {
      return;
    }).finally(() => {
      asking = false;
    });
  };
  return {
    read: async () => {
      const mounts = parseNetworkMounts(await read("/proc/self/mounts") ?? "");
      if (mounts.length === 0) {
        volumes = null;
        return unavailable("no-device");
      }
      refresh(mounts);
      const text = await read("/proc/fs/cifs/Stats");
      const next = text === null ? null : { shares: parseCifsStats(text), at: now() };
      const before = previous;
      previous = next;
      const rate = before && next && next.at - before.at <= BASELINE_MAX_MS ? trafficRate(before.shares, next.shares, next.at - before.at) : null;
      const fresh = volumes && now() - volumes.at < NETWORK_STALE_MS;
      if (!fresh && !volumes && now() - askedAt < DF_TIMEOUT_MS)
        return unavailable("no-device");
      if (!fresh || !volumes)
        return unavailable("failed");
      return { status: "ok", volumes: volumes.items, readBytes: rate?.readBytes ?? null, writeBytes: rate?.writeBytes ?? null };
    }
  };
};

// src/service/collectors/processes.ts
import { readdir as readdir3 } from "node:fs/promises";

// src/service/collectors/parse-processes.ts
var MIB3 = 1024 * 1024;
var MAX_LABEL = 48;
var INTERPRETER = /^(python[\d.]*|node|bun|deno|ruby|perl|bash|sh|zsh)$/;
var parsePidStat = (text) => {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open)
    return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const ticks = Number(fields[11]) + Number(fields[12]);
  const startTime = Number(fields[19]);
  if (!Number.isFinite(ticks) || !Number.isFinite(startTime))
    return null;
  return { comm: text.slice(open + 1, close), ticks, startTime };
};
var parseTotalTicks = (text) => {
  const line = /^cpu +(.+)$/m.exec(text)?.[1];
  if (!line)
    return null;
  const total = line.trim().split(/\s+/).slice(0, 8).reduce((sum, value) => sum + Number(value), 0);
  return Number.isFinite(total) ? total : null;
};
var baseName = (path) => path.slice(path.lastIndexOf("/") + 1);
var processLabel = (comm, cmdline) => {
  const args = cmdline.split("\x00").filter((arg) => arg !== "");
  const first = args[0];
  if (!first)
    return comm;
  const program = args.length === 1 ? baseName(first.split(/\s+[-/]/)[0] ?? first) : baseName(first);
  let label = program || comm;
  if (INTERPRETER.test(program)) {
    for (let index = 1;index < args.length; index++) {
      const arg = args[index] ?? "";
      if (arg === "-c" || arg === "-e")
        break;
      if (arg === "-m") {
        label = `${program} ${args[index + 1] ?? ""}`.trim();
        break;
      }
      if (arg.startsWith("-"))
        continue;
      label = `${program} ${baseName(arg)}`;
      break;
    }
  }
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label;
};
var topCpu = (rows, limit) => {
  const groups = new Map;
  for (const { name, percent } of rows) {
    const group = groups.get(name) ?? { name, count: 0, percent: 0 };
    group.count += 1;
    group.percent += percent;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => b.percent - a.percent).slice(0, limit);
};
var topGpu = (rows, limit) => {
  const groups = new Map;
  for (const { name, memory } of rows) {
    const group = groups.get(name) ?? { name, count: 0, memory: null };
    group.count += 1;
    if (memory !== null)
      group.memory = (group.memory ?? 0) + memory;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0)).slice(0, limit);
};
var parseComputeApps = (text) => {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s*,\s*(.+?)\s*$/.exec(line);
    if (!match?.[1])
      continue;
    const memory = Number(match[2]);
    rows.push({ pid: Number(match[1]), memory: Number.isFinite(memory) ? memory * MIB3 : null });
  }
  return rows;
};

// src/service/collectors/processes.ts
var PRIME_MS = 500;
var BASELINE_MAX_MS2 = 30000;
var MIN_PERCENT = 0.05;
var createProcessCollector = (platform, now, wait) => {
  if (platform !== "linux")
    return { read: async () => unavailable("unsupported") };
  let previous = null;
  let running = null;
  const readAll = async () => {
    const total = parseTotalTicks(await readText("/proc/stat") ?? "");
    if (total === null)
      return null;
    const pids = (await readdir3("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name));
    const processes = new Map;
    await Promise.all(pids.map(async (pid) => {
      const stat = parsePidStat(await readText(`/proc/${pid}/stat`) ?? "");
      if (stat)
        processes.set(Number(pid), stat);
    }));
    return { at: now(), total, processes };
  };
  const labelOf = async (pid, comm) => processLabel(comm, await readText(`/proc/${pid}/cmdline`) ?? "");
  const readGpu = async () => {
    const result = await run(["nvidia-smi", "/usr/bin/nvidia-smi"], ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]);
    if (!result.ok)
      return [];
    const rows = await Promise.all(parseComputeApps(result.stdout).map(async ({ pid, memory }) => {
      const stat = parsePidStat(await readText(`/proc/${pid}/stat`) ?? "");
      return { name: await labelOf(pid, stat?.comm ?? `PID ${pid}`), memory };
    }));
    return topGpu(rows, PROCESS_LIMIT);
  };
  const measure = async () => {
    if (!previous || now() - previous.at > BASELINE_MAX_MS2) {
      previous = await readAll();
      await wait(PRIME_MS);
    }
    const before = previous;
    const [after, gpu] = await Promise.all([readAll(), readGpu()]);
    previous = after;
    if (!before || !after || after.total <= before.total)
      return unavailable("failed");
    const busy = [];
    for (const [pid, process2] of after.processes) {
      const old = before.processes.get(pid);
      const base = old?.startTime === process2.startTime ? old.ticks : 0;
      const percent = Math.min(100, (process2.ticks - base) / (after.total - before.total) * 100);
      if (percent >= MIN_PERCENT)
        busy.push({ pid, comm: process2.comm, percent });
    }
    const rows = await Promise.all(busy.map(async ({ pid, comm, percent }) => ({ name: await labelOf(pid, comm), percent })));
    return { status: "ok", cpu: topCpu(rows, PROCESS_LIMIT), gpu };
  };
  return {
    read: () => {
      running ??= measure().finally(() => {
        running = null;
      });
      return running;
    }
  };
};

// src/service/env.ts
import { existsSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
var currentPlatform = () => {
  const value = process.platform;
  return value === "darwin" || value === "linux" || value === "win32" ? value : "other";
};
var CONTAINER_CGROUP = /(docker|kubepods|containerd|libpod|lxc)/;
var looksLikeContainer = (input) => input.dockerenv || input.containerenv || CONTAINER_CGROUP.test(input.initCgroup ?? "");
var detectContainer = async (platform) => {
  if (platform !== "linux")
    return false;
  const initCgroup = await readFile2("/proc/1/cgroup", "utf8").catch(() => null);
  return looksLikeContainer({
    dockerenv: existsSync("/.dockerenv"),
    containerenv: existsSync("/run/.containerenv"),
    initCgroup
  });
};

// src/service/history.ts
import { appendFile, readFile as readFile3, rename, writeFile } from "node:fs/promises";
var MINUTE_MS = 60000;
var MINUTES = LONG_HISTORY_MS / MINUTE_MS;
var KEYS = ["cpu", "memory", "gpu", "io"];
var historyFile = (path) => ({
  read: () => readFile3(path, "utf8").catch(() => ""),
  append: (text) => appendFile(path, text, { mode: 384 }),
  replace: async (text) => {
    await writeFile(`${path}.tmp`, text, { mode: 384 });
    await rename(`${path}.tmp`, path);
  }
});
var isValue = (value) => value === null || typeof value === "number" && Number.isFinite(value);
var parseHistory = (text) => {
  const points = [];
  for (const line of text.split(`
`)) {
    if (!line)
      continue;
    try {
      const row = JSON.parse(line);
      if (typeof row !== "object" || row === null)
        continue;
      const at = Reflect.get(row, "at");
      if (typeof at !== "number" || !KEYS.every((key) => isValue(Reflect.get(row, key))))
        continue;
      points.push(row);
    } catch {}
  }
  return points;
};
var average = (values) => {
  const known = values.filter((value) => value !== null);
  if (known.length === 0)
    return null;
  return Math.round(known.reduce((sum, value) => sum + value, 0) / known.length * 10) / 10;
};
var averageAll = (rows) => ({
  cpu: average(rows.map((row) => row.cpu)),
  memory: average(rows.map((row) => row.memory)),
  gpu: average(rows.map((row) => row.gpu)),
  io: average(rows.map((row) => row.io))
});
var foldHistory = (points, now) => {
  const step = LONG_HISTORY_MS / LONG_HISTORY_POINTS;
  const start = (Math.floor(now / step) + 1) * step - LONG_HISTORY_MS;
  const steps = Array.from({ length: LONG_HISTORY_POINTS }, () => []);
  for (const point of points)
    steps[Math.floor((point.at - start) / step)]?.push(point);
  const folded = steps.map(averageAll);
  return {
    status: "ok",
    cpu: folded.map((row) => row.cpu),
    memory: folded.map((row) => row.memory),
    gpu: folded.map((row) => row.gpu),
    io: folded.map((row) => row.io)
  };
};
var createHistory = (file, now) => {
  let points = [];
  let minute = 0;
  let samples = [];
  let linesInFile = 0;
  let writing = Promise.resolve();
  let warned = false;
  const serialize = (rows) => rows.map((row) => `${JSON.stringify(row)}
`).join("");
  const trim = () => {
    const oldest = now() - LONG_HISTORY_MS;
    points = points.filter((point) => point.at >= oldest && point.at <= now());
  };
  const write = (job) => {
    writing = writing.then(job).catch((error) => {
      if (!warned)
        console.error("History could not be saved:", error);
      warned = true;
    });
  };
  const closeMinute = () => {
    if (samples.length === 0)
      return;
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
      linesInFile = points.length;
      const kept = serialize(points);
      if (kept !== text)
        write(() => file.replace(kept));
    },
    add: (stats) => {
      const current = Math.floor(stats.sampledAt / MINUTE_MS) * MINUTE_MS;
      if (current !== minute) {
        closeMinute();
        minute = current;
      }
      const { cpu, memory } = stats;
      samples.push({
        cpu: cpu.status === "ok" ? cpu.total : null,
        memory: memory.status === "ok" && memory.total > 0 ? memory.used / memory.total * 100 : null,
        gpu: busiestGpu(stats.gpus),
        io: busiestDisk(stats.io)?.busy ?? null
      });
    },
    read: () => {
      trim();
      const open = samples.length > 0 ? [{ at: minute, ...averageAll(samples) }] : [];
      return foldHistory([...points, ...open], now());
    }
  };
};

// src/service/warnings.ts
var SUSTAINED_SAMPLES = 30;
var sustainedHigh = (history) => {
  if (history.length < SUSTAINED_SAMPLES)
    return false;
  return history.slice(-SUSTAINED_SAMPLES).every((value) => value !== null && value >= WARN_PERCENT);
};
var evaluateWarnings = (input) => {
  const warnings = [];
  if (input.cpu.status === "ok" && sustainedHigh(input.cpuHistory)) {
    warnings.push({ kind: "cpu", target: null, level: "warn" });
  }
  if (input.memory.status === "ok" && input.memory.total > 0) {
    const level = levelForPercent(input.memory.used / input.memory.total * 100);
    if (level)
      warnings.push({ kind: "memory", target: null, level });
  }
  if (sustainedHigh(input.gpuHistory)) {
    warnings.push({ kind: "gpu", target: null, level: "warn" });
  }
  if (input.disks.status === "ok") {
    for (const disk of input.disks.items) {
      const level = levelForPercent(diskPercent(disk));
      if (level)
        warnings.push({ kind: "disk", target: disk.mount, level });
    }
  }
  return warnings;
};

// src/service/sampler.ts
var PRIME_MS2 = 500;
var freshSource = () => ({ value: unavailable("failed"), lastGood: null, failures: 0, retryAt: 0 });
var settle = (source, result, now) => {
  if (result.status === "ok") {
    source.value = result;
    source.lastGood = result;
    source.failures = 0;
    source.retryAt = 0;
    return;
  }
  if (result.reason === "failed") {
    source.failures += 1;
    if (source.failures < FAILURES_BEFORE_UNAVAILABLE) {
      source.value = source.lastGood ?? result;
      return;
    }
  }
  source.value = result;
  source.lastGood = null;
  source.retryAt = now + RETRY_UNAVAILABLE_MS;
};
var safely = async (read) => {
  try {
    return await read();
  } catch {
    return unavailable("failed");
  }
};
var due = (source, now) => source.retryAt <= now;
var pushHistory = (history, value) => {
  history.push(value);
  if (history.length > HISTORY_LENGTH)
    history.splice(0, history.length - HISTORY_LENGTH);
};
var createSampler = (deps) => {
  let generation = 0;
  let mode = "stopped";
  let lastRequest = 0;
  let cancelTimer = null;
  let first = null;
  let snapshot = null;
  let cpu = freshSource();
  let memory = freshSource();
  let gpu = freshSource();
  let disks = freshSource();
  let io = freshSource();
  let disksDueAt = 0;
  let cpuHistory = [];
  let gpuHistory = [];
  let ioHistory = [];
  const reset = () => {
    cpu = freshSource();
    memory = freshSource();
    gpu = freshSource();
    disks = freshSource();
    io = freshSource();
    disksDueAt = 0;
    cpuHistory = [];
    gpuHistory = [];
    ioHistory = [];
    snapshot = null;
  };
  const stop = () => {
    generation += 1;
    mode = "stopped";
    first = null;
    cancelTimer?.();
    cancelTimer = null;
    deps.gpu.stop();
    reset();
  };
  const tick = async (current) => {
    const now = deps.now();
    const live = mode === "active";
    const readDisks = live && due(disks, now) && now >= disksDueAt;
    const [cpuResult, memoryResult, gpuResult, ioResult, diskResult, network] = await Promise.all([
      due(cpu, now) ? safely(deps.cpuMem.cpu) : null,
      due(memory, now) ? safely(deps.cpuMem.memory) : null,
      due(gpu, now) ? safely(deps.gpu.read) : null,
      due(io, now) ? safely(deps.io.read) : null,
      readDisks ? safely(deps.disks) : null,
      live ? safely(deps.network.read) : unavailable("no-device")
    ]);
    if (current !== generation)
      return;
    const settledAt = deps.now();
    if (cpuResult)
      settle(cpu, cpuResult, settledAt);
    if (memoryResult)
      settle(memory, memoryResult, settledAt);
    if (gpuResult)
      settle(gpu, gpuResult, settledAt);
    if (ioResult)
      settle(io, ioResult, settledAt);
    if (diskResult) {
      settle(disks, Array.isArray(diskResult) ? { status: "ok", items: diskResult, sampledAt: settledAt } : diskResult, settledAt);
      disksDueAt = settledAt + DISK_INTERVAL_MS;
    }
    if (live) {
      pushHistory(cpuHistory, cpu.value.status === "ok" ? cpu.value.total : null);
      pushHistory(gpuHistory, busiestGpu(gpu.value));
      pushHistory(ioHistory, busiestDisk(io.value)?.busy ?? null);
    }
    snapshot = {
      sampledAt: settledAt,
      environment: { platform: deps.platform, container: deps.container },
      cpu: cpu.value,
      memory: memory.value,
      gpus: gpu.value,
      disks: disks.value,
      io: io.value,
      network,
      history: { cpu: [...cpuHistory], gpu: [...gpuHistory], io: [...ioHistory] },
      warnings: evaluateWarnings({
        cpu: cpu.value,
        memory: memory.value,
        disks: disks.value,
        cpuHistory,
        gpuHistory
      })
    };
    deps.onSample?.(snapshot);
  };
  const loop = (current) => {
    cancelTimer = deps.schedule(() => {
      cancelTimer = null;
      if (current !== generation)
        return;
      if (mode === "active" && deps.now() - lastRequest >= IDLE_STOP_MS) {
        stop();
        startBackground();
        return;
      }
      tick(current).finally(() => {
        if (current === generation)
          loop(current);
      });
    }, mode === "active" ? SAMPLE_INTERVAL_MS : BACKGROUND_INTERVAL_MS);
  };
  const start = (next) => {
    mode = next;
    const current = generation;
    return (async () => {
      await Promise.all([deps.cpuMem.prime(), deps.io.prime()].map((primed) => primed.catch(() => {
        return;
      })));
      await deps.wait(PRIME_MS2);
      if (current !== generation)
        return;
      await tick(current);
      if (current === generation)
        loop(current);
    })();
  };
  const startBackground = () => {
    if (deps.background && mode === "stopped")
      start("background");
  };
  return {
    stats: async () => {
      lastRequest = deps.now();
      if (mode !== "active") {
        if (mode === "background")
          stop();
        first = start("active");
      }
      if (first)
        await first;
      if (!snapshot)
        throw new Error("Sampling stopped before the first reading.");
      return snapshot;
    },
    startBackground,
    stop,
    running: () => mode === "active"
  };
};

// src/service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !token) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var platform = currentPlatform();
var container = await detectContainer(platform);
var now = () => Date.now();
var wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var processes = createProcessCollector(platform, now, wait);
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR;
var history = platform === "linux" && dataDir ? createHistory(historyFile(join(dataDir, "history.jsonl")), now) : null;
await history?.load();
var sampler = createSampler({
  now,
  wait,
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  platform,
  container,
  cpuMem: createCpuMemCollector(platform, container, now),
  gpu: createGpuCollector(platform),
  io: createDiskIoCollector(platform, container, now),
  network: createNetworkCollector(platform, now),
  disks: () => readDisks(platform, container),
  background: history !== null,
  onSample: history?.add
});
var send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
var server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
  if (pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }
  if (pathname === "/stats" && req.method === "GET") {
    sampler.stats().then((stats) => send(res, 200, stats), () => send(res, 503, { error: "not-ready" }));
    return;
  }
  if (pathname === "/history" && req.method === "GET") {
    send(res, 200, history?.read() ?? unavailable("unsupported"));
    return;
  }
  if (pathname === "/processes" && req.method === "GET") {
    processes.read().then((value) => send(res, 200, value), () => send(res, 503, { error: "not-ready" }));
    return;
  }
  send(res, 404, { error: "not-found" });
});
var shutdown = () => {
  sampler.stop();
  server.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
server.listen(port, "127.0.0.1");
sampler.startBackground();
