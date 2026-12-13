include $(TOPDIR)/rules.mk

LUCI_TITLE:=LuCI page to update a WHW03 from its GitHub releases
LUCI_DESCRIPTION:=System > Firmware Updates: checks the GitHub releases this \
	firmware was built from, downloads and verifies the newest image, and \
	flashes it with the same dialog as Backup / Flash Firmware.
LUCI_DEPENDS:=+whw03-update
LUCI_PKGARCH:=all

PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Howarddj

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
