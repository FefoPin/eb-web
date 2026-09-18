"use strict";

function audioCapturePlatform(env = process.env, platform = process.platform) {
  const backend = env.G2_MEETING_AUDIO_BACKEND || (platform === "win32" ? "windows" : "browser");
  if (!["windows", "browser"].includes(backend)) throw new Error("G2_MEETING_AUDIO_BACKEND must be windows or browser");
  if (backend === "windows" && platform !== "win32") throw new Error("Windows audio capture is not available on this platform. Use browser capture.");
  return { backend, platform, browserRequired: backend === "browser" };
}

module.exports = { audioCapturePlatform };
