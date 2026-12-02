include $(TOPDIR)/rules.mk

PKG_NAME:=whw03-update
PKG_VERSION:=0.1
PKG_RELEASE:=1

PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Howarddj

include $(INCLUDE_DIR)/package.mk

define Package/whw03-update
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Update a WHW03 from its firmware releases on GitHub
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-digest +uclient-fetch +ca-bundle
  PKGARCH:=all
endef

define Package/whw03-update/description
  Checks the GitHub releases this image was built from for a newer build,
  downloads the sysupgrade image for this board, verifies its SHA-256 and
  sysupgrade -T, asks, and flashes it keeping settings.
endef

define Build/Compile
endef

define Package/whw03-update/install
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) ./files/whw03-update $(1)/usr/sbin/whw03-update
	$(INSTALL_DIR) $(1)/usr/share/whw03-update
	$(INSTALL_DATA) ./files/whw03-update.uc $(1)/usr/share/whw03-update/whw03-update.uc
endef

$(eval $(call BuildPackage,whw03-update))
