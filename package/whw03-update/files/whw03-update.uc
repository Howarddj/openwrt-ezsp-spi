// whw03-update -- update this WHW03 from the firmware releases on GitHub.
//
// Every image built by .github/workflows/build.yml carries /etc/whw03-release
// (repo, channel, release tag). This looks up the newest release on the same
// channel, picks the sysupgrade image for this board, checks its SHA-256 and
// sysupgrade -T, asks, and flashes it keeping settings.
//
// Exit status: 0 up to date / flashed / declined, 2 update available (-c),
// 1 error.

'use strict';

import * as fs from 'fs';
import { sha256_file } from 'digest';

const API       = getenv('WHW03_API')        || 'https://api.github.com';
const FETCH     = getenv('WHW03_FETCH')      || 'uclient-fetch -q -T 60';
const STAMP     = getenv('WHW03_RELEASE')    || '/etc/whw03-release';
const BOARD     = getenv('WHW03_BOARD')      || '/tmp/sysinfo/board_name';
const TMP       = getenv('WHW03_TMP')        || '/tmp/whw03-update';
const SYSUPGRADE = getenv('WHW03_SYSUPGRADE') || '/sbin/sysupgrade';
const MEMINFO   = getenv('WHW03_MEMINFO')    || '/proc/meminfo';
const DEFAULT_REPO = 'Howarddj/openwrt-ezsp-spi';
const BOARDS = { 'linksys,whw03': 'V1', 'linksys,whw03v2': 'V2' };

function usage(code) {
	warn(`usage: whw03-update [options]

  -c          check only; exit 2 if an update is available
  -y          don't ask before flashing
  -f          flash even if already on the newest release
  -s          use the snapshot channel (OpenWrt main)
  -S          use the stable channel
  -n          don't keep settings (factory reset) -- use when switching
              from snapshot to stable
  -r OWNER/REPO  release repository (default: from ${STAMP})
  -h          this help
`);
	exit(code);
}

function die(msg) {
	warn(`whw03-update: ${msg}\n`);
	exit(1);
}

function q(s) {
	return "'" + replace(`${s}`, "'", "'\\''") + "'";
}

function log_syslog(msg) {
	system(`logger -t whw03-update ${q(msg)} 2>/dev/null`);
}

function read_stamp() {
	let st = {}, data = fs.readfile(STAMP);

	for (let line in split(data ?? '', '\n')) {
		let m = match(line, /^([A-Z_]+)='([^']*)'$/);
		if (m)
			st[m[1]] = m[2];
	}
	return st;
}

function fetch(url, dest) {
	fs.unlink(dest);
	return system(`${FETCH} -O ${q(dest)} ${q(url)}`) == 0 && fs.access(dest);
}

function get_json(url) {
	let f = `${TMP}/api.json`;

	if (!fetch(url, f))
		die(`can't fetch ${url} -- check the router is online. GitHub also refuses after 60 requests an hour from one address; try again later.`);
	let data = json(fs.readfile(f) ?? 'null');
	fs.unlink(f);
	if (type(data) == 'object' && data.message && !data.tag_name)
		die(`GitHub: ${data.message}`);
	return data;
}

function series(tag) {
	let m = match(tag ?? '', /^openwrt-([0-9]+\.[0-9]+)\./);
	return m ? m[1] : null;
}

function mem_available() {
	for (let line in split(fs.readfile(MEMINFO) ?? '', '\n')) {
		let m = match(line, /^MemAvailable:\s+([0-9]+) kB/);
		if (m)
			return +m[1] * 1024;
	}
	return null;
}

/* options -------------------------------------------------------------- */

let opt = { check: false, yes: false, force: false, keep: true };

for (let i = 0; i < length(ARGV); i++) {
	switch (ARGV[i]) {
	case '-c': opt.check = true; break;
	case '-y': opt.yes = true; break;
	case '-f': opt.force = true; break;
	case '-s': opt.channel = 'snapshot'; break;
	case '-S': opt.channel = 'stable'; break;
	case '-n': opt.keep = false; break;
	case '-r':
		opt.repo = ARGV[++i];
		if (!match(opt.repo ?? '', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/))
			usage(1);
		break;
	case '-h': case '--help': usage(0);
	default: usage(1);
	}
}

/* what are we running --------------------------------------------------- */

let stamp = read_stamp();
let board = trim(fs.readfile(BOARD) ?? '');

if (!BOARDS[board])
	die(`unsupported board '${board}' -- this is for the Linksys WHW03 V1/V2`);

let dev = replace(board, ',', '_');
let repo = opt.repo ?? stamp.REPO ?? DEFAULT_REPO;
let channel = opt.channel ?? stamp.CHANNEL ?? 'stable';
let current = stamp.TAG;

