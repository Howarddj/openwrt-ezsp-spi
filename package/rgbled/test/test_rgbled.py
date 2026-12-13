#!/usr/bin/env python3
"""Functional test for rgbled in test mode (FIFOs instead of /dev/uleds).

Usage: gcc -std=gnu99 -o /tmp/rgbled ../src/rgbled.c -lm && python3 test_rgbled.py /tmp/rgbled
"""
import os, signal, struct, subprocess, sys, time, shutil

BIN = sys.argv[1]
T = "/tmp/rgbt"
SYS, FIFO, CONF, CTL = f"{T}/sys", f"{T}/fifo", f"{T}/rgbled.conf", f"{T}/ctl"
shutil.rmtree(T, ignore_errors=True)
os.makedirs(FIFO)

def mkled(name, trigger="[none] timer heartbeat default-on", bright="0", mx="255"):
    d = f"{SYS}/{name}"; os.makedirs(d, exist_ok=True)
    for k, v in (("trigger", trigger), ("brightness", bright), ("max_brightness", mx)):
        open(f"{d}/{k}", "w").write(v + "\n")

def kernelise(name):
    """After a plain trigger write, show it the way sysfs does: in brackets."""
    t = rd(name, "trigger")
    if "[" not in t:
        open(f"{SYS}/{name}/trigger", "w").write(f"none timer [{t}]\n")

def rd(name, attr): return open(f"{SYS}/{name}/{attr}").read().strip()
def rgb(): return tuple(int(rd(f"{c}:indicator", "brightness")) for c in ("red", "green", "blue"))
def send(colour, v):
    fd = os.open(f"{FIFO}/velop:{colour}", os.O_WRONLY | os.O_NONBLOCK)
    os.write(fd, struct.pack("i", v)); os.close(fd)

def lin(hexv, gamma=2.2): return (int(hexv, 16) / 255) ** gamma
def expect(*parts, gamma=2.2, bal=(100, 100, 100)):
    """parts: (rrggbb, brightness) pairs -> expected channel values."""
    out = []
    for c in range(3):
        x = sum(lin(h[2*c:2*c+2], gamma) * b / 255 for h, b in parts)
        out.append(round(min(1.0, x) * bal[c] / 100 * 255))
    return tuple(out)

def conf(colours, gamma=None, bal=None):
    with open(CONF, "w") as f:
        f.write("prefix velop\nchannel red red:indicator\nchannel green green:indicator\n"
                "channel blue blue:indicator\n")
        if gamma: f.write(f"gamma {gamma}\n")
        for k, v in zip(("red", "green", "blue"), bal or ()): f.write(f"balance {k} {v}\n")
        for n, c in colours: f.write(f"colour {n} {c}\n")

def preview(*args):
    return subprocess.run([BIN, "-C", CTL, "-p", *args], capture_output=True, text=True)

fails = 0
def check(what, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}: got {got}, want {want}")

# Real channels: stock state = blue on with default-on (OpenWrt "running").
for c in ("red", "green"): mkled(f"{c}:indicator")
mkled("blue:indicator", "none timer [default-on]", "255")
for n in ("purple", "red", "yellow", "white"): mkled(f"velop:{n}")
PURPLE, YELLOW = "9900ff", "ffcc00"
conf([("purple", PURPLE), ("red", "ff0000"), ("yellow", YELLOW)])

r = preview("00ff00")
check("preview with no daemon: exit 1", r.returncode, 1)

p = subprocess.Popen([BIN, "-f", "-t", FIFO, "-s", SYS, "-c", CONF, "-C", CTL],
                     stderr=subprocess.PIPE, text=True)
time.sleep(0.5)
check("fifos created", sorted(os.listdir(FIFO)), ["velop:purple", "velop:red", "velop:yellow"])
time.sleep(1.2)
check("idle: channels untouched", rgb(), (0, 0, 255))
check("idle: blue keeps its trigger", rd("blue:indicator", "trigger"), "none timer [default-on]")

send("purple", 255); time.sleep(0.3)
check("purple, gamma-corrected", rgb(), expect((PURPLE, 255)))
check("  red channel is dimmed by gamma", rgb()[0], 83)
check("channel trigger cleared on takeover", rd("blue:indicator", "trigger"), "none")

send("purple", 128); time.sleep(0.3)
check("purple at half brightness", rgb(), expect((PURPLE, 128)))

send("purple", 255); send("red", 255); time.sleep(0.3)
check("purple + red clamps", rgb(), (255, 0, 255))

