// SPDX-License-Identifier: GPL-2.0-only
/*
 * rgbled -- named colours for an RGB LED built from three plain LEDs.
 *
 * The WHW03's light is one RGB LED on a PCA9633, which Linux exposes as three
 * separate LEDs (red/green/blue:indicator). Stock firmware mixes them into
 * purple, yellow, white and so on; OpenWrt's LED settings can only drive each
 * channel on its own.
 *
 * For every configured colour this registers a userspace LED (uleds) such as
 * "velop:purple". Those appear in LuCI's LED configuration like any other LED
 * and take any trigger -- timer, heartbeat, netdev. The kernel drives their
 * brightness; we read it back and write the mix to the real channels.
 *
 * Colours are given as screen colours (#rrggbb, what a colour picker shows),
 * which are gamma-encoded: 0x80 looks half as bright as 0xff. The PCA9633 is
 * plain PWM, where 0x80 is half the light -- and that looks much brighter than
 * half. So each component is linearised before mixing, light adds linearly,
 * and a per-channel balance evens out LED dies of different brightness:
 *
 *   lin     = (component / 255) ^ gamma
 *   channel = min(1, sum over colours of lin * brightness / 255)
 *             * balance / 100 * max_brightness
 *
 * The channels are only taken over while a colour LED is in use (a trigger
 * other than "none", or a non-zero brightness). Their trigger and brightness
 * are saved then and put back when no colour is in use any more, so OpenWrt's
 * own boot/running light is left as it was.
 *
 * Config is a flat file written by the init script from UCI:
 *
 *   channel red   red:indicator
 *   channel green green:indicator
 *   channel blue  blue:indicator
 *   prefix  velop
 *   gamma   2.2
 *   balance red 100
 *   colour  purple 9900ff
 *
 * SIGHUP re-reads it; colours that keep their name keep their LED, so the
 * triggers set on them survive a palette change.
 *
 * Previews: "rgbled -p rrggbb" shows a colour for a few seconds through the
 * running daemon, for tuning the palette by eye (LuCI calls it while you drag
 * the colour picker). -g and -b preview a gamma and balance before saving.
 */

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#define LED_NAME_MAX	64		// LED_MAX_NAME_SIZE in linux/uleds.h
#define MAX_COLOURS	32
#define ULED_MAX	255
#define PREVIEW_MS	4000
#define PREVIEW_MAX_MS	60000

struct uleds_user_dev {
	char name[LED_NAME_MAX];
	int max_brightness;
};

struct colour {
	char name[LED_NAME_MAX];	// full LED name, prefix included
	unsigned char rgb[3];
	int fd;
	int brightness;
};

struct shading {
	double gamma;
	int balance[3];			// percent
};

static const char *chan_key[3] = { "red", "green", "blue" };

static struct {
	const char *conf;
	const char *sysfs;		// /sys/class/leds
	const char *uleds;		// /dev/uleds, or a directory in test mode
	const char *ctl;		// preview FIFO
	bool test;			// uleds is a directory of FIFOs
	bool foreground;

	char chan[3][LED_NAME_MAX];
	int chan_max[3];
	char prefix[32];
	struct shading shade;

	struct colour col[MAX_COLOURS];
	int ncol;

	int ctl_fd;

	struct {
		bool on;
		unsigned char rgb[3];
		struct shading shade;
		struct timespec until;
	} preview;

	bool owned;
	int out[3];			// last value written, -1 = unknown
	char saved_trigger[3][64];	// what the channels had before we took them
	int saved_brightness[3];
} g = {
	.conf = "/var/etc/rgbled.conf",
	.sysfs = "/sys/class/leds",
	.uleds = "/dev/uleds",
	.ctl = "/var/run/rgbled.ctl",
	.ctl_fd = -1,
};

static volatile sig_atomic_t got_hup, got_term;

static void logmsg(int prio, const char *fmt, ...)
{
	va_list ap;

	va_start(ap, fmt);
	if (g.foreground) {
		vfprintf(stderr, fmt, ap);
		fputc('\n', stderr);
	} else {
		vsyslog(prio, fmt, ap);
	}
	va_end(ap);
}

/* sysfs helpers ------------------------------------------------------- */

static int led_path(char *buf, size_t len, const char *led, const char *attr)
{
	int n = snprintf(buf, len, "%s/%s/%s", g.sysfs, led, attr);

	return (n < 0 || (size_t)n >= len) ? -1 : 0;
}