fs.mkdir(TMP);

/* what is published ----------------------------------------------------- */

let rel;

if (channel == 'stable') {
	rel = get_json(`${API}/repos/${repo}/releases/latest`);
} else {
	let list = get_json(`${API}/repos/${repo}/releases?per_page=30`);

	if (type(list) != 'array')
		die('unexpected reply from GitHub');
	for (let r in list)
		if (!r.draft && r.prerelease && index(r.tag_name, 'snapshot-') == 0) {
			rel = r;
			break;
		}
	if (!rel)
		die(`no snapshot release in ${repo}`);
}

let suffix = `-${dev}-squashfs-sysupgrade.bin`;
let image, sums;

for (let a in rel.assets ?? []) {
	if (substr(a.name, -length(suffix)) == suffix)
		image = a;
	else if (a.name == 'sha256sums')
		sums = a;
}

if (!image)
	die(`release ${rel.tag_name} has no ${BOARDS[board]} sysupgrade image`);
if (!sums)
	die(`release ${rel.tag_name} has no sha256sums`);

print(`Board:    Linksys WHW03 ${BOARDS[board]}\n`);
print(`Running:  ${current ?? 'unknown (an image built before whw03-update)'}\n`);
print(`Newest:   ${rel.tag_name} (${channel}, ${substr(rel.published_at ?? '', 0, 10)})\n`);
print(`          ${rel.html_url}\n`);

if (current == rel.tag_name && !opt.force) {
	print('Up to date.\n');
	exit(0);
}

if (stamp.CHANNEL && stamp.CHANNEL != channel)
	print(`\nNote: switching from ${stamp.CHANNEL} to ${channel}.` +
	      (channel == 'stable' && opt.keep
		? ' Settings from a snapshot may not load on stable; -n starts clean.'
		: '') + '\n');
if (series(current) && series(rel.tag_name) && series(current) != series(rel.tag_name))
	print(`\nNote: OpenWrt ${series(current)} -> ${series(rel.tag_name)} is a major ` +
	      'upgrade. Read the OpenWrt release notes first.\n');

if (opt.check) {
	if (current != rel.tag_name)
		log_syslog(`update available: ${rel.tag_name} (running ${current ?? 'unknown'})`);
	print('Update available. Run whw03-update to install it.\n');
	exit(2);
}

/* download and verify --------------------------------------------------- */

let avail = mem_available();
if (avail != null && avail < image.size + 32 * 1024 * 1024)
	die(`not enough free memory to download ${image.size} bytes`);

let img = `${TMP}/${image.name}`;
let sumfile = `${TMP}/sha256sums`;

print(`\nDownloading ${image.name} (${sprintf('%.1f', image.size / 1048576)} MiB)...\n`);
if (!fetch(image.browser_download_url, img))
	die('download failed');
if (!fetch(sums.browser_download_url, sumfile))
	die('download of sha256sums failed');

let want;
for (let line in split(fs.readfile(sumfile) ?? '', '\n')) {
	let m = match(line, /^([0-9a-f]{64})[ \t]+\*?(.+)$/);
	if (m && m[2] == image.name)
		want = m[1];
}
let got = sha256_file(img);

if (!want)
	die(`${image.name} is not listed in sha256sums`);
if (got != want) {
	fs.unlink(img);
	die(`checksum mismatch -- got ${got}, want ${want}. Nothing was flashed.`);
}
if (image.size && fs.stat(img)?.size != image.size)
	die('downloaded size does not match the release');
print(`SHA-256 OK (${got}).\n`);

if (system(`${SYSUPGRADE} -T ${q(img)}`) != 0) {
	fs.unlink(img);
	die('sysupgrade rejected the image. Nothing was flashed.');
}

/* flash ----------------------------------------------------------------- */

if (!opt.yes) {
	printf('\nFlash %s and reboot? %s [y/N] ', rel.tag_name,
	       opt.keep ? 'Settings are kept.' : 'ALL SETTINGS WILL BE ERASED.');
	let answer = trim(fs.stdin.read('line') ?? '');
	if (!match(answer, /^[yY]/)) {
		fs.unlink(img);
		fs.unlink(sumfile);
		print('Not flashed.\n');
		exit(0);
	}
}

log_syslog(`flashing ${rel.tag_name} (was ${current ?? 'unknown'})`);
print('Flashing. The router reboots when done, in a few minutes -- do not power it off.\n');
let rc = system(`${SYSUPGRADE} ${opt.keep ? '' : '-n '}-v ${q(img)}`);
die(`sysupgrade failed (${rc})`);
