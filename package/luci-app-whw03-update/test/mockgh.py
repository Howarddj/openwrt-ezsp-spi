#!/usr/bin/env python3
"""Mock GitHub releases API for the page test. Prints its port, serves until killed.

Usage: mockgh.py [--tamper]   (--tamper corrupts the V2 image)
"""
import hashlib, http.server, json, sys

TAMPER = "--tamper" in sys.argv
IMG = {"linksys_whw03v2": b"V2-IMAGE" * 200000, "linksys_whw03": b"V1-IMAGE" * 200000}
ROUTES = {}

def release(port, tag, pre, date):
    assets, sums = [], ""
    for dev, data in IMG.items():
        name = f"openwrt-ipq40xx-generic-{dev}-squashfs-sysupgrade.bin"
        url = f"http://127.0.0.1:{port}/dl/{tag}/{name}"
        assets.append({"name": name, "size": len(data), "browser_download_url": url})
        ROUTES[f"/dl/{tag}/{name}"] = data
        sums += f"{hashlib.sha256(data).hexdigest()}  {name}\n"
    ROUTES[f"/dl/{tag}/sha256sums"] = sums.encode()
    assets.append({"name": "sha256sums", "size": len(sums),
                   "browser_download_url": f"http://127.0.0.1:{port}/dl/{tag}/sha256sums"})
    return {"tag_name": tag, "prerelease": pre, "draft": False, "published_at": f"{date}T04:00:00Z",
            "html_url": f"https://github.com/Howarddj/openwrt-ezsp-spi/releases/tag/{tag}", "assets": assets}

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        p = self.path
        if p == "/repos/Howarddj/openwrt-ezsp-spi/releases/latest":
            body = json.dumps(STABLE).encode()
        elif p.startswith("/repos/Howarddj/openwrt-ezsp-spi/releases?"):
            body = json.dumps([SNAP, STABLE]).encode()
        elif p in ROUTES:
            body = ROUTES[p]
            if TAMPER and p.endswith("whw03v2-squashfs-sysupgrade.bin"):
                body = b"x" + body[1:]
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        # Dribble big files so the page sees download progress.
        for i in range(0, len(body), 65536):
            self.wfile.write(body[i:i + 65536])
            if len(body) > 100000:
                import time; time.sleep(0.05)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
PORT = srv.server_address[1]
STABLE = release(PORT, "openwrt-25.12.7-ezsp-20261214", False, "2026-12-14")
SNAP = release(PORT, "snapshot-20261214-abcdef1", True, "2026-12-14")
print(PORT, flush=True)
srv.serve_forever()