static int read_attr(const char *led, const char *attr, char *buf, size_t len)
{
	char path[PATH_MAX];
	ssize_t n;
	int fd;

	if (led_path(path, sizeof(path), led, attr))
		return -1;
	fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0)
		return -1;
	n = read(fd, buf, len - 1);
	close(fd);
	if (n < 0)
		return -1;
	buf[n] = 0;
	return 0;
}

static int write_attr(const char *led, const char *attr, const char *val)
{
	char path[PATH_MAX];
	size_t len = strlen(val);
	int fd, ret = 0;

	if (led_path(path, sizeof(path), led, attr))
		return -1;
	fd = open(path, O_WRONLY | O_TRUNC | O_CLOEXEC);
	if (fd < 0)
		return -1;
	if (write(fd, val, len) != (ssize_t)len)
		ret = -1;
	close(fd);
	return ret;
}

// The active trigger is the one in brackets: "none [timer] heartbeat".
static void active_trigger(const char *led, char *out, size_t len)
{
	char buf[4096], *s, *e;

	snprintf(out, len, "none");
	if (read_attr(led, "trigger", buf, sizeof(buf)))
		return;
	s = strchr(buf, '[');
	if (!s)
		return;
	e = strchr(++s, ']');
	if (!e)
		return;
	*e = 0;
	snprintf(out, len, "%s", s);
}

static bool trigger_is_none(const char *led)
{
	char t[64];

	active_trigger(led, t, sizeof(t));
	return !strcmp(t, "none");
}

/* channels ------------------------------------------------------------ */

static void channels_write(const int v[3])
{
	char buf[16];
	int i;

	for (i = 0; i < 3; i++) {
		if (!g.chan[i][0] || v[i] == g.out[i])
			continue;
		snprintf(buf, sizeof(buf), "%d", v[i]);
		if (write_attr(g.chan[i], "brightness", buf))
			logmsg(LOG_WARNING, "can't set %s: %s", g.chan[i],
			       strerror(errno));
		g.out[i] = v[i];
	}
}

static void channels_take(void)
{
	char buf[32];
	int i;

	for (i = 0; i < 3; i++) {
		g.out[i] = -1;
		if (!g.chan[i][0])
			continue;
		active_trigger(g.chan[i], g.saved_trigger[i],
			       sizeof(g.saved_trigger[i]));
		g.saved_brightness[i] = 0;
		if (!read_attr(g.chan[i], "brightness", buf, sizeof(buf)))
			g.saved_brightness[i] = atoi(buf);
		// A trigger left on a channel would fight the mix.
		write_attr(g.chan[i], "trigger", "none");
	}
	g.owned = true;
	logmsg(LOG_INFO, "driving %s/%s/%s", g.chan[0], g.chan[1], g.chan[2]);
}

// Put back what the channels had before we took them.
static void channels_release(void)
{
	char buf[16];
	int i;

	if (!g.owned)
		return;
	for (i = 0; i < 3; i++) {
		if (!g.chan[i][0])
			continue;
		if (strcmp(g.saved_trigger[i], "none")) {
			write_attr(g.chan[i], "trigger", g.saved_trigger[i]);
		} else {
			snprintf(buf, sizeof(buf), "%d", g.saved_brightness[i]);
			write_attr(g.chan[i], "brightness", buf);
		}
		g.out[i] = -1;
	}
	g.owned = false;
	logmsg(LOG_INFO, "channels handed back");
}

static void channels_probe(void)
{
	char buf[32];
	int i;

	for (i = 0; i < 3; i++) {
		g.chan_max[i] = 255;
		if (!g.chan[i][0])
			continue;
		if (read_attr(g.chan[i], "max_brightness", buf, sizeof(buf))) {
			logmsg(LOG_ERR, "%s channel '%s' not found in %s",
			       chan_key[i], g.chan[i], g.sysfs);
			g.chan[i][0] = 0;
			continue;
		}
		g.chan_max[i] = atoi(buf) > 0 ? atoi(buf) : 255;
	}
}

/* the mix ------------------------------------------------------------- */

static double linear(unsigned char v, double gamma)
{
	return pow(v / 255.0, gamma);
}

static void to_channels(const double light[3], const struct shading *sh,
			int v[3])
{
	int c;

	for (c = 0; c < 3; c++) {
		double x = light[c] > 1.0 ? 1.0 : light[c];

		x *= sh->balance[c] / 100.0;
		v[c] = (int)lround(x * g.chan_max[c]);
		if (v[c] > g.chan_max[c])
			v[c] = g.chan_max[c];
	}
}

