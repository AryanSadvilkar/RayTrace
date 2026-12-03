# RayTrace on Windows

Windows is **experimental** for local sandboxes. This guide explains why native
Windows does not download Lima, how to set up and run local sandboxes inside
**WSL2**, and how to use **cloud sandboxes** directly from native Windows.

## Why native Windows does not download Lima

Local sandboxes (`raytrace sandbox create --local`) run containers inside a
Linux VM managed by [Lima](https://lima-vm.io) (`limactl`).

- **No native Windows Lima build:** Lima has no native Windows release that
  RayTrace can manage for local sandboxes. RayTrace only pins and downloads
  Lima releases for macOS and Linux.
- **Early refusal on native Windows:** When you run `raytrace sandbox create
  --local` in native Windows (PowerShell or `cmd.exe`), RayTrace checks your
  WSL2 state and stops immediately before attempting any Lima download or setup,
  telling you the exact next step for your machine.
- **`raytrace doctor` on native Windows:** Reports your Windows platform status
  and checks `wsl.exe` (`--status` and `-l -v`) to tell you whether WSL2 needs
  to be installed, whether a Linux distribution is missing, or which WSL2
  distribution to open.

Everything else that does not require a local VM — `raytrace setup`, the local
proxy and dashboard, MCP, and **cloud sandboxes** ([docs/cloud.md](cloud.md)) —
works on native Windows.

## Path 1: Local sandboxes inside WSL2

Running RayTrace inside a WSL2 Linux distribution behaves like Linux because it
is a real Linux environment.

### 1. Install WSL2

From an **Administrator PowerShell**:

```powershell
wsl --install
```

**Reboot** your machine when Windows asks.

### 2. Install a Linux distribution (if none is installed yet)

If WSL2 is already installed without a Linux distribution (`wsl -l -v` shows no
distributions), install Ubuntu from PowerShell:

```powershell
wsl --install -d Ubuntu
```

Open **Ubuntu** once from the Start Menu (or run `wsl -d Ubuntu`) to create your
Linux username and password.

### 3. Run RayTrace inside WSL2

Open your WSL2 terminal (`wsl -d Ubuntu`), clone or keep your project inside the
WSL2 Linux filesystem (for example under `~/projects/...`, not `/mnt/c/...`),
and install RayTrace inside WSL2:

```sh
# Option A: npm (requires Node.js 22.16 or newer inside WSL2)
npm install -g @raytrace-cli/cli

# Option B: PyPI / uv (bundles its own Node.js)
pip install raytrace-cli
# or: uvx --from raytrace-cli raytrace doctor
```

Verify the environment inside WSL2 with `raytrace doctor`:

```sh
raytrace doctor
```

Install any Linux prerequisites that `doctor` reports (for example QEMU on
Ubuntu/Debian):

```sh
sudo apt update && sudo apt install -y qemu-system
```

Then create and connect to your local sandbox inside WSL2:

```sh
cd ~/your-project
raytrace sandbox create --local
raytrace connect your-project --claude
```

## Troubleshooting WSL2

### Virtualization is disabled in BIOS/UEFI

If `wsl --install` fails or `wsl --status` reports that Virtual Machine Platform
or virtualization is unavailable:

1. Reboot into your PC's BIOS/UEFI settings and enable hardware virtualization
   (**Intel VT-x** or **AMD SVM Mode**).
2. In Windows, ensure **Virtual Machine Platform** and **Windows Subsystem for
   Linux** are enabled, then reboot and run `wsl --update`.

### Distribution is on WSL1 instead of WSL2

Check your WSL version and installed distributions from PowerShell:

```powershell
wsl --status
wsl -l -v
```

If `Default Version` is `1` or your distribution shows `VERSION 1`, upgrade to
WSL2:

```powershell
wsl --set-default-version 2
wsl --set-version Ubuntu 2
```

### systemd, Docker, QEMU, and `/dev/kvm` inside WSL2

- **QEMU & KVM inside WSL2:** Inside WSL2, `raytrace doctor` checks for QEMU
  and `/dev/kvm`. Install QEMU with `sudo apt install qemu-system`. If
  `/dev/kvm` exists but permission is denied, add your WSL2 user to the `kvm`
  group and restart your WSL2 shell:

  ```sh
  sudo usermod -aG kvm "$USER"
  ```

  On Windows 11 with nested virtualization supported, WSL2 exposes `/dev/kvm`.
  If `/dev/kvm` is missing, Lima falls back to software emulation, which is very
  slow — **cloud sandboxes** (Path 2) are usually a better choice on that
  machine.
- **systemd in WSL2:** Recent WSL2 distributions enable `systemd` by default.
  If `systemctl status` fails inside Ubuntu, enable `systemd` by adding the
  following to `/etc/wsl.conf` inside WSL2:

  ```ini
  [boot]
  systemd=true
  ```

  Then run `wsl --shutdown` from PowerShell and reopen Ubuntu.
- **Docker inside WSL2:** RayTrace's local sandbox runs Docker and gVisor
  *inside* the Lima VM (`worker/sandbox/setup.py`), not against Docker Desktop
  on Windows. You do not need Docker Desktop running on the Windows host. If you
  do use Docker Desktop, keep your `raytrace` projects in a real Linux distro
  like `Ubuntu` (not `docker-desktop` or `docker-desktop-data`).
- **Filesystem performance:** Keep repositories inside the WSL2 filesystem (`~`),
  not `/mnt/c`. Lima shares the project folder with the sandbox, and `/mnt/c`
  cross-filesystem I/O is much slower.

## Path 2: Cloud sandboxes from native Windows

If you prefer not to run WSL2 (or your hardware lacks `/dev/kvm` nested
virtualization), use RayTrace cloud sandboxes directly from native Windows:

```sh
raytrace auth login
cd your-project
raytrace sandbox create
raytrace connect <sandbox-id> --claude
```

See [docs/cloud.md](cloud.md) for what gets uploaded, limits, and sandbox
lifecycle commands.

## Reporting what you find

If you run into issues on Windows or WSL2, please open an issue with:

- which path you used (native Windows, WSL2, or cloud) and your Windows version,
- the output of `wsl --status` and `wsl -l -v` (from PowerShell),
- the output of `raytrace doctor` (from native Windows or inside WSL2),
- what worked and what failed (with secrets/tokens removed).
