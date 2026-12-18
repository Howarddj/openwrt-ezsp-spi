# openwrt-ezsp-spi

Use the Silicon Labs EM3581 Zigbee NCP in a Linksys Velop WHW03 under OpenWrt.

Two modes:

* **router** — join an existing Zigbee network and repeat for it
* **bridge** — serve the radio over TCP as ASH, so Home Assistant (ZHA) can
  drive it as a **coordinator**

Prior to this the radio had never been used outside Linksys' own firmware.

## Status

| | |
|---|---|
| Router mode | working, in production |
| Coordinator via ZHA | verified on hardware |
| WHW03 V2 | tested |
| WHW03 V1 | untested — pin map is autodetected but no unit has run it; chip select is gpio56 (see below) |

Built against two OpenWrt trees, target `ipq40xx/generic`, EmberZNet 6.7.8 /
EZSP v8:

| OpenWrt | kernel | patch |
|---|---|---|
| 25.12.6 (stable) | 6.12 | [`patches/openwrt-25.12/`](patches/openwrt-25.12/) |
| `main` (snapshot) | 6.18 | [`patches/main/`](patches/main/) |

## Images

Prebuilt on the [Releases](../../releases) page, built by GitHub Actions
([`.github/workflows/build.yml`](.github/workflows/build.yml)) from a clean
OpenWrt tree. The stable release is marked latest; snapshot releases track
OpenWrt `main` and are marked pre-release.

The workflow runs by itself every Monday. It builds stable only when OpenWrt
has tagged a new 25.12.x release that has no build here yet. It builds
snapshot in the first week of each month, only if `main` has moved. To build
now, run **Build firmware** from the Actions tab. If the device tree patch no
longer applies to a new OpenWrt, the build stops at that step and GitHub
emails you; nothing is published.

| file | device |
|---|---|
| `…linksys_whw03-squashfs-sysupgrade.bin` | V1, upgrade from OpenWrt |
| `…linksys_whw03-squashfs-factory.bin` | V1, first install from stock |
| `…linksys_whw03v2-squashfs-sysupgrade.bin` | V2, upgrade from OpenWrt |
| `…linksys_whw03v2-squashfs-factory.bin` | V2, first install from stock |

`.manifest` files list the exact package versions in each image, and
`sha256sums` covers every file.

The V1 images are **untested** — built from the same tree, never run on
hardware.

## Updating

On a router running one of these builds, open **System -> Firmware
Updates**. It shows the release you're running and the newest one on GitHub
(stable or snapshot), downloads the image for your V1 or V2 with a progress
bar, checks it against the release's `sha256sums`, and hands it to the same
**Flash image?** dialog as **Backup / Flash Firmware** -- the same image
checks, *Keep settings* and other options. Nothing is flashed until you
press *Continue*.

The same over SSH:

```sh
whw03-update -c     # check only: exit 2 if an update is available
whw03-update        # download, verify, ask, flash keeping settings
```

It reads `/etc/whw03-release` (the repo, channel and release tag the image
was built from), finds the newest release on the same channel, and picks the
V1 or V2 image itself. Before flashing it checks the SHA-256 against the
release's `sha256sums` and runs `sysupgrade -T`; a mismatch or a rejected
image stops it with nothing flashed.

| option | |
|---|---|
| `-y` | don't ask before flashing |
| `-s` / `-S` | switch to the snapshot / stable channel |
| `-n` | don't keep settings -- use when going from snapshot back to stable |
| `-f` | reflash even if already on the newest release |
| `-r owner/repo` | use another fork's releases |

It never flashes on its own. For a weekly check that writes to the system
log when an update is out:

```sh
echo '30 9 * * 1 whw03-update -c >/dev/null' >> /etc/crontabs/root
/etc/init.d/cron restart
```

On a mesh, update one node at a time and wait for it to rejoin.

Builds from before 2 December 2026 don't include `whw03-update`. Flash the
next release by hand once, or install just the command from a release:
`apk add --allow-untrusted ./whw03-update-*.apk`.

## Contents

```
package/ezsp-spi/            daemon and CLI
package/luci-app-ezsp-spi/   LuCI pages under Services -> Zigbee
package/rgbled/               colour LEDs for the RGB light
package/luci-app-rgbled/     LuCI page under System -> LED Colours
package/whw03-update/        update command for the router
package/luci-app-whw03-update/  LuCI page under System -> Firmware Updates
patches/openwrt-25.12/       device tree patch for 25.12 (required)
patches/main/                device tree patch for main (required)
.github/workflows/           firmware build and release
tools/                       ASH smoke test, vendor blob helpers
docs/                        build, NCP firmware, configure, Home Assistant
```

## Building it yourself

```sh
git clone https://github.com/Nico1320/openwrt-ezsp-spi.git
git clone https://git.openwrt.org/openwrt/openwrt.git -b v25.12.6   # or: main
cd openwrt
```

### Applying the patch

Required — the stock device tree hogs the GPIOs the NCP needs. The two
revisions differ:

| revision | gpio29 | |
|---|---|---|
| V1 | stays hogged | it is an eMMC line there |
| V2 | freed | it is `nSSEL_INT`, and NCP flashing needs it |

The NCP chip select is not declared as `cs-gpios` on either revision, because
ezsp-spi drives it. It is gpio45 on the V2 and gpio56 on the V1. The V1 line
comes from OpenWrt commit `a1ee4ad39`, which was tested on a V1 and is only in
`main`. The 25.12 patch backports its pinmux, and the `main` patch drops the
`cs-gpios` it adds.