static void mix(int v[3])
{
	double light[3] = { 0, 0, 0 };
	int i, c;

	for (i = 0; i < g.ncol; i++) {
		if (!g.col[i].brightness)
			continue;
		for (c = 0; c < 3; c++)
			light[c] += linear(g.col[i].rgb[c], g.shade.gamma) *
				    g.col[i].brightness / (double)ULED_MAX;
	}
	to_channels(light, &g.shade, v);
}

static bool in_use(void)
{
	int i;

	for (i = 0; i < g.ncol; i++) {
		if (g.col[i].fd < 0)
			continue;
		if (g.col[i].brightness > 0 || !trigger_is_none(g.col[i].name))
			return true;
	}
	return false;
}

static long ms_until(const struct timespec *t)
{
	struct timespec now;

	clock_gettime(CLOCK_MONOTONIC, &now);
	return (t->tv_sec - now.tv_sec) * 1000 +
	       (t->tv_nsec - now.tv_nsec) / 1000000;
}

static void update(void)
{
	int v[3];

	if (g.preview.on && ms_until(&g.preview.until) <= 0)
		g.preview.on = false;

	if (g.preview.on) {
		double light[3];
		int c;

		for (c = 0; c < 3; c++)
			light[c] = linear(g.preview.rgb[c], g.preview.shade.gamma);
		if (!g.owned)
			channels_take();
		to_channels(light, &g.preview.shade, v);
		channels_write(v);
		return;
	}

	if (!in_use()) {
		channels_release();
		return;
	}
	if (!g.owned)
		channels_take();
	mix(v);
	channels_write(v);
}

/* userspace LEDs ------------------------------------------------------ */

static int uled_open(const char *name)
{
	struct uleds_user_dev dev;
	char path[PATH_MAX];
	int fd;

	if (g.test) {
		// Test mode: <dir>/<name> is a FIFO the test writes ints to,
		// and <sysfs>/<name>/ is a fake LED directory.
		snprintf(path, sizeof(path), "%s/%s", g.uleds, name);
		unlink(path);
		if (mkfifo(path, 0600))
			return -1;
		return open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
	}

	fd = open(g.uleds, O_RDWR | O_NONBLOCK | O_CLOEXEC);
	if (fd < 0)
		return -1;
	memset(&dev, 0, sizeof(dev));
	strncpy(dev.name, name, sizeof(dev.name) - 1);
	dev.max_brightness = ULED_MAX;
	if (write(fd, &dev, sizeof(dev)) != (ssize_t)sizeof(dev)) {
		int e = errno;

		close(fd);
		errno = e;
		return -1;
	}
	return fd;
}

static void uled_close(struct colour *c)
{
	char path[PATH_MAX];

	if (c->fd < 0)
		return;
	close(c->fd);		// the kernel removes the LED with the fd
	c->fd = -1;
	if (g.test) {
		snprintf(path, sizeof(path), "%s/%s", g.uleds, c->name);
		unlink(path);
	}
}

// Drain every pending value; the kernel only keeps the latest anyway.
static void uled_read(struct colour *c)
{
	int v;

	while (read(c->fd, &v, sizeof(v)) == (ssize_t)sizeof(v))
		c->brightness = v < 0 ? 0 : v > ULED_MAX ? ULED_MAX : v;
}

/* config -------------------------------------------------------------- */

static bool valid_name(const char *s)
{
	if (!*s)
		return false;
	for (; *s; s++)
		if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') ||
		      *s == '-' || *s == '_'))
			return false;
	return true;
}

static int parse_rgb(const char *s, unsigned char rgb[3])
{
	unsigned long v;
	char *end;

	if (*s == '#')
		s++;
	if (strlen(s) != 6)
		return -1;
	v = strtoul(s, &end, 16);
	if (*end)
		return -1;
	rgb[0] = v >> 16;
	rgb[1] = v >> 8;
	rgb[2] = v;
	return 0;
}

static int parse_gamma(const char *s, double *out)
{
	char *end;
	double v = strtod(s, &end);

	if (*end || v < 1.0 || v > 3.0)
		return -1;
	*out = v;
	return 0;
}

static int parse_balance(const char *s, int *out)
{
	char *end;
	long v = strtol(s, &end, 10);

	if (*end || v < 1 || v > 100)
		return -1;
	*out = (int)v;
	return 0;
}

