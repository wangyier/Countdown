import { countdownStats, DEFAULT_CONFIG, validateSchedule } from "./time.js";

export function previewStats(config, now = new Date()) {
  return { ...countdownStats(validateSchedule(config), now), schedule: { ...config } };
}

export async function createPreviewBridge() {
  let config = { ...DEFAULT_CONFIG };
  try {
    const saved = JSON.parse(localStorage.getItem("countdown-preview-config") || "null");
    if (saved) { const restored = { ...DEFAULT_CONFIG, ...saved }; validateSchedule(restored); config = restored; }
  } catch { /* Ignore invalid preview-only storage; the desktop config is unaffected. */ }
  return async function invoke(command, args = {}) {
    switch (command) {
      case "get_config": return { ...config };
      case "get_countdown_stats": return previewStats(config);
      case "get_app_info": return { local_ip_suffix: null, warnings: [] };
      case "set_mini_mode":
        config = { ...config, mini_mode: Boolean(args.enabled) };
        localStorage.setItem("countdown-preview-config", JSON.stringify(config));
        return { ...config };
      case "save_config":
        validateSchedule(args.config);
        localStorage.setItem("countdown-preview-config", JSON.stringify(args.config));
        config = { ...args.config };
        return { ...config };
      case "toggle_pin":
        config = { ...config, always_on_top: !config.always_on_top };
        localStorage.setItem("countdown-preview-config", JSON.stringify(config));
        return config.always_on_top;
      default: throw new Error("此功能请在桌面应用中使用");
    }
  };
}
