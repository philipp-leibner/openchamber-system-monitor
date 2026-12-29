# System Monitor for OpenChamber

> **Independent continuation.** This project continues the MIT-licensed [original System Monitor](https://github.com/fuchs-alexander/openchamber-system-monitor), whose upstream was archived on 2026-12-28. It is maintained separately by Philipp Simon Leibner. The original copyright and license are retained; see [NOTICE.md](NOTICE.md).

An [OpenChamber](https://github.com/openchamber/openchamber) extension that shows how busy the machine running OpenChamber is: CPU, memory, GPU and disks.

<p>
  <img src="docs/panel.png" alt="System Monitor panel with CPU, memory, GPU and disk usage" width="420">
  <img src="docs/status.png" alt="Compact System section in the Work Status panel" width="300">
</p>

- **Rail panel**: CPU overall and per core with a two-minute chart and load average, memory and swap, every GPU with utilization and memory (NVIDIA: temperature and power), every disk.
- **More on Linux**: disk activity (speed and busy time), I/O wait, the processes that use the most CPU and GPU memory, and charts of the last 24 hours.
- **Work Status section**: compact bars for CPU, memory, the busiest GPU and local disks. CPU and disk rows expand to per-core values and every local filesystem; on Linux the busiest disk I/O stays separate. Network volumes are listed in the rail panel.
- **Badge**: the rail icon counts active warnings, so you notice a full disk without opening anything.
- **Containers**: inside a Linux container it shows the container's CPU and memory limits, marked as *Container*.
- Follows the OpenChamber theme and language (all 13 OpenChamber locales).

## Install

You need OpenChamber 2.7.0 or newer, on desktop or web. VS Code and mobile do not load extensions.

1. Open **Settings → Extensions**.
2. Paste `https://github.com/philipp-leibner/openchamber-system-monitor` and click **add**.
3. Allow the local service when asked (see below for why).

OpenChamber offers an **Update** button when a newer version is published here. To pin a version, add it to the URL: `…/openchamber-system-monitor#v1.2.0`.

## What it measures, and where

Everything is measured on the machine where the OpenChamber **server** runs. If you are connected to a remote server, you see that server's load.

| | macOS | Linux | Windows |
|---|---|---|---|
| CPU | `os.cpus()` | `/proc/stat`, cgroup limit in a container | `os.cpus()` |
| Load average | `os.loadavg()` | `os.loadavg()` | – (Windows has none) |
| Memory | `vm_stat` (like Activity Monitor), `sysctl vm.swapusage` | `/proc/meminfo`, cgroup limit in a container | `os.totalmem()` / `os.freemem()` |
| GPU | `ioreg` (Apple Silicon and Intel) | `nvidia-smi`, AMD via `/sys/class/drm` | `nvidia-smi`, otherwise WMI GPU performance counters |
| Disks | `df`, APFS volumes folded into their container | `df`, real filesystems only | `Win32_LogicalDisk` |
| Disk activity, I/O wait | – | `/proc/diskstats`, `/proc/stat`; not in a container | – |
| Network drives | – | `df` once a minute, `/proc/fs/cifs/Stats` | – |
| Processes | – | `/proc/<pid>`, `nvidia-smi` | – |
| Last 24 hours | – | one averaged point per minute | – |

Processes with the same name share a row. For Python, Node and other interpreters the row also names the script. The service never sends other command-line arguments to the panel, because they can hold secrets.

Network drives show one row per volume on the server, even if many of its shares are mounted. The name is the folder most of them are in, and the tooltip lists all. A server that does not answer never delays the other values.

A value the system does not provide is shown as *not available*, never as 0.

## Warnings

| | Warning | Critical |
|---|---|---|
| Disk | 90 % full | 95 % full |
| Memory | 90 % used | 95 % used |
| CPU, GPU | 90 % or more for a full minute | – |

The badge on the rail icon shows how many warnings are active. OpenChamber clears it when you open the panel; it comes back when the set of warnings changes.

## Why it needs a local service

The panel runs in a sandboxed iframe that cannot read anything from the system. A small Node service in this package does the measuring. OpenChamber starts it with its own runtime, on `127.0.0.1` only, and passes the panel's requests through.

The service only reads. It runs these commands, depending on the system: `df`, `ioreg`, `vm_stat`, `sysctl`, `nvidia-smi`, `powershell`. It measures every 2 seconds while a panel or the status section asks. 30 seconds after the last request it goes idle on macOS and Windows. On Linux it goes on every 10 seconds for the 24-hour charts and saves one line per minute to `history.jsonl` in the extension's data folder (under 1 MB). OpenChamber deletes that folder with the extension.

## Known limits

- The badge updates while the Work Status panel is visible, because that section does the asking. With it closed, the badge keeps its last state.
- On Windows without an NVIDIA card, GPU memory shows as *in use* only. Windows does not report the total reliably.
- Container detection covers Linux containers (Docker, Podman, Kubernetes). Docker Desktop on macOS and Windows runs a Linux VM, so the extension inside it sees that VM.
- On Apple Silicon, GPU memory is shared with the CPU, so there is no separate total.

## Development

Needs [Bun](https://bun.sh) and Node 22+.

```bash
bun install
bun run check            # typecheck, tests, build
node scripts/smoke.mjs   # start the built service and check a real /stats answer
bun run preview          # both frames in a normal browser, with a light/dark and language switch
```

Install your working copy with **Settings → Extensions → add** and the folder path. After `bun run build`, reload the OpenChamber window. A changed service picks up the new code after OpenChamber restarts it.

`dist/` is committed so that installing from the git URL works without a build step. See [AGENTS.md](AGENTS.md) for the layout and rules.

### Releases

The current release is `1.2.0`. For future releases, update `package.json` and `CHANGELOG.md`, run `bun run check`, and commit the rebuilt `dist/`. Push a `vX.Y.Z` tag after the checks pass; CI also runs for `v*` tags. Create the GitHub release from the tagged commit.

## License

[MIT](LICENSE). The original copyright and license notice are preserved. See [NOTICE.md](NOTICE.md) for the upstream attribution and the independent continuation.
