"""Launch the installed Electron application with a disposable DSH and Chromium profile."""
import contextlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time


@contextlib.contextmanager
def desktop(host, *, install_from_ui=False):
    root = host.root
    desktop_profile = root / "data/profiles/desktop"
    manifest = desktop_profile / "package.json"
    (root / "data/cordis.patch.yml").write_text(host.overlay.read_text())
    if install_from_ui:
        name = host.package_name
        if not manifest.exists() or name not in json.loads(manifest.read_text())["dsh"]["profile"]["bundles"]:
            with launch(host) as native:
                subprocess.run(["node", str(Path(__file__).with_name("desktop-install.mjs")), native["port"], str(host.tarball)],
                               check=True, timeout=120)
            bundles = json.loads(manifest.read_text())["dsh"]["profile"]["bundles"]
            assert name in bundles, f"The desktop profile did not enable the selected bundle: {bundles}"
    elif not desktop_profile.exists():
        # Timing/stop fixtures need the instrumented copy from their isolated Web profile.
        shutil.copytree(root / "data/profiles/web", desktop_profile)
        package = json.loads(manifest.read_text())
        package["name"] = "dsh-profile-desktop"
        manifest.write_text(json.dumps(package))
    with launch(host) as native:
        yield native


@contextlib.contextmanager
def launch(host):
    root = host.root
    user_data = root / "electron"
    binary = os.environ.get("DSH_TEST_DESKTOP_EXE", "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness")
    (user_data / "DevToolsActivePort").unlink(missing_ok=True)
    with (root / "desktop.log").open("w") as log:
        proc = subprocess.Popen([binary, f"--user-data-dir={user_data}", "--remote-debugging-port=0",
                                 "--remote-debugging-address=127.0.0.1",
                                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
                                env={**host.env, "HTTPS_PROXY": "http://127.0.0.1:1"},
                                cwd=host.work, stdout=log, stderr=log)
        number = None
        try:
            port = user_data / "DevToolsActivePort"
            for _ in range(400):
                # Windows may still hold the new file exclusively during startup.
                try:
                    lines = port.read_text().splitlines()
                    if len(lines) >= 2 and lines[0].isdigit():
                        number = lines[0]
                        break
                except (FileNotFoundError, PermissionError):
                    pass
                if proc.poll() is not None: raise RuntimeError(f"Isolated DSH Desktop stopped during startup (exit {proc.returncode})")
                time.sleep(0.1)
            else: raise RuntimeError("DSH Desktop debugging port did not open")
            yield {"port": number}
        finally:
            try:
                if proc.poll() is None and number is not None:
                    subprocess.run(["node", str(Path(__file__).with_name("desktop-quit.mjs")),
                                    number], check=True, timeout=12)
                    proc.wait(timeout=15)
            finally:
                if proc.poll() is None:
                    if os.name == "nt":
                        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL)
                    else:
                        proc.kill()
                    proc.wait()
