import { countdownStats, validateSchedule, formatCountdown, STATUS_DETAILS, miniDisplay } from "./time.js";
import { createPreviewBridge } from "./preview.js";
import { attachWindowDrag, attachMiniDrag } from "./drag.js";
import { Pomodoro, POMODORO_STORAGE_KEY, formatPomodoro, focusSchedule } from "./pomodoro.js";
import { selectEvent, eventDisplay, eventProgress } from "./events.js";
import { setupEventSettings } from "./event-settings.js";

const $ = (selector) => document.querySelector(selector);
const desktop = Boolean(window.__TAURI__?.core?.invoke);
const dialog = $("#settings-dialog");
const form = $("#settings-form");
const pomodoroDialog = $("#pomodoro-settings");
const pomodoroForm = $("#pomodoro-form");
const eventSettings = setupEventSettings(() => { void sync(); });
const timeKeys = ["start_time", "end_time", "lunch_start_time", "lunch_end_time", "reminder_time"];
const toggleKeys = ["autostart_enabled", "always_on_top", "reminder_enabled", "show_ip"];
let invoke;
let config;
let workTimes;
let info;
let workMini;
let activeView = "work";
let lastTrayTimer;
let traySync = Promise.resolve();
let syncing = false;
let pendingSync = false;
let saving = false;
let switchingMode = false;
let modeRevision = 0;
let miniMenuReturnFocus;
let noticeTimeout;
let lastInfoTime = 0;
let refreshingInfo = false;
let timer;
let lastDate;
let lastConfigSignature;
let connectionError = false;
let stopped = false;
const unlisteners = [];

function loadPomodoro() {
  try { return new Pomodoro(JSON.parse(localStorage.getItem(POMODORO_STORAGE_KEY))); }
  catch { return new Pomodoro(); }
}

const pomodoro = loadPomodoro();

function savePomodoro() {
  try { localStorage.setItem(POMODORO_STORAGE_KEY, JSON.stringify(pomodoro.saved)); }
  catch { notify("番茄钟无法保存，请检查应用存储。"); }
}

savePomodoro();

function syncTrayPomodoro() {
  if (!desktop || !invoke) return;
  const timer = pomodoro.active ? {
    phase: pomodoro.phase,
    duration_ms: pomodoro.duration,
    clock: pomodoro.running
      ? { kind: "deadline", milliseconds: pomodoro.deadline }
      : { kind: "paused", milliseconds: pomodoro.remaining },
  } : null;
  const signature = JSON.stringify(timer);
  if (signature === lastTrayTimer) return;
  lastTrayTimer = signature;
  traySync = traySync.then(() => invoke("set_pomodoro_tooltip", { timer })).catch(report);
}

function notify(message, persistent = false) {
  clearTimeout(noticeTimeout);
  $("#notice").textContent = String(message);
  $("#notice").hidden = false;
  $("#mini-notice").textContent = String(message);
  $("#mini-notice").hidden = !config?.mini_mode;
  if (!persistent) noticeTimeout = setTimeout(() => { $("#notice").hidden = true; $("#mini-notice").hidden = true; }, 6000);
}

function report(error) {
  notify(error instanceof Error ? error.message : String(error));
}

function selectView(view) {
  activeView = view;
  for (const name of ["work", "pomodoro"]) {
    $(`#${name}-view`).hidden = name !== view;
    $(`#${name}-view-button`).setAttribute("aria-pressed", String(name === view));
  }
  const label = view === "pomodoro" ? "番茄钟设置" : "打开设置";
  $("#settings-button").setAttribute("aria-label", label);
  $("#settings-button").title = label;
  if (view === "work" && workTimes && !connectionError) renderCurrentTime();
  tickPomodoro();
}

