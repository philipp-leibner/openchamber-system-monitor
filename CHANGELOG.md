# Changelog

## 1.2.0 - 2026-12-29

- Work Status: CPU and disk rows now expand and collapse.
- CPU details show every logical processor with live utilization. Disk details show every local filesystem, while the collapsed disk row summarizes the fullest filesystem.
- Expanded views keep their state and scroll position during live updates and remain keyboard accessible.

## 1.1.0 - 2026-12-29

First independently maintained release. The original MIT license and upstream attribution are retained; see `NOTICE.md`.

Needs OpenChamber 2.7.0 or newer.

- Linux: read and write speed and busy time of every physical disk, with a two-minute chart. The Work Status section shows the busiest disk.
- Work Status: show every local disk instead of only the fullest one. Network volumes remain in the rail panel.
- Linux: a chart of the last 24 hours for CPU, memory, GPU and disk activity. The service keeps running and measures every 10 seconds while no view is open.
- Linux: the processes that use the most CPU and GPU memory.
- Every CPU core has its number and value in the panel. Machines with more than 64 cores keep the narrow bars.
- NVIDIA: temperature and power.
- Linux: network drives (SMB and NFS), one row per volume on the server, and the SMB transfer speed. They do not count as warnings.
- Linux: I/O wait. CPU usage no longer reads too high while cores wait for a disk.

## 1.0.2

- The system disk is called "System (/)" in the panel and in warnings instead of just "/".
- macOS: swap is read every 10 seconds instead of every 2, one process start less per tick.
- Internal: the badge is set from a dedicated hook instead of the render callback.

## 1.0.1

- Windows: disks and GPU now show up. PowerShell hung when started from OpenChamber, because the service environment has no `PSModulePath`.

## 1.0.0

First release.

- Rail panel with CPU (overall, per core, two-minute chart, load average), memory and swap, GPUs and disks.
- Compact System section in the Work Status panel.
- Warnings for full disks and memory and for sustained CPU or GPU load, counted on the rail icon badge.
- macOS, Linux and Windows. Linux containers show their CPU and memory limits.
- All 13 OpenChamber languages.
