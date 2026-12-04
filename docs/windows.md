# RayTrace on Windows

RayTrace runs natively on Windows (PowerShell or Windows Terminal), including
`raytrace setup`, the local proxy and dashboard, **cloud sandboxes**
([docs/cloud.md](cloud.md)), and **local sandboxes** (`raytrace sandbox create --local`)
backed automatically by a **WSL2** Linux distribution.

## Native Windows CLI + WSL2 local sandboxes

When a WSL2 Linux distribution (such as Ubuntu) is installed, you can run local
sandbox commands directly from PowerShell or Windows Terminal without launching
the CLI inside WSL first:

1. **Install WSL2 with Ubuntu** (skip if you already have a WSL2 distro):

   ```powershell
   wsl --install -d Ubuntu
   ```

   Reboot if Windows prompts you, then open Ubuntu once to finish creating your
   Linux user account.

2. **Verify WSL2 prerequisites**:

   - **systemd**: Modern Windows 11 WSL2 enables systemd by default. If
     `raytrace doctor` reports that PID 1 is not `systemd`, add the following to
     `/etc/wsl.conf` inside Ubuntu and restart WSL with `wsl --shutdown`:

     ```ini
     [boot]
     systemd=true
     ```

   - **Python 3 and Docker**: Install `python3` and `docker.io` inside your
     WSL2 distribution (or enable Docker Desktop WSL2 integration for it):

     ```powershell
     wsl -d Ubuntu -u root -- apt-get update
     wsl -d Ubuntu -u root -- apt-get install -y python3 docker.io
     ```

3. **Check readiness with `raytrace doctor`**:

   ```powershell
   raytrace doctor
   ```

   RayTrace automatically selects your default WSL2 distribution (or the first
   WSL2 distribution, ignoring `docker-desktop` / `docker-desktop-data`). To pin
   a specific distribution, set `RAYTRACE_WSL_DISTRO`:

   ```powershell
   $env:RAYTRACE_WSL_DISTRO = "Ubuntu-24.04"
   ```

4. **Create and use local sandboxes from PowerShell / Windows Terminal**:

   ```powershell
   cd C:\path\to\your-repo
   raytrace sandbox create --local
   raytrace sandbox list --local
   raytrace connect my-repo --claude
   raytrace sandbox stop my-repo
   raytrace sandbox destroy my-repo
   ```

   On first creation, RayTrace installs gVisor (`runsc`), the evidence
   collector, the DNS forwarder, and the sandbox container image inside your WSL2
   distribution—no separate Lima VM is downloaded. Your Windows project path is
   translated automatically for WSL2 (`/mnt/<drive>/...`), and `raytrace connect`
   opens an interactive terminal directly inside Windows Terminal / PowerShell.

   `raytrace uninstall --purge` removes only RayTrace's containers, images, and
   `/etc/raytace` / `/opt/raytace` / `/var/lib/raytace` state inside WSL2—it
   never deletes your WSL2 distribution.

## Alternative: running inside WSL2 directly

You can also install and run the CLI directly inside Ubuntu (`uvx --from raytrace-cli raytrace doctor` or `npx -y @raytrace-cli/cli@latest doctor`). Keeping very large repositories inside the WSL2 filesystem (`~`) avoids cross-OS filesystem overhead.

## Alternative: cloud sandboxes from native Windows

If WSL2 is not available on your machine, cloud sandboxes work natively with
nothing to install beyond the CLI:

```powershell
raytrace auth login
cd C:\path\to\your-repo
raytrace sandbox create
raytrace connect <sandbox-id> --claude
```

When no WSL2 distribution is installed, `raytrace doctor` and
`raytrace sandbox create --local` report that native Windows cannot run the VM
on its own and print exact `wsl --install` instructions.

See [docs/cloud.md](cloud.md) for cloud sandbox limits and workflow details.