function renderMini() {
  if (!config?.mini_mode || document.hidden) return;
  const timer = pomodoro.active;
  const focus = pomodoro.phase === "focus";
  const value = timer ? {
    status: `pomodoro-${pomodoro.phase}`,
    label: focus ? "番茄钟 · 专注" : pomodoro.longBreak ? "番茄钟 · 长休息" : "番茄钟 · 短休息",
    time: formatPomodoro(pomodoro.remaining),
    words: false,
    mark: pomodoro.running ? "计时中" : "已暂停",
    progress: pomodoro.progress,
    progressLabel: "当前番茄钟阶段进度",
  } : workMini;
  if (!value) return;
  $("#mini-widget").dataset.status = value.status;
  $("#mini-label").textContent = value.label;
  $("#mini-time").textContent = value.time;
  $("#mini-time").classList.toggle("words", value.words);
  $("#mini-time").setAttribute("aria-label", value.timeLabel ?? value.time);
  $("#mini-percent").textContent = value.mark;
  $("#mini-fill").style.strokeDashoffset = String(175.929 * (1 - value.progress / 100));
  $("#mini-ring").setAttribute("aria-label", value.progressLabel);
  $("#mini-ring").setAttribute("aria-valuenow", value.progress.toFixed(1));
}

function renderPomodoro(now) {
  if (document.hidden || config?.mini_mode || activeView !== "pomodoro") return;
  const focus = pomodoro.phase === "focus";
  const plan = focusSchedule(config, now, pomodoro.minutes);
  const short = shortFocus(plan);
  const phase = $("#pomodoro-phase");
  const phaseLabel = short || pomodoro.wrapUpDuration ? "收尾专注" : focus ? "专注时间" : pomodoro.longBreak ? "长休息" : "短休息";
  if (phase.textContent !== phaseLabel) phase.textContent = phaseLabel;
  $("#pomodoro-clock").dataset.phase = pomodoro.phase;
  $("#pomodoro-clock").style.setProperty("--elapsed", `${short ? 0 : pomodoro.progress / 100}turn`);
  $("#pomodoro-time").textContent = formatPomodoro(short ? short * 60_000 : pomodoro.remaining);
  const blocked = !pomodoro.running && focus && (plan?.available ?? 0) < pomodoro.remaining;
  $("#pomodoro-start").textContent = pomodoro.running ? "暂停"
    : short ? `${short} 分钟收尾` : pomodoro.active ? "继续" : focus ? "开始专注" : "开始休息";
  $("#pomodoro-capacity").textContent = plan ? `到下班还能安排约 ${plan.rounds} 个番茄＋短休` : "正在读取作息";
  const hint = $("#pomodoro-schedule-hint");
  hint.hidden = !blocked;
  hint.textContent = short ? `快到${plan.cutoff}了，来不及完整专注，改成 ${short} 分钟收尾`
    : plan?.available ? `距离${plan.cutoff}不足 1 分钟` : plan?.unavailable ?? "正在读取作息";
  const activity = pomodoro.todayActivity(now);
  $("#pomodoro-rounds").textContent = pomodoro.todayRounds(now);
  $("#pomodoro-focus-minutes").textContent = activity.minutes;
  $("#pomodoro-interruptions").textContent = activity.interruptions;
  $("#pomodoro-next").textContent = short || pomodoro.wrapUpDuration ? "收尾完成后停止计时" : focus ? `下一段 · ${pomodoro.nextLongBreak ? "长休息" : "短休息"} ${pomodoro.minutes[pomodoro.nextLongBreak ? "longBreak" : "break"]} 分钟`
    : `下一段 · 专注 ${pomodoro.minutes.focus} 分钟`;
}

function shortFocus(plan) {
  if (!plan || pomodoro.running || pomodoro.phase !== "focus" || plan.available >= pomodoro.remaining) return 0;
  return Math.floor(plan.available / 60_000);
}

function focusLimit(at) {
  return focusSchedule(config, at, pomodoro.minutes)?.available ?? 0;
}

