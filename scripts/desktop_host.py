"""Launch the installed Electron application with a disposable DSH and Chromium profile."""
import contextlib
import json
import os
import shutil
import subprocess
import time


@contextlib.contextmanager
def desktop(host):
    root = host.root
    desktop_profile = root / "data/profiles/desktop"
    if not desktop_profile.exists():
        if os.name == "nt":
            subprocess.run([host.dsh, "plugin", "--profile", "desktop", "add", str(host.tarball), "--ignore-scripts", "--offline"],
                           cwd=host.work, env=host.env, check=True, stdout=subprocess.DEVNULL)
        else:
            shutil.copytree(root / "data/profiles/web", desktop_profile)
    manifest = desktop_profile / "package.json"
    package = json.loads(manifest.read_text())
    package["name"] = "dsh-profile-desktop"
    manifest.write_text(json.dumps(package))
    (root / "data/cordis.patch.yml").write_text(host.overlay.read_text())
    user_data = root / "electron"
    binary = os.environ.get("DSH_TEST_DESKTOP_EXE", "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness")
    (user_data / "DevToolsActivePort").unlink(missing_ok=True)
    with (root / "desktop.log").open("w") as log:
        proc = subprocess.Popen([binary, f"--user-data-dir={user_data}", "--remote-debugging-port=0",
                                 "--remote-debugging-address=127.0.0.1",
                                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
                                env={**host.env, "HTTPS_PROXY": "http://127.0.0.1:1"},
                                cwd=host.work, stdout=log, stderr=log)
        try:
            port = user_data / "DevToolsActivePort"
            for _ in range(200):
                if port.exists(): break
                if proc.poll() is not None: raise RuntimeError(f"Isolated DSH Desktop stopped during startup (exit {proc.returncode})")
                time.sleep(0.1)
            else: raise RuntimeError("DSH Desktop debugging port did not open")
            yield {"port": port.read_text().splitlines()[0]}
        finally:
            if os.name == "nt" and proc.poll() is None:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL)
            else:
                proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
