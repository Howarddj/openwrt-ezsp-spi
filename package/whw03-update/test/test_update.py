#!/usr/bin/env python3
"""Tests for whw03-update against a mock GitHub API.

Usage: python3 test_update.py <ucode-binary>

Runs the script as the wrapper does: ucode -- whw03-update.uc ARGS.

The script runs under a host ucode (build the commit OpenWrt ships, with the
fs and digest modules). uclient-fetch is replaced by curl and sysupgrade by a
stub that logs its arguments.
"""
import hashlib, http.server, json, os, shutil, subprocess, sys, threading

UCODE = sys.argv[1]
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "files", "whw03-update.uc")
T = "/tmp/whw03-update-test"
shutil.rmtree(T, ignore_errors=True)
os.makedirs(f"{T}/bin")

IMG = {"linksys_whw03v2": b"V2-IMAGE" * 1000, "linksys_whw03": b"V1-IMAGE" * 1000}
ROUTES = {}
state = {"bad_sum": False, "rate_limited": False}

def asset_url(tag, name): return f"http://127.0.0.1:{PORT}/dl/{tag}/{name}"

def release(tag, pre, date):
    assets, sums = [], ""
    for dev, data in IMG.items():
        name = f"openwrt-ipq40xx-generic-{dev}-squashfs-sysupgrade.bin"
        assets.append({"name": name, "size": len(data), "browser_download_url": asset_url(tag, name)})
        assets.append({"name": f"openwrt-ipq40xx-generic-{dev}.manifest", "size": 1,
                       "browser_download_url": asset_url(tag, "m")})
        ROUTES[f"/dl/{tag}/{name}"] = data
        sums += f"{hashlib.sha256(data).hexdigest()}  {name}\n"
    ROUTES[f"/dl/{tag}/sha256sums"] = sums.encode()
    assets.append({"name": "sha256sums", "size": len(sums), "browser_download_url": asset_url(tag, "sha256sums")})
    return {"tag_name": tag, "prerelease": pre, "draft": False, "published_at": f"{date}T04:00:00Z",
            "html_url": f"https://github.com/x/y/releases/tag/{tag}", "assets": assets}

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        p = self.path
        if state["rate_limited"] and p.startswith("/repos/"):
            body, code = json.dumps({"message": "API rate limit exceeded for 1.2.3.4."}).encode(), 403
        elif p == "/repos/Howarddj/openwrt-ezsp-spi/releases/latest":
            body, code = json.dumps(STABLE).encode(), 200
        elif p.startswith("/repos/Howarddj/openwrt-ezsp-spi/releases?"):
            body, code = json.dumps([SNAP_NEW, STABLE, SNAP_OLD]).encode(), 200
        elif p in ROUTES:
            body, code = ROUTES[p], 200
            if state["bad_sum"] and p.endswith("sysupgrade.bin"):
                body = b"tampered" + body
        else:
            body, code = b'{"message":"Not Found"}', 404
        self.send_response(code); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
STABLE = release("openwrt-25.12.7-ezsp-20261208", False, "2026-12-08")
SNAP_NEW = release("snapshot-20261207-abcdef1", True, "2026-12-07")
SNAP_OLD = release("snapshot-20261201-4327686", True, "2026-12-01")

# uclient-fetch stand-in: [-q] [-T n] -O dest url; non-2xx keeps the body like uclient-fetch -q does not,
# but whw03-update reads the API error body, so keep it (curl without -f).
open(f"{T}/bin/fetch", "w").write("""#!/bin/sh
while [ $# -gt 1 ]; do case "$1" in -O) out=$2; shift 2;; -T) shift 2;; *) shift;; esac; done
code=$(curl -s -o "$out" -w '%{http_code}' "$1") || exit 4
case "$code" in 2*) exit 0;; 403) exit 0;; *) rm -f "$out"; exit 8;; esac
""")
open(f"{T}/bin/sysupgrade", "w").write("""#!/bin/sh
echo "$*" >> "$SYSUPGRADE_LOG"
[ "$1" = -T ] && [ -n "$SYSUPGRADE_FAIL_TEST" ] && exit 1
exit 0
""")
os.chmod(f"{T}/bin/fetch", 0o755); os.chmod(f"{T}/bin/sysupgrade", 0o755)
open(f"{T}/meminfo", "w").write("MemTotal: 524288 kB\nMemAvailable: 400000 kB\n")

def stamp(tag=None, channel="stable"):
    if tag is None:
        if os.path.exists(f"{T}/stamp"): os.unlink(f"{T}/stamp")
        return
    open(f"{T}/stamp", "w").write(
        f"REPO='Howarddj/openwrt-ezsp-spi'\nCHANNEL='{channel}'\nTAG='{tag}'\nOPENWRT='v25.12.6'\n")