function tickPomodoro() {
  const now = Date.now();
  const finished = pomodoro.update(now, focusLimit);
  if (finished === "focus" || finished === "wrap-up") savePomodoro();
  renderPomodoro(now);
  if (pomodoro.active || finished) renderMini();
  syncTrayPomodoro();
}

function openPomodoroSettings() {
  if (pomodoroDialog.open || dialog.open || switchingMode || saving) return;
  tickPomodoro();
  for (const phase of ["focus", "break", "longBreak"]) {
    pomodoroForm.elements.namedItem(phase).value = pomodoro.minutes[phase];
  }
  pomodoroForm.elements.namedItem("interval").value = pomodoro.interval;
  for (const key of ["autoBreak", "autoFocus"]) pomodoroForm.elements.namedItem(key).checked = pomodoro[key];
  $("#pomodoro-settings-note").hidden = !pomodoro.active;
  pomodoroDialog.showModal();
}

$("#work-view-button").addEventListener("click", () => selectView("work"));
$("#pomodoro-view-button").addEventListener("click", () => selectView("pomodoro"));
function togglePomodoro() {
  const now = Date.now();
  const plan = focusSchedule(config, now, pomodoro.minutes);
  if (!pomodoro.running && pomodoro.phase === "focus" && pomodoro.remaining > (plan?.available ?? 0)) {
    const short = shortFocus(plan);
    if (!short) {
      notify(plan?.available ? `距离${plan.cutoff}不足 1 分钟` : plan?.unavailable ?? "正在读取作息");
      return false;
    }
    pomodoro.startWrapUp(now, short);
    notify(`已开始 ${short} 分钟收尾`);
  } else {
    pomodoro.toggle(now, focusLimit);
    savePomodoro();
  }
  renderPomodoro(now);
  renderMini();
  syncTrayPomodoro();
  scheduleTick();
  return true;
}
$("#pomodoro-start").addEventListener("click", togglePomodoro);
$("#pomodoro-reset").addEventListener("click", () => {
  tickPomodoro();
  pomodoro.reset(Date.now());
  savePomodoro();
  tickPomodoro();
});
$("#pomodoro-settings-close").addEventListener("click", () => pomodoroDialog.close());
$("#pomodoro-settings-cancel").addEventListener("click", () => pomodoroDialog.close());
pomodoroForm.addEventListener("submit", (event) => {
  event.preventDefault();
  tickPomodoro();
  const { elements } = pomodoroForm;
  if (!pomodoro.setMinutes({
    focus: elements.namedItem("focus").valueAsNumber,
    break: elements.namedItem("break").valueAsNumber,
    longBreak: elements.namedItem("longBreak").valueAsNumber,
  }, Date.now())) return;
  pomodoro.interval = elements.namedItem("interval").valueAsNumber;
  pomodoro.autoBreak = elements.namedItem("autoBreak").checked;
  pomodoro.autoFocus = elements.namedItem("autoFocus").checked;
  pomodoroDialog.close();
  savePomodoro();
  tickPomodoro();
});

if (desktop) {
  $("#widget").setAttribute("data-window-drag-region", "");
  unlisteners.push(attachWindowDrag($("#widget"), {
    startDragging: () => window.__TAURI__.window.getCurrentWindow().startDragging(),
    onError: (error) => notify(`窗口拖动失败：${error instanceof Error ? error.message : String(error)}`),
  }));
  unlisteners.push(attachMiniDrag($("#mini-widget"), {
    startDragging: () => window.__TAURI__.window.getCurrentWindow().startDragging(),
    onError: report,
  }));
} else {
  $(".topbar").title = "浏览器预览无法拖动系统窗口，请在桌面版中拖动";
}

