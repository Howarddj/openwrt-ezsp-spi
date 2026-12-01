include $(TOPDIR)/rules.mk

LUCI_TITLE:=LuCI page for the rgbled colour palette
LUCI_DESCRIPTION:=Define named colours for an RGB LED; each appears in \
	System > LED Configuration as its own LED.
LUCI_DEPENDS:=+rgbled
LUCI_PKGARCH:=all

PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Howarddj

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