`patches/openwrt-25.12/` also carries two upstream fixes for WHW03 V2 warm
reboots that landed on the 25.12 branch after v25.12.6 (PR #26445): after a
`reboot` -- a scheduled one, watchcat's, or LuCI's -- the router could crash
on the way up, or come up with the wired ports (and so the internet) dead
until it was power cycled. The build skips them once an OpenWrt release
includes them; `main` already does.

Use the patch for your branch: `openwrt-25.12` (25.12.x tags and the branch)
or `main`. The DTS files moved to `target/linux/ipq40xx/dts/` on `main`.

From the **root of the OpenWrt tree**, not from `target/`. Check before
applying:

```sh
P=../openwrt-ezsp-spi/patches/openwrt-25.12    # or patches/main
git apply --check $P/0001-*.patch
git apply         $P/0001-*.patch
```

Without git, or on a tarball:

```sh
patch -p1 < $P/0001-*.patch
```

### Feeds

```sh
echo "src-link ezsp $(pwd)/../openwrt-ezsp-spi/package" >> feeds.conf.default
./scripts/feeds update -a && ./scripts/feeds install -a
```

`src-link` needs an **absolute** path.

See [docs/BUILD.md](docs/BUILD.md) for prerequisites and known build issues.

## Mesh nodes

**Channel.** In the UK and EU, 5 GHz channels 52-144 need radar detection
(DFS). Every boot starts with a minute of silent listening, and a radar hit
moves the radio to another channel -- an 802.11s mesh often does not follow,
and the node stays cut off until rebooted. Put the mesh on a channel without
DFS, the same on every node: **149** (to 161, 80 MHz) on the radio limited
to 5490-5835 MHz, or **36** (to 48) on the other 5 GHz radio. 149-165 are
indoor-only in the UK.

**Watchcat** (**Services -> Watchcat**) recovers a node that loses the
master. On each node add a rule:

| setting | value |
|---|---|
| Mode | *Ping Reboot* |
| Hosts To Check | the master's LAN address, e.g. `192.168.1.1` |
| Period | `10m` -- how long without a reply before rebooting |
| Check Interval | `60` |

Its *Periodic Reboot* mode counts from boot, not the clock. For a reboot at
a set time keep a cron job (**System -> Scheduled Tasks**), written so a
router that comes back up within the same minute can't loop:

```
30 4 * * * sleep 70 && touch /etc/banner && reboot
```
The default rule (reboot after 6 h without reaching 8.8.8.8) is harmless and
can stay on the master.

## Light colours

The light on top is one RGB LED, driven by a PCA9633 that Linux exposes as
three LEDs: `red:indicator`, `green:indicator` and `blue:indicator`. Stock
firmware mixes them into blue, purple, red, yellow and white; OpenWrt's LED
settings can only drive one channel at a time.

`rgbled` adds each colour as its own LED -- `velop:blue`, `velop:purple`,
`velop:yellow`, `velop:white` and more -- using the kernel's userspace LED
driver. They appear in **System -> LED Configuration** like any other LED and
take any trigger: timer to flash, heartbeat to pulse, netdev for traffic.
The daemon mixes whatever is lit onto the real channels.

- **Palette:** **System -> LED Colours** has a colour picker per colour and
  lets you add your own. Dragging a picker, or pressing **Show**, lights the
  router with that colour for a few seconds. Changes apply live, and LED
  settings on colours that keep their name survive.
- **Accuracy:** colours are screen colours (what the picker shows). The
  PCA9633 is plain PWM, where half the duty looks far brighter than half, so
  each colour is gamma-corrected (2.2) before mixing; without this, every mix
  comes out washed towards its weaker channels. LED dies also differ in
  brightness: if white looks tinted, lower that channel under **Colour
  accuracy** -- changing a value there lights the router white to check.
  From the shell: `rgbled -p ffcc00` shows a colour, `-b 100,70,100` and
  `-g 2.2` try a balance and gamma before saving.
- **Mixing:** colours lit at the same time add together, so `velop:red` on
  plus `velop:blue` flashing gives red with purple flashes.
- **Ownership:** the channels are only taken over while a colour LED is in
  use (a trigger other than `none`), and what they had is put back when none
  is. Until then OpenWrt's own boot and status lights work as before. Don't also configure the raw `red/green/blue:indicator`
  LEDs while a colour LED is in use -- the mix overwrites them.

Stock-style examples, in System -> LED Configuration:

| Look | LED | Trigger |
|---|---|---|
| solid blue (online) | `velop:blue` | default-on |
| flashing blue (starting) | `velop:blue` | timer, 500/500 ms |
| pulsing purple | `velop:purple` | heartbeat |
| blue while the WAN cable is up | `velop:blue` | netdev `wan`, *link* |
| yellow traffic blink | `velop:yellow` | netdev `phy1-ap0`, tx/rx |

## Home Assistant, not zigbee2mqtt

zigbee2mqtt's `ember` driver needs EmberZNet 7.4+, which only runs on EFR32
silicon. The EM3581 is an EM35x part and cannot run that firmware at any
version. zigbee2mqtt 1.42.0 was the last release with the legacy `ezsp` driver.

ZHA has no such limit — zigpy and bellows maintain EZSP v4–v8 for exactly this
hardware. See [docs/HOMEASSISTANT.md](docs/HOMEASSISTANT.md).

## Vendor blob

`ezsp-spi-flash` wraps Silicon Labs' own EBL transfer code, which ships inside
the Linksys firmware as `TestNCP_SPI`. That binary is proprietary and is **not**
distributed here. It is only needed to change the NCP firmware, not to run the
radio. [docs/FLASH.md](docs/FLASH.md) covers extracting it from a stock image.

## Licence

GPL-2.0. The vendor blob is not covered and is not included.