function renderConfig(value) {
  workTimes = validateSchedule(value);
  config = value;
  lastConfigSignature = JSON.stringify(value);
  document.documentElement.dataset.theme = value.theme === "pink" ? "pink" : "green";
  document.body.dataset.mini = String(Boolean(value.mini_mode));
  $("#widget").hidden = Boolean(value.mini_mode);
  $("#mini-widget").hidden = !value.mini_mode;
  if (value.mini_mode) {
    if (eventSettings.dialog.open) eventSettings.dialog.close();
    if (dialog.open) dialog.close();
  }
  if (!value.mini_mode) { closeMiniMenu(false); $("#mini-notice").hidden = true; }
  $("#ip-label").hidden = !value.show_ip;
  const pin = $("#pin-button");
  const label = value.always_on_top ? "取消置顶" : "窗口置顶";
  pin.setAttribute("aria-pressed", String(value.always_on_top));
  pin.setAttribute("aria-label", label);
  pin.title = label;
  $("#mini-menu-pin").textContent = value.always_on_top ? "取消置顶" : "置顶";
  $("#reminder-time").textContent = value.reminder_enabled ? value.reminder_time : "已关闭";
  $("#reminder-time").title = value.reminder_enabled ? `每天 ${value.reminder_time} 提醒点外卖` : "外卖提醒已关闭";
}

function renderStats(value) {
  if (value.schedule !== config && JSON.stringify(value.schedule) !== lastConfigSignature) renderConfig(value.schedule);
  if (document.hidden) return;
  const progress = Math.min(100, Math.max(0, value.progress_percent));
  if (config.mini_mode) {
    if (!pomodoro.active) {
      const mini = miniDisplay(value);
      const [hours, minutes] = mini.time.split(":");
      workMini = {
        ...mini,
        status: value.status,
        timeLabel: mini.words ? mini.time : `${hours}小时${minutes}分钟`,
        mark: `${Math.round(progress)}%`,
        progress,
        progressLabel: "有效工时完成比例",
      };
      renderMini();
    }
    return;
  }
  if (activeView !== "work") return;
  const details = STATUS_DETAILS[value.status];
  if (!details) throw new Error("无法识别工作状态，请重新打开应用");
  $("#widget").dataset.status = value.status;
  $("#status-label").textContent = details.label;
  $("#countdown-label").textContent = details.heading;
  const parts = formatCountdown(value.remaining_seconds);
  ["hours", "minutes", "seconds"].forEach((id, index) => { $(`#${id}`).textContent = parts[index]; });
  $("#countdown").setAttribute("aria-label", `${parts[0]}小时${parts[1]}分钟${parts[2]}秒`);
  const now = Date.now();
  const event = selectEvent(eventSettings.settings, value, now);
  const card = $("#guandan-card");
  card.hidden = !event;
  if (event) {
    const display = eventDisplay(event, now);
    card.dataset.reached = String(Boolean(event.reached));
    $("#event-title").textContent = event.title;
    card.dataset.days = String(display.days != null);
    $("#event-prefix").hidden = $("#event-unit").hidden = display.days == null;
    $("#event-time").textContent = display.days ?? display.time;
    $("#guandan-countdown").setAttribute("aria-label", display.time);
    $("#guandan-status").textContent = display.detail;
    const percent = eventProgress(event, now);
    const bar = $("#event-progress");
    bar.hidden = percent == null;
    if (percent != null) bar.value = percent;
  }
  const progressEl = $("#progress-value");
  if (progressEl.firstChild?.nodeType === Node.TEXT_NODE) {
    progressEl.firstChild.textContent = progress.toFixed(1);
  } else {
    progressEl.replaceChildren(document.createTextNode(progress.toFixed(1)), Object.assign(document.createElement("small"), { textContent: "%" }));
  }
  $("#progress-fill").style.width = `${progress}%`;
  $("#progress").setAttribute("aria-valuenow", progress.toFixed(1));
  if (value.date !== lastDate) {
    lastDate = value.date;
    const date = new Date(`${value.date}T12:00:00`);
    $("#date-day").textContent = `${date.getMonth() + 1}月${date.getDate()}日`;
    $("#date-weekday").textContent = ` · ${date.toLocaleDateString("zh-CN", { weekday: "long" })}`;
  }
}

