"use strict";

function optionalDevices(configService) {
  const glasses = configService.get("devices.g2.enabled", false) === true;
  return {
    glasses,
    mobile: glasses && configService.get("devices.iphone.enabled", false) === true,
  };
}

function unavailableDevice(pathname, configService) {
  const devices = optionalDevices(configService);
  if (pathname.startsWith("/v1/g2/") && !devices.glasses) return "EB-Glasses";
  if (pathname.startsWith("/v1/mobile/") && !devices.mobile) return "EB-Mobile";
  return null;
}

module.exports = { optionalDevices, unavailableDevice };