static int load_config(struct colour *col, int *ncol, char chan[3][LED_NAME_MAX],
		       char *prefix, size_t plen, struct shading *sh)
{
	char line[256], a[64], b[LED_NAME_MAX], c[64];
	FILE *f;
	int n = 0, lineno = 0, i;

	f = fopen(g.conf, "re");
	if (!f) {
		logmsg(LOG_ERR, "can't read %s: %s", g.conf, strerror(errno));
		return -1;
	}
	snprintf(prefix, plen, "velop");
	sh->gamma = 2.2;
	for (i = 0; i < 3; i++) {
		chan[i][0] = 0;
		sh->balance[i] = 100;
	}

	while (fgets(line, sizeof(line), f)) {
		int k;

		lineno++;
		k = sscanf(line, "%63s %63s %63s", a, b, c);
		if (k < 1 || a[0] == '#')
			continue;
		if (!strcmp(a, "prefix") && k >= 2) {
			if (!valid_name(b) || strlen(b) >= plen)
				logmsg(LOG_WARNING, "line %d: bad prefix '%s', "
				       "using '%s'", lineno, b, prefix);
			else
				memcpy(prefix, b, strlen(b) + 1);
		} else if (!strcmp(a, "gamma") && k >= 2) {
			if (parse_gamma(b, &sh->gamma))
				logmsg(LOG_WARNING, "line %d: gamma must be "
				       "1.0-3.0", lineno);
		} else if (!strcmp(a, "balance") && k == 3) {
			for (i = 0; i < 3; i++)
				if (!strcmp(b, chan_key[i]) &&
				    parse_balance(c, &sh->balance[i]))
					logmsg(LOG_WARNING, "line %d: balance "
					       "must be 1-100", lineno);
		} else if (!strcmp(a, "channel") && k == 3) {
			for (i = 0; i < 3; i++)
				if (!strcmp(b, chan_key[i]))
					snprintf(chan[i], LED_NAME_MAX, "%s", c);
		} else if (!strcmp(a, "colour") && k == 3) {
			struct colour *x;

			if (n == MAX_COLOURS) {
				logmsg(LOG_WARNING, "more than %d colours, "
				       "ignoring '%s'", MAX_COLOURS, b);
				continue;
			}
			if (!valid_name(b)) {
				logmsg(LOG_WARNING, "line %d: bad colour name "
				       "'%s' (a-z 0-9 - _ only)", lineno, b);
				continue;
			}
			x = &col[n];
			memset(x, 0, sizeof(*x));
			x->fd = -1;
			if ((size_t)snprintf(x->name, sizeof(x->name), "%s:%s",
					     prefix, b) >= sizeof(x->name)) {
				logmsg(LOG_WARNING, "line %d: name too long",
				       lineno);
				continue;
			}
			if (parse_rgb(c, x->rgb)) {
				logmsg(LOG_WARNING, "line %d: bad colour '%s' "
				       "(want rrggbb)", lineno, c);
				continue;
			}
			for (i = 0; i < n; i++)
				if (!strcmp(col[i].name, x->name))
					break;
			if (i < n) {
				logmsg(LOG_WARNING, "line %d: duplicate colour "
				       "'%s'", lineno, b);
				continue;
			}
			n++;
		}
	}
	fclose(f);
	*ncol = n;
	return 0;
}

// Swap in a new palette, keeping the LED (and its trigger) for every colour
// whose name is unchanged.
static void apply_config(void)
{
	static struct colour next[MAX_COLOURS];
	char chan[3][LED_NAME_MAX], prefix[32];
	struct shading sh;
	int n, i, j;
	bool chan_changed = false;

	if (load_config(next, &n, chan, prefix, sizeof(prefix), &sh))
		return;

	for (i = 0; i < 3; i++)
		if (strcmp(chan[i], g.chan[i]))
			chan_changed = true;
	if (chan_changed) {
		channels_release();
		memcpy(g.chan, chan, sizeof(chan));
		channels_probe();
	}
	snprintf(g.prefix, sizeof(g.prefix), "%s", prefix);
	g.shade = sh;

	for (i = 0; i < n; i++) {
		for (j = 0; j < g.ncol; j++) {
			if (g.col[j].fd >= 0 &&
			    !strcmp(g.col[j].name, next[i].name)) {
				next[i].fd = g.col[j].fd;
				next[i].brightness = g.col[j].brightness;
				g.col[j].fd = -1;
				break;
			}
		}
	}
	for (j = 0; j < g.ncol; j++)
		uled_close(&g.col[j]);
	for (i = 0; i < n; i++) {
		if (next[i].fd >= 0)
			continue;
		next[i].fd = uled_open(next[i].name);
		if (next[i].fd < 0)
			logmsg(LOG_ERR, "can't create LED %s: %s", next[i].name,
			       strerror(errno));
	}
	memcpy(g.col, next, sizeof(next[0]) * n);
	g.ncol = n;
	g.out[0] = g.out[1] = g.out[2] = -1;
	logmsg(LOG_INFO, "%d colours as %s:<colour>, gamma %.2f, balance "
	       "%d/%d/%d", n, g.prefix, g.shade.gamma, g.shade.balance[0],
	       g.shade.balance[1], g.shade.balance[2]);
}