function renderCurrentTime() {
  renderStats({ ...countdownStats(workTimes), schedule: config });
}

function renderInfo() {
  if (info) $("#ip-label").textContent = `IP · ${info.local_ip_suffix ?? "—"}`;
  $("#about-version").textContent = desktop ? (info?.version ? `版本 ${info.version}` : "正在读取版本…") : "浏览器预览";
  const warnings = info?.warnings || [];
  const footer = $("#footer-label");
  footer.hidden = warnings.length === 0;
  footer.textContent = "设置状态需要检查 ⓘ";
  footer.title = warnings.join("\n");
  footer.tabIndex = warnings.length ? 0 : -1;
  $("#schedule-note").textContent = `每天按设置的上下班和午休时间计算。${desktop ? "" : "预览模式不修改系统设置。"}`;
}

async function refreshInfo() {
  if (!invoke || refreshingInfo || Date.now() - lastInfoTime < 30000) return;
  refreshingInfo = true;
  lastInfoTime = Date.now();
  try {
    info = await invoke("get_app_info");
    if (!stopped) renderInfo();
  } catch (error) {
    if (!stopped) report(error);
  } finally {
    refreshingInfo = false;
  }
}

async function sync() {
  if (!invoke || stopped) return;
  if (syncing) { pendingSync = true; return; }
  syncing = true;
  const revision = modeRevision;
  try {
    void refreshInfo();
    const stats = await invoke("get_countdown_stats");
    if (stopped) return;
    if (revision !== modeRevision) { pendingSync = true; return; }
    renderStats(stats);
    tickPomodoro();
    if (connectionError) { connectionError = false; notify("倒计时已重新同步"); }
  } catch (error) {
    if (!connectionError) { connectionError = true; notify(`同步失败：${String(error)}`, true); }
    $("#status-label").textContent = "等待同步";
    if (workMini) workMini.label = "等待同步";
    if (!pomodoro.active) $("#mini-label").textContent = "等待同步";
  } finally {
    syncing = false;
    if (pendingSync && !stopped) { pendingSync = false; void sync(); }
  }
}

async function openSettings() {
  if (dialog.open || pomodoroDialog.open || saving || switchingMode || !invoke || $("#settings-button").disabled) return;
  $("#settings-button").disabled = true;
  try {
    if (config?.mini_mode) await setMiniMode(false);
    const current = await invoke("get_config");
    if (dialog.open) return;
    renderConfig(current);
    for (const key of timeKeys) form.elements.namedItem(key).value = current[key];
    for (const key of toggleKeys) form.elements.namedItem(key).checked = current[key];
    form.elements.namedItem("theme").value = document.documentElement.dataset.theme;
    updateReminderInput();
    $("#settings-error").hidden = true;
    dialog.showModal();
  } catch (error) { report(error); }
  finally { $("#settings-button").disabled = false; }
}

function waitForWindowViewport() {
  const body = document.body;
  const fits = () => Math.abs(innerWidth - body.clientWidth) <= 1
    && Math.abs(innerHeight - body.clientHeight) <= 1;
  if (fits()) return;
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timeout);
      window.removeEventListener("resize", resized);
      resolve();
    };
    const resized = () => { if (fits()) finish(); };
    const timeout = setTimeout(finish, 120);
    window.addEventListener("resize", resized);
  });
}

