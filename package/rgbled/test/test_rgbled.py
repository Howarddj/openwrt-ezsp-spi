#!/usr/bin/env python3
"""Functional test for rgbled in test mode (FIFOs instead of /dev/uleds)."""
# Usage: gcc -std=gnu99 -o /tmp/rgbled ../src/rgbled.c && python3 test_rgbled.py /tmp/rgbled
import os, signal, struct, subprocess, sys, time, shutil

BIN = sys.argv[1]
T = "/tmp/rgbt"
SYS, FIFO, CONF = f"{T}/sys", f"{T}/fifo", f"{T}/rgbled.conf"
shutil.rmtree(T, ignore_errors=True)
os.makedirs(FIFO)

def mkled(name, trigger="[none] timer heartbeat", bright="0", mx="255"):
    d = f"{SYS}/{name}"; os.makedirs(d, exist_ok=True)
    for k, v in (("trigger", trigger), ("brightness", bright), ("max_brightness", mx)):
        open(f"{d}/{k}", "w").write(v + "\n")

def rd(name, attr): return open(f"{SYS}/{name}/{attr}").read().strip()
def rgb(): return tuple(int(rd(f"{c}:indicator", "brightness")) for c in ("red", "green", "blue"))
def send(colour, v):
    fd = os.open(f"{FIFO}/velop:{colour}", os.O_WRONLY | os.O_NONBLOCK)
    os.write(fd, struct.pack("i", v)); os.close(fd)

def conf(colours):
    with open(CONF, "w") as f:
        f.write("prefix velop\nchannel red red:indicator\nchannel green green:indicator\n"
                "channel blue blue:indicator\n")
        for n, c in colours: f.write(f"colour {n} {c}\n")

fails = 0
def check(what, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(f"{'PASS' if ok else 'FAIL'}  {what}: got {got}, want {want}")

# Real channels: stock state = blue on with default-on (OpenWrt "running").
for c in ("red", "green"): mkled(f"{c}:indicator")
mkled("blue:indicator", "none [default-on] timer", "255")
for n in ("purple", "red", "yellow"): mkled(f"velop:{n}")
conf([("purple", "a000ff"), ("red", "ff0000"), ("yellow", "ff6000")])

p = subprocess.Popen([BIN, "-f", "-t", FIFO, "-s", SYS, "-c", CONF],
                     stderr=subprocess.PIPE, text=True)
time.sleep(0.5)
check("fifos created", sorted(os.listdir(FIFO)), ["velop:purple", "velop:red", "velop:yellow"])
time.sleep(1.2)
check("idle: channels untouched", rgb(), (0, 0, 255))
check("idle: blue keeps its trigger", rd("blue:indicator", "trigger"), "none [default-on] timer")

send("purple", 255); time.sleep(0.3)
check("purple full", rgb(), (160, 0, 255))
check("channel trigger cleared on takeover", rd("blue:indicator", "trigger"), "none")

send("purple", 128); time.sleep(0.3)
check("purple half", rgb(), (80, 0, 128))

send("purple", 255); send("red", 255); time.sleep(0.3)
check("purple + red clamps", rgb(), (255, 0, 255))

send("purple", 0); send("red", 0); send("yellow", 255); time.sleep(0.3)
check("yellow", rgb(), (255, 96, 0))

send("yellow", 0); time.sleep(1.3)
check("all off, triggers none: released and zeroed", rgb(), (0, 0, 0))

# A colour with a trigger but momentarily dark still counts as in use.
open(f"{SYS}/velop:red/trigger", "w").write("none [timer] heartbeat\n")
open(f"{SYS}/blue:indicator/trigger", "w").write("none [heartbeat]\n")
time.sleep(1.3)
check("timer trigger at 0: taken over", rd("blue:indicator", "trigger"), "none")
for v in (255, 0, 255):
    send("red", v); time.sleep(0.15)
check("timer blink tracked", rgb(), (255, 0, 0))

# Palette change: keep purple + red, drop yellow, add white.
ino = os.stat(f"{FIFO}/velop:red").st_ino
mkled("velop:white")
conf([("purple", "a000ff"), ("red", "ff0000"), ("white", "ff9080")])
p.send_signal(signal.SIGHUP); time.sleep(0.5)
check("reload: fifo set", sorted(os.listdir(FIFO)), ["velop:purple", "velop:red", "velop:white"])
check("reload: kept LED not recreated", os.stat(f"{FIFO}/velop:red").st_ino, ino)
check("reload: kept brightness still mixed", rgb(), (255, 0, 0))
send("white", 255); time.sleep(0.3)
check("white + red", rgb(), (255, 144, 128))

# Bad lines are skipped, not fatal.
conf([("purple", "a000ff"), ("Bad Name", "ff0000"), ("red", "zzzzzz"), ("purple", "00ff00")])
p.send_signal(signal.SIGHUP); time.sleep(0.5)
check("reload: bad/duplicate entries dropped", sorted(os.listdir(FIFO)), ["velop:purple"])

p.send_signal(signal.SIGTERM)
try:
    p.wait(3)
except subprocess.TimeoutExpired:
    p.kill(); fails += 1; print("FAIL  did not exit on SIGTERM")
check("exit status", p.returncode, 0)
check("stop: fifos removed", os.listdir(FIFO), [])
check("stop: channels zeroed", rgb(), (0, 0, 0))
err = p.stderr.read()
check("no sanitizer reports", "ERROR: " in err or "runtime error" in err, False)
print("--- daemon log ---\n" + err.strip())
print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
