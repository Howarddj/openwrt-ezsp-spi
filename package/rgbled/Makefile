include $(TOPDIR)/rules.mk

PKG_NAME:=rgbled
PKG_VERSION:=0.2
PKG_RELEASE:=1

PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Howarddj

include $(INCLUDE_DIR)/package.mk

define Package/rgbled
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Named colours for an RGB LED made of three plain LEDs
  DEPENDS:=+kmod-leds-uleds
endef

define Package/rgbled/description
  Turns three single-colour LEDs (red/green/blue, as on the Linksys Velop
  WHW03) into named colour LEDs -- purple, yellow, white and any others you
  define. Each appears in System > LED Configuration as its own LED and takes
  any trigger; the mix is written to the real channels.
endef

define Package/rgbled/conffiles
/etc/config/rgbled
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
	$(CP) ./src/* $(PKG_BUILD_DIR)/
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) $(TARGET_LDFLAGS) \
		-Wall -Wextra -std=gnu99 \
		-o $(PKG_BUILD_DIR)/rgbled $(PKG_BUILD_DIR)/rgbled.c -lm
endef

define Package/rgbled/install
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/rgbled $(1)/usr/sbin/rgbled
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/rgbled.init $(1)/etc/init.d/rgbled
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/rgbled.config $(1)/etc/config/rgbled
	$(INSTALL_DIR) $(1)/etc/uci-defaults
	$(INSTALL_BIN) ./files/rgbled.defaults $(1)/etc/uci-defaults/90-rgbled-palette-0.2
endef

$(eval $(call BuildPackage,rgbled))