/* previews ------------------------------------------------------------ */

// "preview rrggbb ms gamma r g b" or "stop", one per line.
static void ctl_line(char *line)
{
	char cmd[16], hex[16];
	struct shading sh = g.shade;
	double gm;
	int ms, r, gr, b, k;

	k = sscanf(line, "%15s %15s %d %lf %d %d %d", cmd, hex, &ms, &gm,
		   &r, &gr, &b);
	if (k >= 1 && !strcmp(cmd, "stop")) {
		g.preview.on = false;
		return;
	}
	if (k < 2 || strcmp(cmd, "preview") ||
	    parse_rgb(hex, g.preview.rgb))
		return;
	if (k < 3 || ms <= 0)
		ms = PREVIEW_MS;
	if (ms > PREVIEW_MAX_MS)
		ms = PREVIEW_MAX_MS;
	if (k >= 4 && gm >= 1.0 && gm <= 3.0)
		sh.gamma = gm;
	if (k == 7 && r >= 1 && r <= 100 && gr >= 1 && gr <= 100 &&
	    b >= 1 && b <= 100) {
		sh.balance[0] = r;
		sh.balance[1] = gr;
		sh.balance[2] = b;
	}
	g.preview.shade = sh;
	clock_gettime(CLOCK_MONOTONIC, &g.preview.until);
	g.preview.until.tv_sec += ms / 1000;
	g.preview.until.tv_nsec += (ms % 1000) * 1000000L;
	if (g.preview.until.tv_nsec >= 1000000000L) {
		g.preview.until.tv_sec++;
		g.preview.until.tv_nsec -= 1000000000L;
	}
	g.preview.on = true;
}

static void ctl_read(void)
{
	static char buf[256];
	static size_t len;
	char *nl;

	for (;;) {
		size_t room;
		ssize_t n;

		if (len >= sizeof(buf) - 1)
			len = 0;	// garbage without newline
		room = sizeof(buf) - 1 - len;
		n = read(g.ctl_fd, &buf[len], room);
		if (n <= 0)
			break;
		len += (size_t)n < room ? (size_t)n : room;
		buf[len] = 0;
		while ((nl = strchr(buf, '\n'))) {
			size_t used = (size_t)(nl - buf) + 1;

			*nl = 0;
			ctl_line(buf);
			len -= used;
			memmove(buf, buf + used, len + 1);
		}
	}
}

static void ctl_open(void)
{
	unlink(g.ctl);
	if (mkfifo(g.ctl, 0600)) {
		logmsg(LOG_WARNING, "no previews: can't create %s: %s", g.ctl,
		       strerror(errno));
		return;
	}
	// O_RDWR keeps a writer open, so poll doesn't spin on EOF.
	g.ctl_fd = open(g.ctl, O_RDWR | O_NONBLOCK | O_CLOEXEC);
	if (g.ctl_fd < 0)
		logmsg(LOG_WARNING, "no previews: %s", strerror(errno));
}

// Client side of -p: hand the request to the running daemon.
static int send_preview(const char *hex, int ms, const char *gamma,
			const char *balance)
{
	unsigned char rgb[3];
	char line[128], b[3][8] = { "0", "0", "0" };
	double gm = 0;
	int fd, n;

	if (parse_rgb(hex, rgb)) {
		fprintf(stderr, "rgbled: colour must be rrggbb\n");
		return 2;
	}
	if (gamma && parse_gamma(gamma, &gm)) {
		fprintf(stderr, "rgbled: gamma must be 1.0-3.0\n");
		return 2;
	}
	if (balance && sscanf(balance, "%7[0-9],%7[0-9],%7[0-9]",
			      b[0], b[1], b[2]) != 3) {
		fprintf(stderr, "rgbled: balance must be r,g,b (1-100 each)\n");
		return 2;
	}
	n = snprintf(line, sizeof(line), "preview %02x%02x%02x %d %.3f %s %s %s\n",
		     rgb[0], rgb[1], rgb[2], ms, gm, b[0], b[1], b[2]);

	fd = open(g.ctl, O_WRONLY | O_NONBLOCK | O_CLOEXEC);
	if (fd < 0) {
		fprintf(stderr, "rgbled: daemon not running (%s)\n",
			strerror(errno));
		return 1;
	}
	if (write(fd, line, n) != n) {
		fprintf(stderr, "rgbled: %s\n", strerror(errno));
		close(fd);
		return 1;
	}
	close(fd);
	return 0;
}

