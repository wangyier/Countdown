use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

const SAVE_DEBOUNCE: Duration = Duration::from_millis(400);

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
pub struct SavedPosition {
    pub x: i32,
    pub y: i32,
}

#[derive(Default)]
struct PendingPosition {
    latest: Option<(SavedPosition, Instant)>,
}

pub struct PositionSaver {
    path: PathBuf,
    shared: Arc<(Mutex<PendingPosition>, Condvar)>,
}

impl PositionSaver {
    pub fn new(path: PathBuf) -> Self {
        let shared = Arc::new((Mutex::new(PendingPosition::default()), Condvar::new()));
        let worker_shared = Arc::clone(&shared);
        let worker_path = path.clone();
        std::thread::spawn(move || {
            let (lock, cvar) = &*worker_shared;
            let Ok(mut pending) = lock.lock() else {
                return;
            };
            loop {
                let Some((position, deadline)) = pending.latest else {
                    pending = match cvar.wait(pending) {
                        Ok(guard) => guard,
                        Err(_) => return,
                    };
                    continue;
                };
                let now = Instant::now();
                if now < deadline {
                    let result = cvar.wait_timeout(pending, deadline - now);
                    pending = match result {
                        Ok((guard, _)) => guard,
                        Err(_) => return,
                    };
                    continue;
                }
                pending.latest = None;
                drop(pending);
                if let Err(error) = crate::config::write_json_with_sync(&worker_path, &position, false) {
                    eprintln!("窗口位置保存失败：{error}");
                }
                pending = match lock.lock() {
                    Ok(guard) => guard,
                    Err(_) => return,
                };
            }
        });
        Self { path, shared }
    }

    pub fn schedule(&self, position: SavedPosition) {
        let (lock, cvar) = &*self.shared;
        if let Ok(mut pending) = lock.lock() {
            pending.latest = Some((position, Instant::now() + SAVE_DEBOUNCE));
            cvar.notify_one();
        }
    }

    pub fn flush(&self) {
        let (lock, _) = &*self.shared;
        let position = lock
            .lock()
            .ok()
            .and_then(|mut pending| pending.latest.take().map(|(pos, _)| pos));
        if let Some(position) = position {
            if let Err(error) = crate::config::write_json_with_sync(&self.path, &position, false) {
                eprintln!("窗口位置保存失败：{error}");
            }
        }
    }
}

impl SavedPosition {
    pub fn fits(
        &self,
        area: &tauri::PhysicalRect<i32, u32>,
        size: tauri::PhysicalSize<u32>,
    ) -> bool {
        let x = i64::from(self.x);
        let y = i64::from(self.y);
        x >= i64::from(area.position.x)
            && y >= i64::from(area.position.y)
            && x + i64::from(size.width) <= i64::from(area.position.x) + i64::from(area.size.width)
            && y + i64::from(size.height)
                <= i64::from(area.position.y) + i64::from(area.size.height)
    }
}

pub fn restore(window: &tauri::WebviewWindow, directory: &std::path::Path) -> tauri::Result<()> {
    let size = window.outer_size()?;
    let saved = std::fs::read(directory.join("window-position.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SavedPosition>(&bytes).ok());
    if let Some(saved) = saved {
        if window
            .available_monitors()?
            .iter()
            .any(|monitor| saved.fits(monitor.work_area(), size))
        {
            return window.set_position(tauri::PhysicalPosition::new(saved.x, saved.y));
        }
    }
    if let Some(monitor) = window.primary_monitor()? {
        let area = monitor.work_area();
        let margin = (24.0 * monitor.scale_factor()).round() as i64;
        let x = i64::from(area.position.x)
            + (i64::from(area.size.width) - i64::from(size.width) - margin).max(0);
        let y = i64::from(area.position.y)
            + (i64::from(area.size.height) - i64::from(size.height) - margin).max(0);
        window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32))?;
    }
    Ok(())
}

pub fn mode_size(mini: bool) -> tauri::LogicalSize<f64> {
    if mini {
        tauri::LogicalSize::new(220.0, 104.0)
    } else {
        tauri::LogicalSize::new(360.0, 480.0)
    }
}

// Preserve the bottom-right corner when switching sizes, then keep the window reachable.
pub fn resize(window: &tauri::WebviewWindow, mini: bool) -> tauri::Result<()> {
    let old_position = window.outer_position()?;
    let old_size = window.outer_size()?;
    let monitor = window.current_monitor()?;
    let size = mode_size(mini).to_physical::<u32>(window.scale_factor()?);
    let mut x = i64::from(old_position.x) + i64::from(old_size.width) - i64::from(size.width);
    let mut y = i64::from(old_position.y) + i64::from(old_size.height) - i64::from(size.height);
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let left = i64::from(area.position.x);
        let top = i64::from(area.position.y);
        x = x.clamp(
            left,
            left + i64::from(area.size.width.saturating_sub(size.width)),
        );
        y = y.clamp(
            top,
            top + i64::from(area.size.height.saturating_sub(size.height)),
        );
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos,
        };

        // Moving and resizing together keeps Windows from drawing a frame at the old origin.
        let hwnd = window.hwnd()?;
        // SAFETY: Tauri supplies the live top-level window handle for this command.
        let resized = unsafe {
            SetWindowPos(
                hwnd.0,
                std::ptr::null_mut(),
                x as i32,
                y as i32,
                size.width as i32,
                size.height as i32,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
        };
        if resized == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        window.set_size(size)?;
        window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn saved_position_must_fit_current_monitor_work_area() {
        let area = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(-1920, 0),
            size: tauri::PhysicalSize::new(1920, 1040),
        };
        let size = tauri::PhysicalSize::new(360, 480);
        assert!(SavedPosition { x: -400, y: 500 }.fits(&area, size));
        assert!(!SavedPosition { x: 100, y: 500 }.fits(&area, size));
        assert!(!SavedPosition { x: -400, y: 600 }.fits(&area, size));
    }
}
