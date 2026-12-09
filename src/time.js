export const DEFAULT_CONFIG = Object.freeze({
  start_time: "09:00",
  end_time: "17:30",
  lunch_start_time: "11:45",
  lunch_end_time: "13:15",
  autostart_enabled: true,
  always_on_top: false,
  reminder_enabled: true,
  reminder_time: "10:35",
  show_ip: false,
  mini_mode: false,
  theme: "green",
});

export function secondsOfDay(value) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error("请输入有效时间（00:00—23:59）");
  }
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 3600 + minutes * 60;
}

export function validateSchedule(config) {
  secondsOfDay(config.reminder_time ?? DEFAULT_CONFIG.reminder_time);
  const values = [config.start_time, config.lunch_start_time, config.lunch_end_time, config.end_time].map(secondsOfDay);
  if (!values.every((value, index) => index === 0 || values[index - 1] < value)) {
    throw new Error("时间顺序须为：上班 < 午休开始 < 午休结束 < 下班");
  }
  return values;
}

export function localDateString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function countdownStats([start, lunchStart, lunchEnd, end], now = new Date()) {
  const time = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const total = lunchStart - start + end - lunchEnd;
  let status;
  let elapsed;
  if (time < start) { status = "before_work"; elapsed = 0; }
  else if (time < lunchStart) { status = "working"; elapsed = time - start; }
  else if (time < lunchEnd) { status = "lunch_break"; elapsed = lunchStart - start; }
  else if (time < end) { status = "working"; elapsed = lunchStart - start + time - lunchEnd; }
  else { status = "after_work"; elapsed = total; }
  return {
    status,
    date: localDateString(now),
    progress_percent: elapsed / total * 100,
    remaining_seconds: Math.max(0, end - time),
    guandan_remaining_seconds: Math.max(0, lunchStart - time),
    guandan_ready: time >= lunchStart && time < lunchEnd,
  };
}

export function formatCountdown(seconds) {
  const value = Math.max(0, Math.floor(seconds));
  return [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60]
    .map((part) => String(part).padStart(2, "0"));
}

export function miniDisplay(stats) {
  if (stats.status === "after_work") return { label: "今日已结束", time: "已下班", words: true };
  if (stats.remaining_seconds < 60) return { label: "距离下班", time: "即将下班", words: true };
  const parts = formatCountdown(stats.remaining_seconds);
  return { label: stats.status === "lunch_break" ? "午休中" : "距离下班", time: `${parts[0]}:${parts[1]}`, words: false };
}

export const STATUS_DETAILS = Object.freeze({
  before_work: { label: "上班前", heading: "距离下班还有" },
  working: { label: "工作中", heading: "距离下班还有" },
  lunch_break: { label: "午休中", heading: "距离下班还有" },
  after_work: { label: "已下班", heading: "今日工作已结束" },
});
