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
 * brightness; we read it back and write the mix to the real channels:
 *
 *   channel = min(max, sum over colours of colour.channel * brightness / 255)
 *
 * The channels are only taken over while at least one colour LED is in use
 * (a trigger other than "none", or a non-zero brightness), so the stock
 * boot/running indication is untouched until a colour is configured.
 *
 * Config is a flat file written by the init script from UCI:
 *
 *   channel red   red:indicator
 *   channel green green:indicator
 *   channel blue  blue:indicator
 *   prefix  velop
 *   colour  purple c000ff
 *
 * SIGHUP re-reads it; colours that keep their name keep their LED, so the
 * triggers set on them survive a palette change.
 */

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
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

static const char *chan_key[3] = { "red", "green", "blue" };

static struct {
	const char *conf;
	const char *sysfs;		// /sys/class/leds
	const char *uleds;		// /dev/uleds, or a directory in test mode
	bool test;			// uleds is a directory of FIFOs
	bool foreground;

	char chan[3][LED_NAME_MAX];
	int chan_max[3];
	char prefix[32];

	struct colour col[MAX_COLOURS];
	int ncol;

	bool owned;
	int out[3];			// last value written, -1 = unknown
} g = {
	.conf = "/var/etc/rgbled.conf",
	.sysfs = "/sys/class/leds",
	.uleds = "/dev/uleds",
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
static bool trigger_is_none(const char *led)
{
	char buf[4096], *s, *e;

	if (read_attr(led, "trigger", buf, sizeof(buf)))
		return true;
	s = strchr(buf, '[');
	if (!s)
		return true;
	e = strchr(++s, ']');
	if (!e)
		return true;
	*e = 0;
	return !strcmp(s, "none");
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
	int i;

	// A trigger left on a channel would fight the mix.
	for (i = 0; i < 3; i++) {
		if (g.chan[i][0])
			write_attr(g.chan[i], "trigger", "none");
		g.out[i] = -1;
	}
	g.owned = true;
	logmsg(LOG_INFO, "colour LED in use, driving %s/%s/%s",
	       g.chan[0], g.chan[1], g.chan[2]);
}

static void channels_release(void)
{
	static const int off[3] = { 0, 0, 0 };

	if (!g.owned)
		return;
	channels_write(off);
	g.owned = false;
	logmsg(LOG_INFO, "no colour LED in use, channels released");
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

static void mix(int v[3])
{
	long acc[3] = { 0, 0, 0 };
	int i, c;

	for (i = 0; i < g.ncol; i++)
		for (c = 0; c < 3; c++)
			acc[c] += (long)g.col[i].rgb[c] * g.col[i].brightness;

	// acc is in units of 255 * ULED_MAX; scale to the channel's range.
	for (c = 0; c < 3; c++) {
		long x = (acc[c] * g.chan_max[c] + 255L * ULED_MAX / 2) /
			 (255L * ULED_MAX);
		v[c] = x > g.chan_max[c] ? g.chan_max[c] : (int)x;
	}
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

static void update(void)
{
	int v[3];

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

static int load_config(struct colour *col, int *ncol, char chan[3][LED_NAME_MAX],
		       char *prefix, size_t plen)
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
	for (i = 0; i < 3; i++)
		chan[i][0] = 0;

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
	int n, i, j;
	bool chan_changed = false;

	if (load_config(next, &n, chan, prefix, sizeof(prefix)))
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
	logmsg(LOG_INFO, "%d colours as %s:<colour>", n, g.prefix);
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
		"usage: rgbled [-f] [-c config] [-s sysfs-leds] [-u /dev/uleds]\n"
		"       rgbled -t <fifo-dir> ...   test mode, no kernel uleds\n");
	exit(2);
}

int main(int argc, char **argv)
{
	struct sigaction sa;
	struct pollfd pfd[MAX_COLOURS];
	int opt, i;

	while ((opt = getopt(argc, argv, "fc:s:u:t:h")) != -1) {
		switch (opt) {
		case 'f': g.foreground = true; break;
		case 'c': g.conf = optarg; break;
		case 's': g.sysfs = optarg; break;
		case 'u': g.uleds = optarg; break;
		case 't': g.uleds = optarg; g.test = true; break;
		default: usage();
		}
	}
	if (!g.foreground)
		openlog("rgbled", LOG_PID, LOG_DAEMON);

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_signal;
	sigaction(SIGHUP, &sa, NULL);
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);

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

	while (!got_term) {
		int n = 0, r;

		if (got_hup) {
			got_hup = 0;
			apply_config();
		}
		for (i = 0; i < g.ncol; i++) {
			pfd[n].fd = g.col[i].fd;	// -1 is ignored by poll
			pfd[n].events = POLLIN;
			pfd[n].revents = 0;
			n++;
		}
		// The timeout catches trigger changes that leave the
		// brightness where it was.
		r = poll(pfd, n, 1000);
		if (r < 0 && errno != EINTR) {
			logmsg(LOG_ERR, "poll: %s", strerror(errno));
			break;
		}
		for (i = 0; i < n && r > 0; i++)
			if (pfd[i].revents & POLLIN)
				uled_read(&g.col[i]);
		update();
	}

	channels_release();
	for (i = 0; i < g.ncol; i++)
		uled_close(&g.col[i]);
	return 0;
}