send("purple", 0); send("red", 0); send("yellow", 255); time.sleep(0.3)
check("yellow, gamma-corrected", rgb(), expect((YELLOW, 255)))
check("  green below red, not near-equal", rgb()[1] < 170, True)

send("yellow", 0); time.sleep(1.3)
check("released: blue's default-on trigger restored", rd("blue:indicator", "trigger"), "default-on")
check("released: red/green brightness restored", rgb()[:2], (0, 0))
kernelise("blue:indicator")

# Previews while idle: shown, then handed back.
mkled("blue:indicator", "none timer [default-on]", "255")
r = preview("00ff00", "-T", "700")
check("preview: client exit 0", r.returncode, 0)
time.sleep(0.25)
check("preview shows colour", rgb(), (0, 255, 0))
time.sleep(1.0)
check("preview expired: blue trigger restored", rd("blue:indicator", "trigger"), "default-on")
kernelise("blue:indicator")

preview("ffcc00", "-T", "700", "-g", "1.0", "-b", "100,50,100"); time.sleep(0.25)
check("preview with unsaved gamma/balance", rgb(), expect(("ffcc00", 255), gamma=1.0, bal=(100, 50, 100)))
time.sleep(1.0)
kernelise("blue:indicator")

# Preview over a colour in use: overrides, then back to the mix.
open(f"{SYS}/velop:red/trigger", "w").write("none [timer] heartbeat\n")
send("red", 255); time.sleep(0.3)
check("red in use", rgb(), (255, 0, 0))
preview("0000ff", "-T", "600"); time.sleep(0.25)
check("preview overrides the mix", rgb(), (0, 0, 255))
time.sleep(0.9)
check("back to the mix after preview", rgb(), (255, 0, 0))
preview("0000ff", "-T", "30000"); time.sleep(0.2)
subprocess.run(["sh", "-c", f"printf 'stop\\n' > {CTL}"]); time.sleep(0.3)
check("'stop' ends a preview", rgb(), (255, 0, 0))

# Junk on the control FIFO is ignored.
subprocess.run(["sh", "-c", f"printf 'preview zzzzzz\\nfoo\\n%0300d\\n' 0 > {CTL}"]); time.sleep(0.3)
check("junk on control FIFO ignored", (p.poll(), rgb()), (None, (255, 0, 0)))

r = preview("12345"); check("bad colour rejected by client", r.returncode, 2)
r = preview("ffffff", "-b", "100,50"); check("bad balance rejected by client", r.returncode, 2)

# Palette change: keep red, drop purple/yellow, add white; new gamma + balance.
ino = os.stat(f"{FIFO}/velop:red").st_ino
conf([("red", "ff0000"), ("white", "ffffff")], gamma="1.8", bal=(100, 60, 90))
p.send_signal(signal.SIGHUP); time.sleep(0.15)
check("reload: fifo set", sorted(os.listdir(FIFO)), ["velop:red", "velop:white"])
check("reload: kept LED not recreated", os.stat(f"{FIFO}/velop:red").st_ino, ino)
send("red", 0); send("white", 255); time.sleep(0.3)
check("white with balance 100/60/90", rgb(), expect(("ffffff", 255), gamma=1.8, bal=(100, 60, 90)))

conf([("white", "ffffff"), ("Bad Name", "ff0000"), ("red", "zzzzzz"), ("white", "00ff00")],
     gamma="9", bal=("0", "50", "200"))
p.send_signal(signal.SIGHUP); time.sleep(0.15)
check("reload: bad/duplicate entries dropped", sorted(os.listdir(FIFO)), ["velop:white"])
check("reload: bad gamma/balance fall back to defaults",
      rgb(), expect(("ffffff", 255), gamma=2.2, bal=(100, 50, 100)))

p.send_signal(signal.SIGTERM)
try:
    p.wait(3)
except subprocess.TimeoutExpired:
    p.kill(); fails += 1; print("FAIL  did not exit on SIGTERM")
check("exit status", p.returncode, 0)
check("stop: fifos removed", os.listdir(FIFO), [])
check("stop: control FIFO removed", os.path.exists(CTL), False)
check("stop: blue's trigger restored", rd("blue:indicator", "trigger"), "default-on")
err = p.stderr.read()
check("no sanitizer reports", "ERROR: " in err or "runtime error" in err, False)
print("--- daemon log ---\n" + err.strip())
print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