def run(args, board="linksys,whw03v2", stdin="", **env):
    open(f"{T}/board", "w").write(board + "\n")
    log = f"{T}/sysupgrade.log"
    if os.path.exists(log): os.unlink(log)
    e = dict(os.environ)
    e.update(WHW03_API=f"http://127.0.0.1:{PORT}", WHW03_FETCH=f"{T}/bin/fetch -q -T 60",
             WHW03_RELEASE=f"{T}/stamp", WHW03_BOARD=f"{T}/board", WHW03_TMP=f"{T}/tmp",
             WHW03_SYSUPGRADE=f"{T}/bin/sysupgrade", WHW03_MEMINFO=f"{T}/meminfo",
             SYSUPGRADE_LOG=log, PATH=f"{T}/bin:" + os.environ["PATH"])
    e.update(env)
    p = subprocess.run([UCODE, "--", SCRIPT] + args, input=stdin, capture_output=True, text=True, env=e, timeout=30)
    calls = open(log).read().splitlines() if os.path.exists(log) else []
    return p.returncode, p.stdout + p.stderr, calls

fails = 0
def check(name, cond, out=""):
    global fails
    fails += not cond
    print(f"{'PASS' if cond else 'FAIL'}  {name}")
    if not cond: print("      " + out.replace("\n", "\n      "))

v2 = "openwrt-ipq40xx-generic-linksys_whw03v2-squashfs-sysupgrade.bin"
v1 = "openwrt-ipq40xx-generic-linksys_whw03-squashfs-sysupgrade.bin"

stamp("openwrt-25.12.7-ezsp-20261208")
rc, out, calls = run([])
check("up to date: exit 0, says so, no sysupgrade", rc == 0 and "Up to date." in out and not calls, out)

stamp("openwrt-25.12.6-ezsp-20261201")
rc, out, calls = run(["-c"])
check("-c with update: exit 2, nothing downloaded", rc == 2 and "Update available" in out and not calls
      and not os.path.exists(f"{T}/tmp/{v2}"), out)

rc, out, calls = run(["-y"])
check("-y: checksum OK, -T then flash keeping settings",
      rc == 1 and "SHA-256 OK" in out and calls == [f"-T {T}/tmp/{v2}", f"-v {T}/tmp/{v2}"], f"{rc}\n{out}\n{calls}")
# (the stub sysupgrade returns, so the script reports failure; a real one never returns)

rc, out, calls = run(["-y"], board="linksys,whw03")
check("V1 board flashes the V1 image", calls == [f"-T {T}/tmp/{v1}", f"-v {T}/tmp/{v1}"], f"{out}\n{calls}")

rc, out, calls = run([], stdin="n\n")
check("prompt answered no: not flashed, image removed", rc == 0 and "Not flashed." in out
      and calls == [f"-T {T}/tmp/{v2}"] and not os.path.exists(f"{T}/tmp/{v2}"), f"{out}\n{calls}")

rc, out, calls = run([], stdin="y\n")
check("prompt answered yes: flashed", calls[-1:] == [f"-v {T}/tmp/{v2}"] and "Settings are kept." in out, f"{out}\n{calls}")

rc, out, calls = run(["-y", "-n"])
check("-n: sysupgrade -n", calls[-1:] == [f"-n -v {T}/tmp/{v2}"], f"{out}\n{calls}")

state["bad_sum"] = True
rc, out, calls = run(["-y"])
state["bad_sum"] = False
check("checksum mismatch: exit 1, never calls sysupgrade", rc == 1 and "checksum mismatch" in out and not calls, out)

rc, out, calls = run(["-y"], SYSUPGRADE_FAIL_TEST="1")
check("sysupgrade -T rejects: not flashed", rc == 1 and "rejected" in out and calls == [f"-T {T}/tmp/{v2}"], f"{out}\n{calls}")

stamp("snapshot-20261201-4327686", channel="snapshot")
rc, out, calls = run(["-c"])
check("snapshot channel from stamp picks newest snapshot", rc == 2 and "snapshot-20261207-abcdef1" in out, out)

rc, out, calls = run(["-c", "-S"])
check("-S from snapshot: warns about settings", rc == 2 and "openwrt-25.12.7" in out and "-n starts clean" in out, out)

stamp(None)
rc, out, calls = run(["-c"])
check("no stamp (older image): unknown, update offered", rc == 2 and "unknown" in out, out)

stamp("openwrt-24.10.5-ezsp-20260101")
rc, out, calls = run(["-c"])
check("series change noted", "24.10 -> 25.12 is a major" in out, out)

rc, out, calls = run(["-c"], board="tplink,archer-c7")
check("unsupported board refused", rc == 1 and "unsupported board" in out, out)

state["rate_limited"] = True
rc, out, calls = run(["-c"])
state["rate_limited"] = False
check("API error surfaced", rc == 1 and "API rate limit" in out, out)

rc, out, calls = run(["-x"])
check("bad option: usage, exit 1", rc == 1 and "usage:" in out, out)

open(f"{T}/lowmem", "w").write("MemAvailable: 1000 kB\n")
rc2, out2, calls2 = run(["-y"], WHW03_MEMINFO=f"{T}/lowmem")
check("low memory refused before download", rc2 == 1 and "not enough free memory" in out2 and not calls2, out2)

print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