async function setMiniMode(enabled, expandedView) {
  if (saving || switchingMode || !invoke || !config || config.mini_mode === enabled) return;
  switchingMode = true;
  closeMiniMenu();
  const maskResize = desktop && !document.hidden;
  try {
    if (maskResize) {
      document.body.dataset.resizingWindow = "";
      // Let the WebView paint a clear frame before Windows moves its surface.
      await Promise.race([
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        new Promise(resolve => setTimeout(resolve, 100)),
      ]);
    }
    const next = await invoke("set_mini_mode", { enabled });
    modeRevision += 1;
    if (expandedView) selectView(expandedView);
    renderConfig(next);
    if (maskResize && !document.hidden) await waitForWindowViewport();
  } finally {
    delete document.body.dataset.resizingWindow;
    switchingMode = false;
  }
  if (!document.hidden && matchMedia("(prefers-reduced-motion: no-preference)").matches) {
    const view = $(config.mini_mode ? "#mini-widget" : "#widget");
    view.animate({ opacity: [0.7, 1] }, { duration: 140, easing: "ease-out" });
  }
  void sync();
}
$("#mini-button").addEventListener("click", () => { void setMiniMode(true).catch(report); });
function expand() {
  void setMiniMode(false, pomodoro.active ? "pomodoro" : undefined).catch(report);
}
$("#mini-expand").addEventListener("click", expand);
$("#mini-menu-expand").addEventListener("click", expand);
$("#mini-widget").addEventListener("dblclick", (event) => { if (!event.target.closest("button, [data-no-drag]")) expand(); });
function openMiniMenu(event) {
  event.preventDefault();
  const menu = $("#mini-menu");
  if (!menu.hidden) return;
  const widget = $("#mini-widget");
  miniMenuReturnFocus = widget.contains(document.activeElement) ? document.activeElement : widget;
  menu.hidden = false;
  $("#mini-menu-expand").focus();
  $("#mini-expand").inert = true;
}

function closeMiniMenu(restoreFocus = true) {
  const menu = $("#mini-menu");
  if (menu.hidden) return;
  menu.hidden = true;
  $("#mini-expand").inert = false;
  if (restoreFocus) miniMenuReturnFocus?.focus();
  miniMenuReturnFocus = undefined;
}

function toggleMiniModeFromTray() {
  if (pomodoroDialog.open) return;
  if (dialog.open) {
    if (!saving) {
      const message = $("#settings-error");
      message.textContent = "请先保存或取消当前设置，再切换迷你模式。";
      message.hidden = false;
    }
    return;
  }
  if (!config || $("#settings-button").disabled) return;
  if (config.mini_mode) expand();
  else void setMiniMode(true).catch(report);
}
document.addEventListener("contextmenu", (event) => event.preventDefault());
$("#mini-widget").addEventListener("contextmenu", openMiniMenu);
$("#mini-widget").addEventListener("keydown", (event) => {
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openMiniMenu(event);
  else if (event.key === "Enter" && event.target === $("#mini-widget")) expand();
});
$("#mini-menu-close").addEventListener("click", () => closeMiniMenu());
$("#mini-menu").addEventListener("keydown", (event) => {
  if (event.key !== "Tab") return;
  const items = [...$("#mini-menu").querySelectorAll("button:not([disabled])")];
  if (!items.length) return;
  const index = items.indexOf(document.activeElement);
  const next = event.shiftKey
    ? (index <= 0 ? items.length - 1 : index - 1)
    : (index === -1 || index >= items.length - 1 ? 0 : index + 1);
  event.preventDefault();
  items[next].focus();
});
$("#mini-menu-settings").addEventListener("click", openSettings);
$("#mini-menu-pin").addEventListener("click", () => { closeMiniMenu(); $("#pin-button").click(); });
$("#mini-menu-hide").addEventListener("click", () => { closeMiniMenu(); void hide(); });
$("#mini-notice").addEventListener("click", () => { $("#mini-notice").hidden = true; });