/* main ---------------------------------------------------------------- */

static void on_signal(int sig)
{
	if (sig == SIGHUP)
		got_hup = 1;
	else
		got_term = 1;
}

static void usage(void)
{
	fprintf(stderr,
		"usage: rgbled [-f] [-c config] [-s sysfs-leds] [-u /dev/uleds] [-C ctl]\n"
		"       rgbled -p rrggbb [-T ms] [-g gamma] [-b r,g,b] [-C ctl]\n"
		"                          show a colour through the running daemon\n"
		"       rgbled -t <fifo-dir> ...   test mode, no kernel uleds\n");
	exit(2);
}

int main(int argc, char **argv)
{
	struct sigaction sa;
	struct pollfd pfd[MAX_COLOURS + 1];
	const char *preview = NULL, *pgamma = NULL, *pbalance = NULL;
	int preview_ms = PREVIEW_MS;
	int opt, i;

	while ((opt = getopt(argc, argv, "fc:s:u:t:C:p:T:g:b:h")) != -1) {
		switch (opt) {
		case 'f': g.foreground = true; break;
		case 'c': g.conf = optarg; break;
		case 's': g.sysfs = optarg; break;
		case 'u': g.uleds = optarg; break;
		case 't': g.uleds = optarg; g.test = true; break;
		case 'C': g.ctl = optarg; break;
		case 'p': preview = optarg; break;
		case 'T': preview_ms = atoi(optarg); break;
		case 'g': pgamma = optarg; break;
		case 'b': pbalance = optarg; break;
		default: usage();
		}
	}
	if (preview)
		return send_preview(preview, preview_ms, pgamma, pbalance);

	if (!g.foreground)
		openlog("rgbled", LOG_PID, LOG_DAEMON);

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_signal;
	sigaction(SIGHUP, &sa, NULL);
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);
	signal(SIGPIPE, SIG_IGN);

	for (i = 0; i < 3; i++)
		g.out[i] = -1;
	apply_config();
	if (!g.ncol) {
		logmsg(LOG_ERR, "no colours configured");
		return 1;
	}
	for (i = 0; i < g.ncol; i++)
		if (g.col[i].fd >= 0)
			break;
	if (i == g.ncol) {
		logmsg(LOG_ERR, "no LED could be created -- is kmod-leds-uleds "
		       "loaded?");
		return 1;
	}
	ctl_open();

	while (!got_term) {
		int n = 0, r, timeout = 1000;

		if (got_hup) {
			got_hup = 0;
			apply_config();
			update();	// show the new palette now
		}
		for (i = 0; i < g.ncol; i++) {
			pfd[n].fd = g.col[i].fd;	// -1 is ignored by poll
			pfd[n].events = POLLIN;
			pfd[n].revents = 0;
			n++;
		}
		pfd[n].fd = g.ctl_fd;
		pfd[n].events = POLLIN;
		pfd[n].revents = 0;

		if (g.preview.on) {
			long left = ms_until(&g.preview.until);

			if (left < timeout)
				timeout = left < 0 ? 0 : (int)left;
		}
		// The timeout also catches trigger changes that leave the
		// brightness where it was.
		r = poll(pfd, n + 1, timeout);
		if (r < 0 && errno != EINTR) {
			logmsg(LOG_ERR, "poll: %s", strerror(errno));
			break;
		}
		for (i = 0; i < n && r > 0; i++)
			if (pfd[i].revents & POLLIN)
				uled_read(&g.col[i]);
		if (r > 0 && (pfd[n].revents & POLLIN))
			ctl_read();
		update();
	}

	g.preview.on = false;
	channels_release();
	for (i = 0; i < g.ncol; i++)
		uled_close(&g.col[i]);
	if (g.ctl_fd >= 0) {
		close(g.ctl_fd);
		unlink(g.ctl);
	}
	return 0;
}