function closeSettings() { if (!saving) dialog.close(); }
function updateReminderInput() {
  form.elements.namedItem("reminder_time").disabled = saving || !form.elements.namedItem("reminder_enabled").checked;
}
form.elements.namedItem("reminder_enabled").addEventListener("change", updateReminderInput);
$("#settings-button").addEventListener("click", () => {
  if (activeView === "pomodoro") openPomodoroSettings();
  else void openSettings();
});
$("#close-settings").addEventListener("click", closeSettings);
$("#cancel-settings").addEventListener("click", closeSettings);
dialog.addEventListener("cancel", (event) => { if (saving) event.preventDefault(); });

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saving) return;
  const next = { ...config };
  for (const key of timeKeys) next[key] = form.elements.namedItem(key).value;
  for (const key of toggleKeys) next[key] = form.elements.namedItem(key).checked;
  next.theme = form.elements.namedItem("theme").value;
  const errorLabel = $("#settings-error");
  errorLabel.hidden = true;
  try {
    validateSchedule(next);
    saving = true;
    for (const element of form.elements) element.disabled = true;
    $("#save-button").textContent = "正在保存…";
    renderConfig(await invoke("save_config", { config: next }));
    dialog.close();
    lastInfoTime = 0;
    await sync();
    notify(desktop ? "设置已保存" : "预览设置已保存，系统设置未修改");
  } catch (error) {
    errorLabel.textContent = error instanceof Error ? error.message : String(error);
    errorLabel.hidden = false;
  } finally {
    saving = false;
    for (const element of form.elements) element.disabled = false;
    updateReminderInput();
    $("#save-button").textContent = "保存设置 ↗";
  }
});

$("#pin-button").addEventListener("click", async () => {
  const button = $("#pin-button");
  button.disabled = true;
  try {
    await invoke("toggle_pin");
    await sync();
    if (!desktop) notify("预览已切换标记；实际置顶请使用桌面版");
  } catch (error) { report(error); }
  finally { button.disabled = false; }
});

async function hide() {
  if (!desktop) { notify("隐藏到托盘请在桌面应用中使用"); return; }
  try { await invoke("hide_window"); } catch (error) { report(error); }
}
$("#hide-button").addEventListener("click", hide);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#mini-menu").hidden) { event.preventDefault(); closeMiniMenu(); return; }
  if (event.key === "Escape" && !dialog.open && !pomodoroDialog.open && !eventSettings.dialog.open) { event.preventDefault(); void hide(); }
});
$("#footer-label").addEventListener("click", () => {
  if (info?.warnings?.length) notify($("#footer-label").title);
});
$("#footer-label").addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); $("#footer-label").click(); }
});
function refreshWindow() {
  tickPomodoro();
  scheduleTick();
  if (!document.hidden) void sync();
}

document.addEventListener("visibilitychange", refreshWindow);
window.addEventListener("focus", refreshWindow);

async function start() {
  try {
    invoke = desktop ? window.__TAURI__.core.invoke : await createPreviewBridge();
    if (desktop) {
      const listen = window.__TAURI__.event.listen;
      unlisteners.push(await listen("open-settings", openSettings));
      unlisteners.push(await listen("toggle-mini-mode", toggleMiniModeFromTray));
      unlisteners.push(await listen("toggle-pomodoro", () => {
        tickPomodoro();
        if (!togglePomodoro() && document.hidden) void invoke("show_window").catch(() => {});
      }));
      unlisteners.push(await listen("widget-shown", refreshWindow));
      unlisteners.push(await listen("config-changed", () => { lastInfoTime = 0; void sync(); }));
      unlisteners.push(await listen("app-error", ({ payload }) => notify(payload)));
    }
    syncTrayPomodoro();
    await sync();
  } catch (error) { notify(`启动失败：${String(error)}`, true); }
}

function scheduleTick() {
  clearTimeout(timer);
  if (stopped || (document.hidden && !pomodoro.running)) return;
  timer = setTimeout(tick, 1000 - Date.now() % 1000);
}

function tick() {
  tickPomodoro();
  if (!document.hidden) {
    if (workTimes && !connectionError) {
      renderCurrentTime();
      void refreshInfo();
    } else if (!syncing) {
      void sync();
    }
  }
  scheduleTick();
}

window.addEventListener("pagehide", () => {
  stopped = true;
  clearTimeout(timer);
  for (const unlisten of unlisteners) unlisten();
});
tickPomodoro();
scheduleTick();
void start();
