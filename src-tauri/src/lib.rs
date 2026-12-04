// lib.rs — MyTemple Knowledge Rust 后端
// 模块入口 + Tauri command 注册。
// Phase 5 纯原生架构：Rust 负责全部 API（文件I/O/加密/搜索/图谱/RAG），
// WebView2 运行前端 SPA，不再依赖 Node.js sidecar。

pub mod agent_policy;
pub mod app;
pub mod converter;
pub mod cursor_overlay;
pub mod doc_views;
pub mod frontmatter;

mod global_capture;
pub mod handlers;
pub mod ipc;
pub mod lan;
pub mod license;
pub mod path_guard;
pub mod rag;
pub mod security;
pub mod server;
pub mod utils;

// 全局分配器：mimalloc（见 Cargo.toml 依赖处注释）。
// 必须在任何分配发生前声明；对业务代码零侵入。
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use serde::{Deserialize, Serialize};
use std::fs as stdfs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{Emitter, Listener, Manager};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

// ── 全局 AppHandle 单例 ──
// HTTP handler（axum）需要弹原生对话框（save-as / 打开文件 / 定位文件夹），
// 这些能力都在 tauri::AppHandle 上，而 axum 的 ServerState 不含 AppHandle。
// 用 OnceLock 在 Tauri setup 时注入一次，此后全进程可安全获取。
pub static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
pub static SERVER_PORT: OnceLock<u16> = OnceLock::new();

/// 托盘图标是否创建成功。
/// 只有它为 true 时才拦截「所有窗口关闭 → 退出进程」：避免托盘创建失败（例如无 shell 环境）
/// 时应用既没有托盘也没有窗口，用户完全无法退出。
static TRAY_READY: AtomicBool = AtomicBool::new(false);

// ── 主窗口创建 / 重建 ─────────────────────────────────────
/// 页面加载完成后延迟触发一次合成层自愈（force=false 走 1.5s 去抖）。
/// 背景（v2.3.11 实测）：冷启动时 GPU 进程比主进程晚 ~18s 才创建，setup 里的
/// 2.5s/6s 自愈落在页面加载完成之前，等于空抖；以「页面真正就绪」为基准再补
/// 一次，覆盖首绘后的脆弱窗口期。多次触发无害（去抖 + 每次成本约 1 帧）。
fn schedule_page_load_nudge(window: &tauri::WebviewWindow) {
    let h = window.app_handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        crate::nudge_webview_composition(&h, false);
    });
}

/// 创建主窗口（冷启动与「关闭后重开」共用同一套窗口参数，避免两处走样）。
/// 一律以 visible(false) 创建：显示时机由调用方决定（冷启动等 splash DOM ready；
/// 重开等页面 on_page_load），避免先露出白底一帧。
fn create_main_window(
    app: &tauri::AppHandle,
    url: tauri::WebviewUrl,
    show_on_page_load: bool,
) -> tauri::Result<tauri::WebviewWindow> {
    let mut builder = tauri::WebviewWindowBuilder::new(app, "main", url)
        .title("MyTemple Knowledge")
        .inner_size(1280.0, 820.0)
        .min_inner_size(960.0, 640.0)
        .maximized(true)
        .resizable(true)
        .center()
        .visible(false);
    if show_on_page_load {
        builder = builder.on_page_load(|window, _payload| {
            let _ = window.show();
            let _ = window.set_focus();
            schedule_page_load_nudge(&window);
        });
    } else {
        // 冷启动（splash 模式）也要挂钩：页面真正就绪才是自愈的正确基准时刻。
        builder = builder.on_page_load(|window, _payload| {
            schedule_page_load_nudge(&window);
        });
    }
    let win = builder.build()?;
    // 合成层自愈挂钩（详见 nudge_webview_composition）：最小化恢复（重新聚焦）与
    // DPI 变化是实测的白屏触发点；事件后抖动 webview bounds 强制整棵视觉树重绘。
    // 去抖在 nudge_webview_composition 内部（1.5s）。
    {
        use tauri::Manager as _;
        let h = win.app_handle().clone();
        win.on_window_event(move |event| {
            if matches!(
                event,
                tauri::WindowEvent::Focused(true) | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                let h2 = h.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    crate::nudge_webview_composition(&h2, false);
                });
            }
        });
    }
    Ok(win)
}

/// 主窗口已被关闭（销毁）后重新打开。
///
/// 为什么需要它：主窗口关闭后**进程不会退出**——启动时预创建的隐藏截图/录屏窗口仍在，
/// 不算 Tauri 的「所有窗口已关闭」（且没有托盘图标可供唤回）。此时用户点桌面快捷方式，
/// 单实例保护会让新进程立即退出，回调里若只做 `get_webview_window("main")` 的 show，
/// 拿到的是 None，结果就是「点了完全没反应」。因此这里负责重建主窗口。
///
/// 重开时 axum 与 AppState 都已就绪，直接加载应用首页（index.html 自带启动遮罩，不会白屏）。
fn reopen_main_window(app: &tauri::AppHandle) {
    use tauri::Manager as _;
    if app.get_webview_window("main").is_some() {
        return;
    }
    let port = crate::SERVER_PORT.get().copied().unwrap_or(7321);
    let url = match url::Url::parse(&format!("http://127.0.0.1:{}/?skipSplash=1", port)) {
        Ok(u) => u,
        Err(e) => {
            log::error!("[single-instance] 主窗口 URL 解析失败: {}", e);
            return;
        }
    };
    match create_main_window(app, tauri::WebviewUrl::External(url), true) {
        Ok(win) => {
            log::info!("[single-instance] 主窗口已被关闭，重新创建并等待页面就绪后显示");
            // 兜底：若 on_page_load 因异常未触发，1.5 秒后强制显示，绝不出现「点了没反应」
            let win_fallback = win.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                if !win_fallback.is_visible().unwrap_or(false) {
                    log::warn!("[single-instance] on_page_load 未触发，兜底显示主窗口");
                    if let Err(e) = win_fallback.show() {
                        log::error!("[single-instance] 兜底显示失败（窗口可能已被销毁）: {}", e);
                    }
                    let _ = win_fallback.set_focus();
                }
            });
        }
        Err(e) => log::error!("[single-instance] 主窗口重建失败: {}", e),
    }
}

/// 把主窗口唤回到前台：窗口还在就还原+聚焦，已被关闭则重建。
///
/// 单实例回调与托盘「显示主界面」共用这一条路径，保证任何唤回入口行为一致。
fn show_or_reopen_main(app: &tauri::AppHandle) {
    use tauri::Manager as _;
    match app.get_webview_window("main") {
        Some(win) => {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            log::info!("[main-window] 主窗口已存在，还原并聚焦到前台");
        }
        None => reopen_main_window(app),
    }
}

// ── WebView2 合成层自愈 ───────────────────────────────────
/// 强制 WebView2 重新合成一帧（修复「窗口只剩主题背景、界面整体不画」的合成层丢失）。
///
/// 背景：DirectComposition 下 WebView2 有一个已知类别的缺陷——窗口尺寸/DPI 变化或
/// 最小化恢复后，合成树只更新部分区域：DOM 全部健康、computed style 全部可见，
/// 但屏幕上就是不画（v2.3.9 的 DOM watchdog 正是检测不到这种场景，用户实测复现）。
/// 把 WebView2 控件的 bounds 抖动 1px 再复原，强制整棵视觉树重新排版重绘：
///   · 不重建页面、不丢编辑状态（区别于 reload）；
///   · 不动窗口本身，最大化状态不受影响（区别于 set_size 抖动窗口）；
///   · 全程约 1 帧（16ms），肉眼不可感知。
/// 触发时机：启动完成后 2.5s/6s 各一次；窗口重新聚焦（覆盖最小化恢复）与 DPI 变化后；
/// 以及用户点「显示修复」按钮（POST /api/window/nudge / tauri 命令 api_window_nudge）。
/// 返回是否找到主窗口（便于诊断；真正的绘制结果无法从进程内验证）。
/// 去抖：同类事件（如连续聚焦）在 1.5s 内只抖一次。
static LAST_NUDGE_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

pub fn nudge_webview_composition(app: &tauri::AppHandle, force: bool) -> bool {
    use std::sync::atomic::Ordering;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if !force {
        let last = LAST_NUDGE_MS.load(Ordering::Relaxed);
        if now_ms - last < 1500 {
            return false; // 去抖窗口内，跳过
        }
    }
    LAST_NUDGE_MS.store(now_ms, Ordering::Relaxed);
    let Some(win) = app.get_webview_window("main") else {
        log::warn!("[render-nudge] 主窗口不存在，跳过合成层自愈");
        return false;
    };
    // 最小化时不白抖：窗口最小化期间 DWM 不需要新帧，周期性 nudge 只会
    // 白白制造一次整窗重排/重绘（GPU/内存白白消耗，v2.3.12 实测）。
    // force=true（用户点「显示修复」）不受限——用户主动触发就该执行。
    if !force && win.is_minimized().unwrap_or(false) {
        return false;
    }
    #[cfg(windows)]
    {
        let r = win.with_webview(move |webview| {
            // with_webview 的回调在主线程执行；两次 SetBounds 之间不 sleep，
            // 依靠 WebView2 消息泵处理两个改尺寸消息，等效于「抖一下再回来」。
            let controller = webview.controller();
            unsafe {
                use windows::Win32::Foundation::RECT;
                let mut rect = RECT::default();
                if controller.Bounds(&mut rect).is_err() {
                    log::warn!("[render-nudge] 读取 WebView2 bounds 失败，跳过");
                    return;
                }
                let bumped = RECT {
                    left: rect.left,
                    top: rect.top,
                    right: rect.right + 1,
                    bottom: rect.bottom,
                };
                if let Err(e) = controller.SetBounds(bumped) {
                    log::warn!("[render-nudge] SetBounds(+1px) 失败: {}", e);
                    return;
                }
                if let Err(e) = controller.SetBounds(rect) {
                    log::warn!("[render-nudge] SetBounds(还原) 失败: {}", e);
                }
                // 位置失同步修复（v2.3.11 实测补充）：虚拟显示器拓扑 / DPI 翻转后，
                // DComp 视觉树可能与实际窗口位置失同步——画面只剩背景、fixed 独立层
                // 幸存，bounds 抖动与 GPU 进程重启都救不回；NotifyParentWindowPositionChanged
                // 是 WebView2 官方为该失同步提供的修复入口，与 bounds 往返互补。
                if let Err(e) = controller.NotifyParentWindowPositionChanged() {
                    log::warn!("[render-nudge] NotifyParentWindowPositionChanged 失败: {}", e);
                }
            }
        });
        if let Err(e) = r {
            log::warn!("[render-nudge] with_webview 调度失败: {}", e);
            return false;
        }
        log::info!("[render-nudge] 已触发 WebView2 合成层自愈（bounds 1px 往返 + 位置失同步修复 + 内容级提交）");
        // 内容级强制提交：仅有表面动作不够——实测合成器会卡在「脏但不提交」，
        // 只有页面内容布局变化能踢出（Ctrl+Q 切侧栏立即恢复）。
        // __forceContentRepaint 用 will-change 层创建/销毁制造等效布局事件。
        let _ = win.eval(
            "try{ if (window.__forceContentRepaint) window.__forceContentRepaint(); }catch(e){}",
        );
        true
    }
    #[cfg(not(windows))]
    {
        let _ = win;
        false
    }
}

// ── 低显存模式：WebView2 内存使用目标 ─────────────────────
/// 当前低显存目标（前端开关状态；截图/录屏窗口按需重建时据此继承）。
pub static MEMORY_TARGET_LOW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 对单个 webview 窗口设置 MemoryUsageTargetLevel。
/// 返回 true = 接口调用成功（false = 运行时版本过旧不支持 ICoreWebView2_19）。
pub fn apply_memory_target_to_window(win: &tauri::WebviewWindow, low: bool) -> bool {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows::core::Interface as _;
        let target = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };
        let name = win.label().to_string();
        win.with_webview(move |webview| {
            let controller = webview.controller();
            unsafe {
                if let Ok(core) = controller.CoreWebView2() {
                    if let Ok(w19) = core.cast::<ICoreWebView2_19>() {
                        if let Err(e) = w19.SetMemoryUsageTargetLevel(target) {
                            log::warn!("[memory-target] {} SetMemoryUsageTargetLevel 失败: {}", name, e);
                        }
                    }
                }
            }
        })
        .is_ok()
    }
    #[cfg(not(windows))]
    {
        let _ = (win, low);
        false
    }
}

/// 通过 ICoreWebView2_19::MemoryUsageTargetLevel 告诉 WebView2 运行时
/// 「以低内存为目标」。这是 WebView2 官方为降低内存占用提供的入口：
/// 运行时会削减解码图片缓存、光栅 tile 缓存、GPU 纹理/命令缓存等，
/// 前端「低显存模式」开关（POST /api/memory/target）实时切换，关闭时恢复 NORMAL。
///
/// 遍历全部 webview 窗口（主窗口 + 预创建的截图/录屏窗口；GPU 进程是
/// 同一浏览器进程树共享的，逐窗口设置即可覆盖整个进程树）。
/// 返回设置成功的窗口数（0 = 运行时版本过旧不支持该接口，前端静默忽略）。
pub fn set_memory_usage_target(app: &tauri::AppHandle, low: bool) -> usize {
    use tauri::Manager as _;
    use std::sync::atomic::Ordering;
    MEMORY_TARGET_LOW.store(low, Ordering::Relaxed);
    let mut applied = 0usize;
    for (_name, win) in app.webview_windows() {
        if apply_memory_target_to_window(&win, low) {
            applied += 1;
        }
    }
    log::info!(
        "[memory-target] MemoryUsageTargetLevel -> {}（覆盖 {} 个 webview）",
        if low { "LOW" } else { "NORMAL" },
        applied
    );
    applied
}

// ── 系统托盘 ──────────────────────────────────────────────
/// 创建托盘图标。
///
/// 为什么需要：关闭主窗口后进程仍要常驻后台（全局快捷键 Alt+A/Alt+M 保持可用），
/// 而此前没有任何 UI 出口——只能靠任务管理器结束进程。托盘补上这个出口：
///   · 左键单击 → 唤回主界面（窗口在则聚焦，已关闭则重建）
///   · 右键菜单 → 显示主界面 / 区域截图 / 区域录屏 / 退出
///
/// 配套：成功后置 TRAY_READY，`run()` 的回调据此在「所有窗口已关闭」时 prevent_exit，
/// 让常驻真正成立（否则预创建的隐藏窗口被回收后整个进程会跟着退出、托盘一起消失）。
fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItemBuilder::with_id("tray_show", "显示主界面").build(app)?;
    let shot_item = MenuItemBuilder::with_id("tray_screenshot", "区域截图（Alt+A）").build(app)?;
    let record_item = MenuItemBuilder::with_id("tray_record", "区域录屏（Alt+M）").build(app)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "退出 MyTemple Knowledge").build(app)?;
    let menu = Menu::with_items(
        app,
        &[&show_item, &shot_item, &record_item, &separator, &quit_item],
    )?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("MyTemple Knowledge")
        // 左键留给「唤回主界面」，菜单走右键（Windows 习惯）
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => {
                log::info!("[tray] 菜单：显示主界面");
                show_or_reopen_main(app);
            }
            "tray_screenshot" => {
                let app_clone = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    crate::global_capture::trigger_screenshot(app_clone);
                });
            }
            "tray_record" => {
                let app_clone = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    crate::global_capture::trigger_record(app_clone);
                });
            }
            "tray_quit" => {
                log::info!("[tray] 菜单：退出应用");
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_or_reopen_main(tray.app_handle());
            }
        });

    // 复用窗口图标：tauri.conf.json 的 icon[0] 已由 tauri-build 编进二进制，
    // 无需额外打包资源（app 图标缺失时托盘退化为无图标项，不影响其余功能）
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    TRAY_READY.store(true, Ordering::SeqCst);
    log::info!("[tray] 托盘图标已创建");
    Ok(())
}

// ── Tauri 应用入口 ────────────────────────────────────────
/// 启动 Tauri 应用（Phase 5 纯原生模式）：
///   0. 确保 WebView2Loader.dll 与 exe 同级
///   1. 创建一个未初始化的 AppState + RAG（内存为空，但可以读）
///   2. 立即启动 axum 服务器（先提供静态资源 splash.html + boot.webp）
///   3. 轮询 axum 就绪后，窗口导航到 /splash.html（真实启动页：boot.webp 背景 + 进度条）
///   4. 后台 init AppState + RAG 加载，每个阶段通过 window.eval 更新进度条
///   5. 全部就绪后 navigate 到 /，前端 index.html 内的 appSplash 继续显示自己的进度条
pub fn run() {
    env_logger::init();

    // ── 0. 修复 WebView2Loader.dll 位置 ──────────────────
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let dll_in_exe_dir = exe_dir.join("WebView2Loader.dll");
            if !dll_in_exe_dir.exists() {
                let candidates: Vec<PathBuf> = vec![
                    exe_dir.join("resources").join("WebView2Loader.dll"),
                    exe_dir.join("WebView2Loader.dll"),
                ];
                for src in candidates {
                    if src.exists() {
                        match stdfs::copy(&src, &dll_in_exe_dir) {
                            Ok(_) => {
                                log::info!("已把 WebView2Loader.dll 复制到 {:?}", exe_dir);
                                break;
                            }
                            Err(e) => log::warn!("复制 WebView2Loader.dll 失败 {:?}->{:?}: {}", src, dll_in_exe_dir, e),
                        }
                    }
                }
            }
        }
    }

    let requested_port: u16 = std::env::var("MYTEMPLE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(7321);
    // axum 端口写死 7321 容易在"其他电脑"上被占用/WMI/防火墙/VPN/浏览器 devtools 占位
    // server::run() 内部会 7321..=7420 顺序回滚，返回真实绑定 ServerBound.port
    let (server_port_tx, mut server_port_rx) = tokio::sync::oneshot::channel::<u16>();
    // 初始化默认"期望就是 requested_port"，并在 server::run OK 后立即回填真实端口
    let data_root = std::env::var("MYTEMPLE_DATA_ROOT")
        .ok()
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var("APPDATA")
                .map(PathBuf::from)
                .map(|p| p.join("MyTemple Knowledge"))
                .unwrap_or_else(|_| PathBuf::from("."))
        });

    // ── 0.1 注入 data_root + 后台预热授权缓存 ──────────────
    // 先注入 data_root，预热线程才能读写 .hwcache 磁盘缓存；缓存命中时免跑 WMI
    // （实测 Processor 1.6s + OS 1.1s + ipconfig 0.3s），冷启动从秒级降到微秒级。
    // MachineGuid 校验确保缓存无法跨机克隆，机器码算法不变、已签发授权码全部继续有效。
    crate::license::init_license(&data_root);
    std::thread::spawn(|| {
        crate::license::prewarm_caches();
    });

    // 1) 预创建"空" AppState + RAG：字段均为 Arc<RwLock<Vec/None>>，API 可读（为空值），不会 crash
    //    init() 稍后在 splash 进度阶段填充这些字段
    let empty_app_state = std::sync::Arc::new(app::AppState::new(data_root.clone()));
    let empty_rag = std::sync::Arc::new(rag::RagService::new(&data_root));

    let data_root_for_init = data_root.clone();

    tauri::Builder::default()
        // ── 单实例保护：必须是第一个注册的插件 ──
        // 第二次启动进程时该回调在【新进程】里执行，new 之后应立即退出（插件内部处理），
        // 这里负责把已有实例的主窗口调到前台，实现"重复点快捷方式 = 聚焦已有窗口"。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 主窗口被用户关闭过（进程因预创建的隐藏窗口仍在后台存活）时必须重建，
            // 否则第二次启动的进程直接退出、老进程又没有窗口，表现为「点快捷方式没反应」。
            // show_or_reopen_main 内部已区分「窗口还在 → 聚焦」与「已关闭 → 重建」。
            log::info!("[single-instance] 检测到重复启动，唤回主窗口");
            show_or_reopen_main(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // ── 全局快捷键：Alt+A 区域截图 / Alt+M 区域录屏（软件启动即生效，后台也能响应） ──
        // 关键：NOT in Builder.with_shortcuts()！Builder.build() 内部注册失败会直接 panic（HotKey already registered），
        // 导致软件完全无法启动。改为 plugin 只初始化 manager（零注册），setup 中用 on_shortcut() 逐个尝试，
        // 失败只打日志 + 降级，永远不 crash。
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|_, _, _| {}) // placeholder，setup 中再注册真实 handler
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            // ── 导入/导出 原生对话框（旧 5 条） ──
            tauri_cmd::cmd_export_save_as,
            tauri_cmd::cmd_open_exported_file,
            tauri_cmd::cmd_reveal_exported_file_in_folder,
            tauri_cmd::cmd_import_pick_files,
            tauri_cmd::cmd_import_read_file,
            // ── 工作区（7） ──
            tauri_cmd::api_get_workspaces,
            tauri_cmd::api_add_workspace,
            tauri_cmd::api_remove_workspace,
            tauri_cmd::api_rename_workspace,
            tauri_cmd::api_set_default_workspace,
            tauri_cmd::api_show_workspace,
            tauri_cmd::api_set_md_only,
            // ── 树 + 缓存刷新 ──
            tauri_cmd::api_get_tree,
            tauri_cmd::api_refresh_cache,
            // ── 文件 CRUD（3） + 文档 API（6） ──
            tauri_cmd::api_list_files,
            tauri_cmd::api_read_file,
            tauri_cmd::api_save_file,
            tauri_cmd::api_delete_file,
            tauri_cmd::api_get_doc,
            tauri_cmd::api_check_doc,
            tauri_cmd::api_save_doc,
            tauri_cmd::api_delete_docs,
            tauri_cmd::api_create_folder,
            tauri_cmd::api_create_document,
            // ── 搜索 + 图谱 ──
            tauri_cmd::api_search,
            tauri_cmd::api_get_graph,
            // ── Move/Copy/Rename（3） ──
            tauri_cmd::api_move_entry,
            tauri_cmd::api_copy_entry,
            tauri_cmd::api_rename_entry,
            // ── Frontmatter（3） ──
            tauri_cmd::api_get_frontmatter,
            tauri_cmd::api_preview_frontmatter,
            tauri_cmd::api_apply_frontmatter,
            // ── 系统操作（3） ──
            tauri_cmd::api_open_folder,
            tauri_cmd::api_open_url,
            tauri_cmd::api_browse_folder,
            tauri_cmd::api_window_nudge,
            tauri_cmd::api_memory_target,
            // ── 版本 & 系统路径 & 健康检查 ──
            tauri_cmd::api_get_version,
            tauri_cmd::api_get_system_paths,
            tauri_cmd::api_health,
            tauri_cmd::api_knowledge_health,
            // ── 授权（4） ──
            tauri_cmd::api_license_status,
            tauri_cmd::api_license_check,
            tauri_cmd::api_license_activate,
            tauri_cmd::api_license_deactivate,
            // ── 原生录屏（xcap DXGI，零弹窗） ──
            tauri_cmd::api_start_native_record,
            tauri_cmd::api_stop_native_record,
            // ── 原生截图（xcap GDI，零弹窗）：JS keydown 兜底 ──
            tauri_cmd::api_trigger_screenshot,
            tauri_cmd::api_trigger_record,
            // ── 截图窗口 IPC（独立无边框透明全屏窗口） ──
            tauri_cmd::screenshot_window_ready,
            tauri_cmd::screenshot_get_file,
            tauri_cmd::screenshot_result,
            tauri_cmd::screenshot_browse_folder,
            tauri_cmd::screenshot_ocr,
            tauri_cmd::screenshot_window_close,
            // ── 录屏窗口 IPC（独立无边框透明全屏窗口） ──
            tauri_cmd::recorder_window_ready,
            tauri_cmd::recorder_result,
            tauri_cmd::recorder_window_close,
            tauri_cmd::recorder_set_ignore_cursor,
            tauri_cmd::recorder_enter_capture_mode,
            tauri_cmd::recorder_exit_capture_mode,
            tauri_cmd::recorder_browse_folder,
            // ── 安全防护 ──
            tauri_cmd::api_security_check,
            tauri_cmd::api_security_init,
            // ── 自动更新 ──
            tauri_cmd::api_update_download_and_install,
        ])
        .setup(move |app| -> Result<(), Box<dyn std::error::Error>> {
            // 注入全局 AppHandle 单例：HTTP handler（axum）需要弹原生对话框
            // （save-as / 打开文件 / 定位文件夹），必须通过此句柄调用 dialog plugin。
            let _ = APP_HANDLE.set(app.handle().clone());

            // ── 启动期合成层自愈：用户实测「启动完成即白屏」且 DOM watchdog 检测不到，
            //    主动在 2.5s/6s 各抖一次 webview bounds（1px 往返，不可感知）。──
            {
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(2500));
                    crate::nudge_webview_composition(&h, true);
                    std::thread::sleep(std::time::Duration::from_millis(3500));
                    crate::nudge_webview_composition(&h, false);
                });
            }

            // ── 周期性静默自愈兜底（v2.3.11）：虚拟显示器（远程会话/模拟器）连入
            //    断开造成的合成失效未必产生任何到达应用的窗口事件，事件驱动覆盖不了
            //    所有触发点；每 45s 走一次轻量自愈（force=false，1.5s 去抖内不重复），
            //    成本约 1 帧、不可感知。窗口不存在时 nudge 内部会安全跳过。──
            {
                let h = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(45));
                    crate::nudge_webview_composition(&h, false);
                });
            }

            // ── 安全防护初始化 ──
            {
                let integrity = crate::security::verify_binary_integrity();
                let debugger = crate::security::check_debugger();
                if !integrity {
                    log::error!("[startup] 二进制完整性校验失败！软件可能被篡改");
                }
                if debugger {
                    log::warn!("[startup] 检测到调试器/逆向工具附加");
                }
            }

            // ── 全局快捷键注册（逐个 try，失败只降级不 panic） ──
            // 不在 Builder.with_shortcuts() 阶段注册，因为 manager.register() 失败会导致
            // PluginInitialization("HotKey already registered") 直接 crash。
            {
                use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
                let gs = app.global_shortcut();
                // Alt+A → 截图
                // 直接在 Rust 端触发截图（不依赖前端 win.eval，窗口后台/最小化时也能工作）
                let alt_a_ok = match gs.on_shortcut::<&str, _>("alt+a", |app, _sc, event| {
                    if event.state != ShortcutState::Pressed { return; }
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::global_capture::trigger_screenshot(app_clone);
                    });
                }) {
                    Ok(_) => { log::info!("[global-shortcut] Alt+A 注册成功"); true }
                    Err(e) => { log::warn!("[global-shortcut] Alt+A 注册失败: {} → 降级 JS 快捷键", e); false }
                };
                // Alt+M → 录屏（独立窗口，不调起主窗口）
                let alt_m_ok = match gs.on_shortcut::<&str, _>("alt+m", |app, _sc, event| {
                    if event.state != ShortcutState::Pressed { return; }
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        crate::global_capture::trigger_record(app_clone);
                    });
                }) {
                    Ok(_) => { log::info!("[global-shortcut] Alt+M 注册成功"); true }
                    Err(e) => { log::warn!("[global-shortcut] Alt+M 注册失败: {} → 降级 JS 快捷键", e); false }
                };
                let _ = app.emit("global-shortcut-status", serde_json::json!({"altA": alt_a_ok, "altM": alt_m_ok}));
            }

            // 注册 IPC 共享状态：与 axum 共用同一 AppState+RAG，避免双缓存
            // (注意：共享 Arc 已通过 builder.manage 在 setup 前注册，此处仅保持可观测性)
            use tauri::Manager as _;
            let srv = std::sync::Arc::new(server::ServerState {
                app: empty_app_state.clone(),
                rag: empty_rag.clone(),
            });
            app.manage(srv.clone());

            // 0) 读取命令行文件路径参数（Windows 右键"打开方式"/"用 MyTemple 打开"传入）
            //    约定：跳过 argv[0]（exe 自身），收集后续参数中以 .md/.markdown/.txt 结尾的
            let open_paths: Vec<String> = std::env::args()
                .skip(1)
                .filter(|a| {
                    let lower = a.to_lowercase();
                    lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".txt") || lower.ends_with(".html")
                })
                .collect();
            log::info!("[boot] 命令行文件参数: {:?}", open_paths);
            // 存到 AppHandle 可管理的状态，稍后前端 init 后 emit
            let app_handle_clone = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // 等待前端初始化（最多 5s），让 splash 先完成、API 就绪
                let mut wait_ms = 100u64;
                while wait_ms < 5000 {
                    tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
                    wait_ms = (wait_ms as f64 * 1.4) as u64;
                    if let Some(window) = app_handle_clone.get_webview_window("main") {
                        if window.url().is_ok() { break; }
                    }
                }
                if !open_paths.is_empty() {
                    match app_handle_clone.emit("open-files", &open_paths) {
                        Ok(_) => log::info!("[boot] 已向前端 emit open-files: {:?}", open_paths),
                        Err(e) => log::warn!("[boot] emit open-files 失败: {}", e),
                    }
                }
            });

            // 1) 启动 axum（立即：即使 API state 为空也 OK，splash 阶段只需静态文件）
            //    注意：AppState 内部字段用 Arc<RwLock>，init 过程中写入会被所有 API handler 立刻看到
            //    server::run 不阻塞返回 -> ServerBound { port: real_port }，我们通过 oneshot 回传
            let state_for_server = empty_app_state.clone();
            let rag_for_server = empty_rag.clone();
            tauri::async_runtime::spawn(async move {
                match server::run(requested_port, state_for_server.clone(), rag_for_server.clone()).await {
                    Ok(bound) => {
                        let _ = server_port_tx.send(bound.port);
                        let _ = crate::SERVER_PORT.set(bound.port);
                        // 局域网共享自启动：持久化配置 enabled=true 时重新开启访客监听
                        //（PIN/token 每次启动重新生成，不持久化）
                        let lan_sstate = std::sync::Arc::new(server::ServerState {
                            app: state_for_server.clone(),
                            rag: rag_for_server.clone(),
                        });
                        state_for_server.lan.clone().autostart(lan_sstate).await;
                        // server::run 已经内部 tokio::spawn 了 axum.serve 循环，
                        // 这里 await 一个"永不结束的 sleep"让本 task 不退出
                        loop {
                            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                        }
                    }
                    Err(e) => {
                        log::error!("[boot] axum 服务器启动失败 (端口范围占用/权限?): {}", e);
                    }
                }
            });

            // 主窗口：先 about:blank 作为 fallback（避免 Tauri 的 App URL 用资源协议 404 导致绿屏），
            // 等 axum 起来后再 navigate 到 splash.html（参数见 create_main_window）
            let window = create_main_window(
                app.handle(),
                tauri::WebviewUrl::External(url::Url::parse("about:blank").unwrap()),
                false,
            )?;

            // ── 系统托盘：给「关闭主窗口后仍在后台常驻」的进程一个 UI 出口 ──
            // 失败只降级打日志，绝不影响应用启动；TRAY_READY 决定是否拦截「窗口全关即退出」。
            if let Err(e) = setup_tray(app.handle()) {
                log::warn!("[tray] 托盘图标创建失败: {}（应用继续运行；无托盘时关闭窗口即退出）", e);
            }

            // 启动后台任务（async，可 .await）：先等真实端口，再轮询 axum → 注入 splash →
            // init AppState (进度更新) → 加载 RAG (进度更新) → navigate 到 /
            let window_clone = window.clone();
            let app_state_to_init = empty_app_state.clone();
            let rag_to_load = empty_rag.clone();
            let data_root_inner = data_root_for_init.clone();

            tauri::async_runtime::spawn(async move {
                // 1) 等待真实端口回填（setup() 是同步的，所以只能放到本 async 块里）
                let port_res = tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    &mut server_port_rx,
                )
                .await;
                let real_port: u16 = match port_res {
                    Ok(Ok(p)) => p,
                    Ok(Err(_)) => requested_port,
                    Err(_) => {
                        log::error!("[boot] 等待 axum 端口回传超时，回退到 requested_port={}", requested_port);
                        requested_port
                    }
                };
                let axum_home = format!("http://127.0.0.1:{}/?skipSplash=1", real_port);
                let axum_splash = format!("http://127.0.0.1:{}/splash.html", real_port);
                log::info!("[boot] axum 真实端口 {} (请求 {})，splash={}", real_port, requested_port, axum_splash);
                let splash_url = axum_splash.clone();
                let home_url = axum_home.clone();

                // 2) axum 已就绪：server::run 在 bind_first_available 成功后通过
                //    oneshot 回传 port，此时 TcpListener 已绑定，无需再轮询 TCP connect。
                //    3) 注册 splash_ready 事件监听，再 navigate 到 splash.html
                let (splash_ready_tx, splash_ready_rx) = tokio::sync::oneshot::channel::<()>();
                let splash_ready_tx = std::sync::Mutex::new(Some(splash_ready_tx));
                let _splash_event_id = window_clone.listen("splash_ready", move |_event| {
                    if let Ok(mut guard) = splash_ready_tx.lock() {
                        if let Some(tx) = guard.take() {
                            let _ = tx.send(());
                        }
                    }
                });

                match url::Url::parse(&splash_url) {
                    Ok(parsed) => {
                        if let Err(e) = window_clone.navigate(parsed) {
                            log::warn!("[boot] splash navigate 失败 {:?}，改用 eval 兜底", e);
                            let _ = window_clone.eval(&format!("document.location.href = {:?};", splash_url));
                        }
                    }
                    Err(e) => log::error!("[boot] splash URL 解析失败: {}", e),
                }

                // 等待 splash.html 通过 Tauri 事件通知 DOM 就绪（3s 超时兜底）
                match tokio::time::timeout(
                    std::time::Duration::from_secs(3),
                    splash_ready_rx,
                ).await {
                    Ok(Ok(())) => log::info!("[boot] splash DOM ready"),
                    _ => log::warn!("[boot] splash_ready 超时，直接显示窗口"),
                }
                let _ = window_clone.show();

                // 预创建截图/录屏窗口（隐藏），用户首次按快捷键时毫秒级响应
                // 对标微信：软件启动时截图窗口就已就绪，按快捷键只做 show
                let preload_app = window_clone.app_handle().clone();
                let preload_port = real_port;
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    crate::global_capture::precreate_windows(&preload_app, preload_port);
                });

                // Helper: 通过 JS 更新 splash 进度条 & 文本
                let update_progress = |pct: u32, text: &str| -> String {
                    format!(
                        "void(function(){{var f=document.getElementById('splashProgressFill');var p=document.getElementById('splashProgressPct');var t=document.getElementById('splashProgressText');if(f)f.style.width='{}%';if(p)p.textContent='{}%';if(t)t.textContent={:?};}})();",
                        pct, pct, text
                    )
                };

                // 4a) 初始化 AppState（工作区扫描 + 文件索引）
                // 策略：AppState 的业务字段都是 Arc<RwLock<_>>，因此可以用以下两步：
                //   a) 在独立的 tmp_state 上执行 init()（需要 &mut self）
                //   b) 逐字段通过 write().await 把值拷贝到共享的 app_state_to_init
                //   init 完成前 API handler 读到的是空值，对 splash 阶段无影响。
                log::info!("[boot] data_root = {}", data_root_inner.display());
                let _ = window_clone.eval(&update_progress(10, "正在启动服务…"));
                let mut tmp_state = app::AppState::new(data_root_inner.clone());

                let _ = window_clone.eval(&update_progress(20, "正在加载工作区…"));
                let init_result = {
                    // 模拟分阶段：init 期间每 ~1 秒 bump 一次进度（20% → 35%）
                    let wc = window_clone.clone();
                    let up = update_progress.clone();
                    let progress_task = tokio::spawn(async move {
                        let mut pct = 22;
                        loop {
                            tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                            let _ = wc.eval(&up(pct, "正在加载工作区…"));
                            pct = (pct + 2).min(38);
                            if pct >= 38 { break; }
                        }
                    });
                    let res = tmp_state.init().await;
                    progress_task.abort();
                    let _ = progress_task.await;
                    res
                };

                // 拷贝 init 后字段
                {
                    let src_ws = tmp_state.workspaces.read().await.clone();
                    let mut dst = app_state_to_init.workspaces.write().await;
                    *dst = src_ws;
                }
                {
                    let src_def = tmp_state.default_workspace_id.read().await.clone();
                    let mut dst = app_state_to_init.default_workspace_id.write().await;
                    *dst = src_def;
                }
                {
                    let src_files = tmp_state.files.read().await.clone();
                    let mut dst = app_state_to_init.files.write().await;
                    *dst = src_files;
                }
                {
                    let src_tree = tmp_state.tree.read().await.clone();
                    let mut dst = app_state_to_init.tree.write().await;
                    *dst = src_tree;
                }
                {
                    let src_idx = tmp_state.search_index.read().await.clone();
                    let mut dst = app_state_to_init.search_index.write().await;
                    *dst = src_idx;
                }
                // data_root 是普通字段（非 Arc<RwLock>），在 AppState::new 时已设置一致，不用拷贝

                if let Err(e) = init_result {
                    log::error!("[boot] AppState 初始化失败: {}", e);
                } else {
                    log::info!("[boot] AppState 初始化完成");
                }
                let _ = window_clone.eval(&update_progress(50, "正在加载知识库索引…"));

                // 4b) 加载 RAG 向量索引（50% → 75%）
                {
                    let wc = window_clone.clone();
                    let up = update_progress.clone();
                    let progress_task = tokio::spawn(async move {
                        let mut pct = 55;
                        loop {
                            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                            let _ = wc.eval(&up(pct, "正在加载知识库索引…"));
                            pct = (pct + 3).min(75);
                            if pct >= 75 { break; }
                        }
                    });
                    // rag.load() 把索引写入 RwLock，共享引用即可（RagService 是 interior mutable）
                    let res = rag_to_load.load();
                    progress_task.abort();
                    let _ = progress_task.await;
                    match res {
                        Ok(()) => log::info!("[boot] RAG 服务加载完成"),
                        Err(e) => log::warn!("[boot] RAG 服务加载失败 (将以无AI模式运行): {}", e),
                    }
                }
                let _ = window_clone.eval(&update_progress(80, "正在初始化界面…"));

                // 4c) 进度条到 100% 后立即 navigate（不再 sleep 等动画）
                let _ = window_clone.eval(&update_progress(95, "即将完成…"));
                let _ = window_clone.eval(&update_progress(100, "加载完成"));

                // 5) 全部就绪 → navigate 到 /
                //    注意：index.html 内也有自己的 appSplash（boot.webp + 进度条），它会自动继续
                //    显示直到前端自己的 bootstrap() 完成 → hideSplash()
                log::info!("[boot] 导航到首页 {}", home_url);
                match url::Url::parse(&home_url) {
                    Ok(parsed) => {
                        if let Err(e) = window_clone.navigate(parsed) {
                            log::warn!("[boot] home navigate 失败 {:?}，改用 eval 兜底", e);
                            let _ = window_clone.eval(&format!("document.location.href = {:?};", home_url));
                        }
                    }
                    Err(e) => log::error!("[boot] home URL 解析失败: {}", e),
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动 Tauri 应用失败")
        .run(|_app_handle, event| {
            // 主窗口关掉后，预创建的截图/录屏隐藏窗口迟早会被回收，
            // 那时 Tauri 会以「所有窗口已关闭」请求退出（code == None）→ 进程连同托盘一起消失。
            // 有托盘时把这次退出拦下来，让应用在托盘常驻（全局快捷键 Alt+A/Alt+M 继续可用）；
            // 真正退出只走托盘菜单「退出」与更新安装流程里的 app.exit(0)（code == Some(_)，不拦）。
            if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
                if code.is_none() && TRAY_READY.load(Ordering::SeqCst) {
                    log::info!("[exit] 所有窗口已关闭：托盘常驻模式保持运行（托盘菜单可退出）");
                    api.prevent_exit();
                }
            }
        });
}

// ── Tauri Commands ────────────────────────────────────────
// 这些函数在 Tauri 模式下通过 IPC 从前端调用。
// 非 Tauri 模式下可通过 HTTP API 调用。

/// 检查授权状态（HTTP API 内部复用；Tauri IPC 不暴露，避免 &Path + 非 Result 参数限制）
pub async fn cmd_license_status(data_root: &std::path::Path) -> license::LicenseStatus {
    license::get_license_status(data_root)
}

/// 验证授权码（同上，仅 HTTP 复用）
pub async fn cmd_verify_license(
    license_key: &str,
    data_root: &std::path::Path,
) -> license::LicenseResult {
    license::verify_license(license_key, data_root)
}

/// 获取机器码（同上）
pub async fn cmd_machine_code() -> String {
    license::get_machine_code()
}

/// 读取文件内容（HTTP 复用）
pub async fn cmd_read_file(file_path: &str) -> Result<String, String> {
    tokio::fs::read_to_string(file_path)
        .await
        .map_err(|e| format!("读取文件失败: {}", e))
}

/// 写入文件内容（原子写入）
pub async fn cmd_save_file(file_path: &str, content: &str) -> Result<String, String> {
    let path = std::path::Path::new(file_path);
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| format!("创建目录失败: {}", e))?;
    }
    // 原子写入：先写临时文件，再 rename
    let tmp = format!("{}.{}.tmp", file_path, std::process::id());
    tokio::fs::write(&tmp, content)
        .await
        .map_err(|e| format!("写入临时文件失败: {}", e))?;
    tokio::fs::rename(&tmp, file_path)
        .await
        .or_else(|_| {
            // Windows rename 失败回退
            std::fs::write(file_path, content).map_err(|e| format!("写入文件失败: {}", e))
        })?;
    // 计算 SHA256
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    Ok(hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>())
}

/// 创建文档（含 frontmatter 模板）
pub async fn cmd_create_document(
    workspace_root: &str,
    name: &str,
) -> Result<String, String> {
    let template = frontmatter::create_document_template(name, None);
    let file_name = format!(
        "{}.md",
        name.trim().replace([' ', '/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_")
    );
    let file_path = std::path::Path::new(workspace_root).join(&file_name);
    cmd_save_file(file_path.to_str().unwrap_or(""), &template).await?;
    Ok(file_path.to_string_lossy().to_string())
}

/// 删除文件
pub async fn cmd_delete_file(file_path: &str) -> Result<(), String> {
    tokio::fs::remove_file(file_path)
        .await
        .map_err(|e| format!("删除文件失败: {}", e))
}

/// 重命名/移动文件
pub async fn cmd_move_file(from: &str, to: &str) -> Result<(), String> {
    if let Some(dir) = std::path::Path::new(to).parent() {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| format!("创建目录失败: {}", e))?;
    }
    tokio::fs::rename(from, to)
        .await
        .map_err(|e| format!("移动文件失败: {}", e))
}

/// 构建目录树
pub async fn cmd_build_tree(root: &str) -> Result<Vec<TreeEntry>, String> {
    let root_path = std::path::Path::new(root);
    let mut entries = Vec::new();
    walk_dir(root_path, root_path, &mut entries, 0)?;
    entries.sort_by(|a, b| {
        // 目录优先，然后按名称
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

fn walk_dir(
    root: &std::path::Path,
    current: &std::path::Path,
    entries: &mut Vec<TreeEntry>,
    depth: u32,
) -> Result<(), String> {
    if depth > 10 {
        return Ok(()); // 防止过深递归
    }
    let dir = match std::fs::read_dir(current) {
        Ok(d) => d,
        Err(_) => return Ok(()),
    };
    for entry in dir.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        // 跳过隐藏文件和 node_modules
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let is_dir = path.is_dir();
        let relative = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .to_string();
        entries.push(TreeEntry {
            name,
            path: relative,
            is_dir,
            depth,
        });
        if is_dir {
            walk_dir(root, &path, entries, depth + 1)?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub depth: u32,
}

/// 全文搜索
pub async fn cmd_search(
    workspace_root: &str,
    query: &str,
) -> Result<Vec<SearchResult>, String> {
    let root = std::path::Path::new(workspace_root);
    let mut results = Vec::new();
    let query_lower = query.to_lowercase();
    let max_results = 100;

    for entry in walkdir::WalkDir::new(root)
        .max_depth(10)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if entry.file_type().is_dir() {
            continue;
        }
        let path = entry.path();
        let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase());
        if ext.as_deref() != Some("md") {
            continue;
        }
        let content = match std::fs::read_to_string(path) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let content_lower = content.to_lowercase();
        if !content_lower.contains(&query_lower) {
            continue;
        }
        let relative = path.strip_prefix(root).unwrap_or(path).to_string_lossy().to_string();
        let excerpt = utils::create_index_excerpt(&content, 320);
        let headings = utils::extract_index_headings(&content);
        let title = headings
            .first()
            .map(|h| h.title.clone())
            .unwrap_or_else(|| {
                path.file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default()
            });
        results.push(SearchResult {
            path: relative,
            title,
            excerpt,
            match_count: content_lower.matches(&query_lower).count() as u32,
        });
        if results.len() >= max_results {
            break;
        }
    }
    Ok(results)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub path: String,
    pub title: String,
    pub excerpt: String,
    pub match_count: u32,
}

/// 打开 URL（系统默认浏览器）
pub async fn cmd_open_url(url: &str) -> Result<(), String> {
    // 仅允许 http/https/mailto/tel 协议
    if !url.starts_with("http://")
        && !url.starts_with("https://")
        && !url.starts_with("mailto:")
        && !url.starts_with("tel:")
    {
        return Err("仅支持 http/https/mailto/tel 协议".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        // 用 rundll32 url.dll,FileProtocolHandler 打开 URL，
        // 避免 cmd /c start 把 URL 中的 & 当作命令分隔符导致参数丢失
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("打开 URL 失败: {}", e))?;
    }
    Ok(())
}

/// 浏览文件夹
pub async fn cmd_browse_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        // 使用 PowerShell FolderBrowserDialog
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = "选择工作区文件夹"
if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath }
"#;
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000)
            .output()
            .map_err(|e| format!("启动文件夹选择器失败: {}", e))?;
        if output.status.success() {
            let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !path.is_empty() {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

// ── Tauri IPC 子模块：导出 / 导入 6 条专用命令 ──────────────────
// 放到独立 mod 里是为了避免 crate 根宏名空间冲突：
//   `#[tauri::command]` 会生成 `macro_rules! __cmd__XXX` + `pub use {__cmd__XXX, ...};`。
//   若在 crate 根模块中同时出现，rustc 会因"同宏两次进入同一 macro namespace"报 E0255。
//   子模块的宏作用域与根级隔离，`use` 只把宏暴露给 mod 外部路径，不污染根 macro namespace。
//
// 旧 4 条 cmd_license_status / cmd_verify_license / cmd_machine_code / cmd_read_file
// 原本已被 HTTP handlers 直接调用，不通过 Tauri IPC 暴露，保留根级作为普通 async fn。
pub mod tauri_cmd {

// ── Legacy 导入/导出对话框 原生命令（5） ──
#[tauri::command]
pub async fn cmd_export_save_as(
    default_name: String, extensions: Vec<String>, data_base64: String,
    app_handle: tauri::AppHandle,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let extensions_list: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    app_handle.dialog().file()
        .add_filter("Documents", &extensions_list)
        .set_file_name(&default_name)
        .save_file(move |p| { let _ = tx.send(p.map(|x| x.to_string())); });
    let picked = rx.await.map_err(|_| "Dialog canceled (channel closed)".to_string())?;
    let Some(path) = picked else { return Ok(None); };
    let bytes = base64_decode(&data_base64).map_err(|e| format!("base64 decode failed: {}", e))?;
    // 原子写入：先写 .tmp 再 rename，避免写一半进程被杀留下坏文件
    let tmp_path = format!("{}.tmp", path);
    if let Some(parent) = std::path::Path::new(&path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&tmp_path, &bytes).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("write failed: {}", e)
    })?;
    std::fs::rename(&tmp_path, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("rename failed: {}", e)
    })?;
    Ok(Some(path))
}

#[tauri::command]
pub async fn cmd_open_exported_file(path: String) -> Result<(), String> {
    open_path_in_system(&path)
}

#[tauri::command]
pub async fn cmd_reveal_exported_file_in_folder(path: String) -> Result<(), String> {
    reveal_in_folder(&path)
}

#[tauri::command]
pub async fn cmd_import_pick_files(app_handle: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<String>>();
    app_handle.dialog().file()
        .add_filter("All supported", &["md","txt","docx","doc","rtf","odt","pdf","pptx","xlsx","epub","html","json","csv"])
        .pick_files(move |p| {
            let list = p.unwrap_or_default().into_iter().map(|pp| pp.to_string()).collect();
            let _ = tx.send(list);
        });
    rx.await.map_err(|_| "Dialog closed".to_string())
}

#[tauri::command]
pub async fn cmd_import_read_file(path: String) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let size = meta.len() as usize;
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(size);
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let b64 = base64_encode(&buf);
    let name = std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let ext = std::path::Path::new(&path).extension().map(|e| e.to_string_lossy().to_string()).unwrap_or_default();
    let ext_lower = ext.to_lowercase();

    // 根据扩展名决定返回 text 还是 converted_markdown，对齐前端 addImportFiles 的期望：
    //   - 文本类（md/txt/html/json/csv）→ text 字段
    //   - docx/doc/odt/rtf → converted_markdown 字段（提取正文文本）
    //   - 其他（pdf/pptx/xlsx/epub 等二进制）→ 仅 base64，前端走 /api/import
    let text_ext = ["md", "markdown", "txt", "html", "htm", "json", "csv"];
    let converted_ext = ["docx", "doc", "odt", "rtf"];

    let mut result = serde_json::json!({ "ok": true, "name": name, "ext": ext, "size": size, "base64": b64 });

    if text_ext.contains(&ext_lower.as_str()) {
        // 文本类：尝试 UTF-8 解码，失败则尝试 GBK 兜底（Windows 中文 txt 常见）
        let text = match String::from_utf8(buf.clone()) {
            Ok(s) => s,
            Err(_) => {
                // GBK 解码兜底（encoding_rs::decode 返回 (Cow<str>, &Encoding, bool)，不返回 Result）
                let (cow, _enc, _had_malformed) = encoding_rs::GBK.decode(&buf);
                cow.into_owned()
            }
        };
        result.as_object_mut().unwrap().insert("text".to_string(), serde_json::Value::String(text));
    } else if converted_ext.contains(&ext_lower.as_str()) {
        // docx/doc/odt/rtf：提取正文文本
        let extracted = if ext_lower == "rtf" {
            extract_text_from_rtf(&buf)
        } else {
            extract_text_from_office(&buf, &ext_lower)
        };
        if let Some(md) = extracted {
            result.as_object_mut().unwrap().insert("converted_markdown".to_string(), serde_json::Value::String(md));
        }
    }

    Ok(result)
}

/// 从 docx/doc/odt 的 zip 包中提取正文文本，转为简单的 Markdown 字符串。
pub fn extract_text_from_office(bytes: &[u8], ext: &str) -> Option<String> {
    use std::io::{Cursor, Read};
    log::info!("[extract_office] 开始提取，ext={}, bytes_len={}", ext, bytes.len());
    let cursor = Cursor::new(bytes);
    let mut zip = match zip::ZipArchive::new(cursor) {
        Ok(z) => z,
        Err(e) => {
            log::warn!("[extract_office] zip 打开失败: {}", e);
            return None;
        }
    };

    // 选择要读取的内部文件
    let inner_path = match ext {
        "docx" | "doc" => "word/document.xml",
        "odt" => "content.xml",
        _ => return None,
    };
    log::info!("[extract_office] 读取内部文件: {}", inner_path);

    let mut entry = match zip.by_name(inner_path) {
        Ok(e) => e,
        Err(e) => {
            log::warn!("[extract_office] 内部文件 {} 不存在: {}", inner_path, e);
            return None;
        }
    };

    let mut xml = String::new();
    if entry.read_to_string(&mut xml).is_err() {
        // 尝试 UTF-8 lossy
        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_err() { return None; }
        xml = String::from_utf8_lossy(&buf).into_owned();
    }

    // 提取正文：docx 用 <w:t>，odt 用 <text:p>
    // 段落分隔：docx </w:p> 或 odt </text:p> 后加换行
    let mut md = String::new();
    if ext == "docx" || ext == "doc" {
        // 先按段落分割
        let paragraphs: Vec<&str> = xml.split("</w:p>").collect();
        let mut in_table = false;
        let mut cell_count_in_row = 0;
        for para in paragraphs {
            // 检测表格上下文
            if para.contains("<w:tbl") || para.contains("<w:tblPr") {
                in_table = true;
            }

            // 提取所有 <w:t>...</w:t> 内容
            let mut para_text = String::new();
            let mut rest = para;
            while let Some(start) = rest.find("<w:t") {
                if let Some(gt) = rest[start..].find('>') {
                    let tag_end = start + gt + 1;
                    if let Some(end) = rest[tag_end..].find("</w:t>") {
                        let text = &rest[tag_end..tag_end + end];
                        if !text.contains('<') {
                            para_text.push_str(text);
                        }
                        rest = &rest[tag_end + end + 6..];
                    } else { break; }
                } else { break; }
            }

            // 检测标题样式：<w:pStyle w:val="Heading1"/> 等
            let heading_level = extract_heading_level(para);
            let is_table_cell = para.contains("</w:tc>");
            let is_table_row_end = para.contains("</w:tr>");

            if !para_text.trim().is_empty() {
                if let Some(level) = heading_level {
                    let prefix = "#".repeat(level);
                    md.push_str(&format!("{} {}\n", prefix, para_text.trim()));
                } else if in_table {
                    // 表格内：单元格内容用 | 分隔
                    md.push_str(para_text.trim());
                    if is_table_cell {
                        md.push_str(" | ");
                        cell_count_in_row += 1;
                    }
                    if is_table_row_end {
                        // 行结束：添加表头分隔行（第一行后）
                        md.push('\n');
                        if cell_count_in_row > 0 {
                            // 在第一行后插入 Markdown 表格分隔
                            let sep = " --- |".repeat(cell_count_in_row);
                            // 只在第一次行结束时添加分隔
                            if !md.contains("--- |") {
                                md.push_str(&sep);
                                md.push('\n');
                            }
                        }
                        cell_count_in_row = 0;
                    }
                } else {
                    md.push_str(&para_text);
                    md.push('\n');
                }
            } else if is_table_row_end && in_table {
                md.push('\n');
                cell_count_in_row = 0;
            }

            if para.contains("</w:tbl>") {
                in_table = false;
                if !md.ends_with('\n') {
                    md.push('\n');
                }
            }
        }
    } else if ext == "odt" {
        // ODT: 先提取 <text:p>...</text:p> 中的文本
        // 文本可能在 <text:span> 内也可能直接在 <text:p> 下
        let paragraphs: Vec<&str> = xml.split("</text:p>").collect();
        for para in paragraphs {
            let mut para_text = String::new();

            // 方法1：提取 <text:span>...</text:span> 内的文本
            let mut rest = para;
            while let Some(start) = rest.find("<text:span") {
                if let Some(gt) = rest[start..].find('>') {
                    let tag_end = start + gt + 1;
                    if let Some(end) = rest[tag_end..].find("</text:span>") {
                        let text = &rest[tag_end..tag_end + end];
                        // 提取纯文本（可能内嵌 <text:tab/> 等）
                        let clean = strip_xml_tags(text);
                        if !clean.is_empty() {
                            para_text.push_str(&clean);
                        }
                        rest = &rest[tag_end + end + 12..];
                    } else { break; }
                } else { break; }
            }

            // 方法2：如果 span 内没提取到，尝试直接提取 <text:p> 标签后的文本
            if para_text.trim().is_empty() {
                // 找到 <text:p ...> 标签结束后，提取所有非标签文本
                if let Some(p_start) = para.find("<text:p") {
                    if let Some(gt) = para[p_start..].find('>') {
                        let content_start = p_start + gt + 1;
                        let content = &para[content_start..];
                        let clean = strip_xml_tags(content);
                        if !clean.trim().is_empty() {
                            para_text = clean;
                        }
                    }
                }
            }

            // 检测标题样式：<text:h text:outline-level="1">
            let heading_level = if para.contains("<text:h") {
                extract_odt_heading_level(para)
            } else {
                None
            };

            if !para_text.trim().is_empty() {
                if let Some(level) = heading_level {
                    let prefix = "#".repeat(level);
                    md.push_str(&format!("{} {}\n", prefix, para_text.trim()));
                } else {
                    md.push_str(&para_text);
                    md.push('\n');
                }
            }
        }
    }

    if md.trim().is_empty() {
        log::warn!("[extract_office] 提取的文本为空，xml_len={}", xml.len());
        None
    } else {
        log::info!("[extract_office] 提取成功，md_len={}", md.len());
        Some(md.trim_end().to_string())
    }
}

/// 从 DOCX 段落 XML 中检测标题级别（1-6），返回 None 表示非标题
fn extract_heading_level(para_xml: &str) -> Option<usize> {
    // 查找 <w:pStyle w:val="Heading1"/> 或 w:val="Heading 1" 等模式
    if let Some(ps_start) = para_xml.find("<w:pStyle") {
        if let Some(val_start) = para_xml[ps_start..].find("w:val=\"") {
            let vstart = ps_start + val_start + 6;
            if let Some(end) = para_xml[vstart..].find('"') {
                let style = &para_xml[vstart..vstart + end];
                let lower = style.to_lowercase();
                // 匹配 "Heading1" / "Heading 1" / "heading1" 等
                if let Some(hpos) = lower.find("heading") {
                    let num_str = &style[hpos + 7..].trim_start_matches(' ');
                    if let Ok(level) = num_str.parse::<usize>() {
                        if level >= 1 && level <= 6 {
                            return Some(level);
                        }
                    }
                }
                // 也匹配 "Title" → 1 级标题
                if lower == "title" {
                    return Some(1);
                }
            }
        }
    }
    None
}

/// 从 ODT 段落 XML 中检测标题级别
fn extract_odt_heading_level(para_xml: &str) -> Option<usize> {
    // ODT 使用 <text:h text:outline-level="1">
    if para_xml.contains("<text:h") {
        if let Some(ol_start) = para_xml.find("text:outline-level=\"") {
            let vstart = ol_start + 20;
            if let Some(end) = para_xml[vstart..].find('"') {
                let num_str = &para_xml[vstart..vstart + end];
                if let Ok(level) = num_str.parse::<usize>() {
                    if level >= 1 && level <= 6 {
                        return Some(level);
                    }
                }
            }
        }
        // 默认 1 级标题
        return Some(1);
    }
    None
}

/// 去除 XML 标签，保留纯文本
fn strip_xml_tags(s: &str) -> String {
    let mut result = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        if c == '<' {
            in_tag = true;
        } else if c == '>' {
            in_tag = false;
        } else if !in_tag {
            result.push(c);
        }
    }
    result
}

/// 从 RTF（Rich Text Format）文件中提取纯文本，转为简单 Markdown。
/// RTF 不是 ZIP 包，而是带控制字的文本格式，需要逐字符解析。
pub fn extract_text_from_rtf(bytes: &[u8]) -> Option<String> {
    // RTF 是 ASCII 兼容的，但可能含高位字节（非 Unicode 直接编码）
    // 优先尝试 UTF-8，失败则用 Latin-1（RTF 的 \uNNNN 才是真正的 Unicode 字符）
    let rtf = match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => bytes.iter().map(|&b| b as char).collect(),
    };

    if !rtf.starts_with("{\\rtf") {
        log::warn!("[extract_rtf] 不是有效的 RTF 文件（缺少 {{\\rtf 头）");
        return None;
    }

    let chars: Vec<char> = rtf.chars().collect();
    let mut i = 0usize;
    let n = chars.len();
    let mut text = String::new();
    let mut skip_destination = 0i32; // >0 表示在跳过的 destination 组深度
    let mut group_depth = 0i32;

    while i < n {
        let c = chars[i];

        match c {
            '{' => {
                group_depth += 1;
                i += 1;
                // 检查紧跟的是否是 destination 控制字（如 \fonttbl, \stylesheet, \colortbl, \pict, \object 等）
                // 这些 destination 的内容应该跳过
                if i < n && chars[i] == '\\' {
                    // 处理 \*\xxx —— RTF 可选 destination（如 \*\shppict, \*\datastore）
                    // 不认识的 \* 目标一律跳过整个组
                    if i + 1 < n && chars[i + 1] == '*' {
                        skip_destination = group_depth;
                        i += 2; // 跳过 \*
                        // 消费可选的空格
                        if i < n && chars[i] == ' ' { i += 1; }
                        // 也消费控制字（如 shppict）
                        let (_, consumed) = read_rtf_control_word(&chars, i);
                        i += consumed;
                        continue;
                    }
                    let (control, consumed) = read_rtf_control_word(&chars, i + 1);
                    if is_skip_destination(&control) {
                        skip_destination = group_depth;
                    }
                    i += 1 + consumed; // 跳过 \ 和控制字
                    continue;
                }
            }
            '}' => {
                if skip_destination > 0 && group_depth <= skip_destination {
                    skip_destination = 0;
                }
                group_depth -= 1;
                if group_depth < 0 { group_depth = 0; }
                i += 1;
            }
            '\\' => {
                i += 1;
                if i >= n { break; }

                // 转义字符 \\ \{ \}
                let nc = chars[i];
                if nc == '\\' || nc == '{' || nc == '}' {
                    if skip_destination == 0 {
                        text.push(nc);
                    }
                    i += 1;
                    continue;
                }

                // 十六进制字节 \'XX
                if nc == '\'' {
                    if i + 2 < n {
                        let hex: String = chars[i + 1..i + 3].iter().collect();
                        if let Ok(byte_val) = u8::from_str_radix(&hex, 16) {
                            if skip_destination == 0 {
                                // 将单字节按 Windows-1252 解码
                                let ch = byte_val as char;
                                text.push(ch);
                            }
                        }
                        i += 3;
                        continue;
                    }
                    i += 1;
                    continue;
                }

                // 控制字：字母序列 + 可选数字参数
                let (control, param, consumed) = read_rtf_control_word_with_param(&chars, i);
                i += consumed;

                if skip_destination > 0 {
                    continue;
                }

                match control.as_str() {
                    "par" | "line" => {
                        text.push('\n');
                    }
                    "tab" => {
                        text.push('\t');
                    }
                    "page" | "pagebb" => {
                        text.push_str("\n\n---\n\n");
                    }
                    "u" => {
                        // \uNNNN? — Unicode 字符，NNNN 是有符号十进制
                        if let Some(code) = param {
                            let unichar = char::from_u32((code & 0xFFFF) as u32);
                            if let Some(ch) = unichar {
                                text.push(ch);
                            }
                            // 跳过紧跟的 1 个字符（RTF 规范中的 ANSI fallback 字符）
                            if i < n && chars[i] != '\\' && chars[i] != '{' && chars[i] != '}' {
                                i += 1;
                            }
                        }
                    }
                    "emdash" => text.push_str("—"),
                    "endash" => text.push_str("–"),
                    "lquote" | "ldblquote" => text.push('‘'),
                    "rquote" | "rdblquote" => text.push('’'),
                    "bullet" => text.push('•'),
                    "nbsp" => text.push('\u{00A0}'),
                    "plain" | "pard" | "intbl" | "ltrpar" | "rtlpar" => {
                        // 格式控制，不影响文本
                    }
                    "b" | "i" | "ul" | "strike" | "caps" | "scaps" | "sub" | "super" | "nosupersub" => {
                        // 字符格式控制，忽略（参数 0 表示关闭）
                    }
                    "fs" | "f" | "cf" | "cb" | "chcbpat" => {
                        // 字体大小/颜色，忽略
                    }
                    "ql" | "qc" | "qr" | "qj" | "li" | "ri" | "fi" | "sa" | "sb" | "sl" => {
                        // 段落格式，忽略
                    }
                    "cell" => {
                        // 表格单元格分隔
                        text.push('\t');
                    }
                    "row" => {
                        // 表格行结束
                        if !text.ends_with('\n') {
                            text.push('\n');
                        }
                    }
                    "trowd" | "rowt" | "nestcell" | "nestrow" => {
                        // 嵌套表格控制
                    }
                    "rtf" => {
                        // \rtf 主控制字，已识别开头
                    }
                    "ansi" | "mac" | "pc" | "pca" => {
                        // 字符集声明
                    }
                    "deff" | "stshfdbch" | "stshfloch" | "stshfhid" | "stshfltr" => {
                        // 默认字体
                    }
                    _ => {
                        // 其他未知控制字，忽略
                        // 如果控制字后面有参数但没被 consumed 处理，参数已被 read_rtf_control_word_with_param 提取
                    }
                }
            }
            _ => {
                // 普通字符
                if skip_destination == 0 {
                    // 控制字后的空格是分隔符，跳过
                    if c == ' ' && i > 0 && chars[i - 1] == '\\' {
                        // 这是控制字后的分隔空格，跳过
                        // 但前面已经通过 consumed 处理了，这里不该到达
                    }
                    text.push(c);
                }
                i += 1;
            }
        }
    }

    // 清理多余空行
    let mut result = String::new();
    let mut prev_blank = false;
    for line in text.lines() {
        let blank = line.trim().is_empty();
        if blank && prev_blank {
            continue;
        }
        prev_blank = blank;
        result.push_str(line);
        result.push('\n');
    }

    let trimmed = result.trim().to_string();
    if trimmed.is_empty() {
        log::warn!("[extract_rtf] 提取的文本为空");
        None
    } else {
        log::info!("[extract_rtf] 提取成功，text_len={}", trimmed.len());
        Some(trimmed)
    }
}

/// 读取 RTF 控制字（字母序列），返回 (控制字, consumed_chars)
/// 从 chars[start] 开始读取连续的字母 a-zA-Z
fn read_rtf_control_word(chars: &[char], start: usize) -> (String, usize) {
    let mut i = start;
    let mut word = String::new();
    while i < chars.len() && chars[i].is_ascii_alphabetic() {
        word.push(chars[i]);
        i += 1;
    }
    // 消费一个可选的空格分隔符
    if i < chars.len() && chars[i] == ' ' {
        i += 1;
    }
    (word, i - start)
}

/// 读取 RTF 控制字 + 可选数字参数，返回 (控制字, Option<参数>, consumed_chars)
fn read_rtf_control_word_with_param(chars: &[char], start: usize) -> (String, Option<i32>, usize) {
    let mut i = start;
    let mut word = String::new();
    while i < chars.len() && chars[i].is_ascii_alphabetic() {
        word.push(chars[i]);
        i += 1;
    }

    // 读取可选的数字参数（可带负号）
    let mut param = None;
    let param_start = i;
    if i < chars.len() && (chars[i] == '-' || chars[i].is_ascii_digit()) {
        if chars[i] == '-' {
            i += 1;
        }
        let num_start = i;
        while i < chars.len() && chars[i].is_ascii_digit() {
            i += 1;
        }
        if i > num_start || (param_start < chars.len() && chars[param_start] == '-' && i > param_start + 1) {
            let num_str: String = chars[param_start..i].iter().collect();
            param = num_str.parse::<i32>().ok();
        }
    }

    // 消费一个可选的空格分隔符
    if i < chars.len() && chars[i] == ' ' {
        i += 1;
    }

    (word, param, i - start)
}

/// 判断 RTF destination 是否需要跳过（不提取文本）
fn is_skip_destination(control: &str) -> bool {
    matches!(
        control,
        "fonttbl" | "stylesheet" | "colortbl" | "pict" | "object" | "header"
        | "footer" | "info" | "fldinst" | "rsidtbl" | "filetbl" | "listtable"
        | "listoverridetable" | "pgptbl" | "redist" | "themedata" | "datastore"
        | " latentstyles" | "lsdlockedexcepts"
    )
}

fn open_path_in_system(p: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")] {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer").arg(p).creation_flags(0x08000000).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")] {
        std::process::Command::new("open").arg(p).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn reveal_in_folder(p: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")] {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer").args(["/select,", p]).creation_flags(0x08000000).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")] {
        std::process::Command::new("open").args(["-R", p]).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}
fn base64_encode(bytes: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i+1] as u32) << 8) | (bytes[i+2] as u32);
        out.push(CHARS[((n >> 18) & 63) as usize] as char);
        out.push(CHARS[((n >> 12) & 63) as usize] as char);
        out.push(CHARS[((n >> 6) & 63) as usize] as char);
        out.push(CHARS[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(CHARS[((n >> 18) & 63) as usize] as char);
        out.push(CHARS[((n >> 12) & 63) as usize] as char);
        out.push('='); out.push('=');
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i+1] as u32) << 8);
        out.push(CHARS[((n >> 18) & 63) as usize] as char);
        out.push(CHARS[((n >> 12) & 63) as usize] as char);
        out.push(CHARS[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}
fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    let s = s.trim_end_matches('=');
    let mut buf: Vec<u8> = Vec::with_capacity(s.len() * 3 / 4);
    let mut n: u32 = 0;
    let mut bits: u8 = 0;
    for ch in s.bytes() {
        let v = match ch {
            b'A'..=b'Z' => (ch - b'A') as u32,
            b'a'..=b'z' => (ch - b'a' + 26) as u32,
            b'0'..=b'9' => (ch - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(format!("invalid base64 char: {}", ch as char)),
        };
        n = (n << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            buf.push(((n >> bits) & 0xff) as u8);
        }
    }
    Ok(buf)
}


// IPC Command wrappers — 薄包装：从 tauri::State 取出 Arc<ServerState>，
// 调用 crate::ipc::* 纯函数。所有带 Srv 参数的函数统一返回 Result 以满足
// Tauri 2 AsyncCommandMustReturnResult trait 约束。
type Srv<'r> = tauri::State<'r, std::sync::Arc<crate::server::ServerState>>;

// 版本 / 系统路径 / 健康检查
#[tauri::command]
pub async fn api_health() -> Result<serde_json::Value, String> {
    Ok(crate::ipc::health().await)
}
#[tauri::command]
pub async fn api_knowledge_health(s: Srv<'_>, days: Option<u32>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::knowledge_health(&s, days.unwrap_or(30)).await)
}
#[tauri::command]
pub async fn api_get_version(refresh: Option<String>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::get_version(refresh.as_deref().unwrap_or("")).await)
}
#[tauri::command]
pub async fn api_get_system_paths() -> Result<serde_json::Value, String> {
    Ok(crate::ipc::get_system_paths().await)
}

// 工作区（7）
#[tauri::command]
pub async fn api_get_workspaces(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::get_workspaces(&s).await)
}
#[tauri::command]
pub async fn api_add_workspace(s: Srv<'_>, path: String, name: Option<String>) -> Result<serde_json::Value, String> {
    crate::ipc::add_workspace(&s, path, name).await
}
#[tauri::command]
pub async fn api_remove_workspace(s: Srv<'_>, id: String) -> Result<serde_json::Value, String> {
    crate::ipc::remove_workspace(&s, id).await
}
#[tauri::command]
pub async fn api_rename_workspace(s: Srv<'_>, id: String, name: String) -> Result<serde_json::Value, String> {
    crate::ipc::rename_workspace(&s, id, name).await
}
#[tauri::command]
pub async fn api_set_default_workspace(s: Srv<'_>, id: String) -> Result<serde_json::Value, String> {
    crate::ipc::set_default_workspace(&s, id).await
}
#[tauri::command]
pub async fn api_show_workspace(s: Srv<'_>, id: String, visible: Option<bool>) -> Result<serde_json::Value, String> {
    crate::ipc::show_workspace(&s, id, visible).await
}
#[tauri::command]
pub async fn api_set_md_only(s: Srv<'_>, id: String, md_only: Option<bool>) -> Result<serde_json::Value, String> {
    crate::ipc::set_md_only(&s, id, md_only).await
}

// 树 / 缓存刷新
#[tauri::command]
pub async fn api_get_tree(s: Srv<'_>, refresh: Option<String>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::get_tree(&s, refresh.unwrap_or_default()).await)
}
#[tauri::command]
pub async fn api_refresh_cache(s: Srv<'_>) -> Result<serde_json::Value, String> {
    crate::ipc::refresh_cache(&s).await
}

// 文件 CRUD（3）
#[tauri::command]
pub async fn api_list_files(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::list_files(&s).await)
}
#[tauri::command]
pub async fn api_read_file(s: Srv<'_>, path: String) -> Result<serde_json::Value, String> {
    crate::ipc::read_file(&s, path).await
}
#[tauri::command]
pub async fn api_save_file(s: Srv<'_>, path: String, content: String, origin: Option<String>) -> Result<serde_json::Value, String> {
    crate::ipc::save_file_raw(&s, path, content, origin).await
}
#[tauri::command]
pub async fn api_delete_file(s: Srv<'_>, path: String) -> Result<serde_json::Value, String> {
    crate::ipc::delete_file(&s, path).await
}

// 文档 API（6）
#[tauri::command]
pub async fn api_get_doc(s: Srv<'_>, path: String, force: Option<String>) -> Result<serde_json::Value, String> {
    crate::ipc::get_doc(&s, path, force).await
}
#[tauri::command]
pub async fn api_check_doc(s: Srv<'_>, path: String) -> Result<serde_json::Value, String> {
    crate::ipc::check_doc(&s, path).await
}
#[tauri::command]
pub async fn api_save_doc(
    s: Srv<'_>, path: String, content: String, base_hash: Option<String>, origin: Option<String>, encoding: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::ipc::save_doc(&s, path, content, base_hash, origin, encoding).await
}
#[tauri::command]
pub async fn api_delete_docs(s: Srv<'_>, path: serde_json::Value) -> Result<serde_json::Value, String> {
    crate::ipc::delete_docs(&s, path).await
}
#[tauri::command]
pub async fn api_create_folder(s: Srv<'_>, parent: String, name: String) -> Result<serde_json::Value, String> {
    crate::ipc::create_folder(&s, parent, name).await
}
#[tauri::command]
pub async fn api_create_document(s: Srv<'_>, parent: String, name: String) -> Result<serde_json::Value, String> {
    crate::ipc::create_document(&s, parent, name).await
}

// 搜索 / 图谱
#[tauri::command]
pub async fn api_search(s: Srv<'_>, q: String, offset: Option<usize>, limit: Option<usize>) -> Result<serde_json::Value, String> {
    let o = offset.unwrap_or(0);
    let l = limit.unwrap_or(80).min(500);
    Ok(crate::ipc::search(&s, q, o, l).await)
}
#[tauri::command]
pub async fn api_get_graph(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::get_graph(&s).await)
}

// Move / Copy / Rename
#[tauri::command]
pub async fn api_move_entry(s: Srv<'_>, source: String, target_folder: String) -> Result<serde_json::Value, String> {
    crate::ipc::move_entry(&s, source, target_folder).await
}
#[tauri::command]
pub async fn api_copy_entry(s: Srv<'_>, source: String, target_folder: String) -> Result<serde_json::Value, String> {
    crate::ipc::copy_entry(&s, source, target_folder).await
}
#[tauri::command]
pub async fn api_rename_entry(s: Srv<'_>, path: String, new_name: String) -> Result<serde_json::Value, String> {
    crate::ipc::rename_entry(&s, path, new_name).await
}

// Frontmatter（3）
#[tauri::command]
pub async fn api_get_frontmatter(s: Srv<'_>, path: String) -> Result<serde_json::Value, String> {
    crate::ipc::get_frontmatter(&s, path).await
}
#[tauri::command]
pub async fn api_preview_frontmatter(
    s: Srv<'_>, path: String, metadata: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    crate::ipc::preview_frontmatter(&s, path, metadata).await
}
#[tauri::command]
pub async fn api_apply_frontmatter(
    s: Srv<'_>, path: String, metadata: Option<serde_json::Value>,
    base_hash: String, confirmed: Option<bool>,
) -> Result<serde_json::Value, String> {
    crate::ipc::apply_frontmatter(&s, path, metadata, base_hash, confirmed).await
}

// 系统操作（3）
#[tauri::command]
pub async fn api_open_folder(path: String) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::open_folder(path).await)
}
#[tauri::command]
pub async fn api_open_url(url: String) -> Result<serde_json::Value, String> {
    crate::ipc::open_url(url).await
}
#[tauri::command]
pub async fn api_browse_folder() -> Result<serde_json::Value, String> {
    Ok(crate::ipc::browse_folder().await)
}

// 渲染自愈（1）
/// 强制 WebView2 重新合成一帧（详见 crate::nudge_webview_composition）。
/// 前端「显示修复」按钮与启动护栏恢复流程都会触发；force=true 跳过去抖。
#[tauri::command]
pub async fn api_window_nudge(app_handle: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let ok = crate::nudge_webview_composition(&app_handle, true);
    Ok(serde_json::json!({ "ok": ok, "nudged": ok }))
}

// 低显存模式（1）
/// 设置 WebView2 内存使用目标（详见 crate::set_memory_usage_target）。
/// 前端「低显存模式」开关切换时调用；low=true 走 LOW，false 恢复 NORMAL。
#[tauri::command]
pub async fn api_memory_target(
    app_handle: tauri::AppHandle,
    low: bool,
) -> Result<serde_json::Value, String> {
    let applied = crate::set_memory_usage_target(&app_handle, low);
    Ok(serde_json::json!({ "ok": true, "low": low, "applied": applied }))
}

// 授权（4）
#[tauri::command]
pub async fn api_license_status(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::license_status(&s).await)
}
#[tauri::command]
pub async fn api_license_check(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::license_check(&s).await)
}
#[tauri::command]
pub async fn api_license_activate(s: Srv<'_>, license_key: String) -> Result<serde_json::Value, String> {
    crate::ipc::license_activate(&s, license_key).await
}
#[tauri::command]
pub async fn api_license_deactivate(s: Srv<'_>) -> Result<serde_json::Value, String> {
    Ok(crate::ipc::license_deactivate(&s).await)
}

// ── 原生录屏（xcap DXGI Desktop Duplication，零弹窗） ──
#[tauri::command]
pub async fn api_start_native_record(
    app_handle: tauri::AppHandle,
    region: Option<RecordRegionArg>,
) -> Result<(), String> {
    // 选区（CSS 像素 + dpr）→ 后端换算成物理像素，只编码这一块发给前端
    if let Some(r) = region {
        crate::global_capture::set_record_region(r.x, r.y, r.w, r.h, r.dpr);
    }
    let result = crate::global_capture::start_native_record(app_handle.clone());
    // 后端兜底：原生录制一旦启动成功，立即隐藏全屏置顶的 recorder 窗口并设鼠标穿透。
    // 与前端 recorder_enter_capture_mode 构成双保险——即使前端 IPC 失败被吞，
    // 窗口也不会拦截鼠标（点不动软件）或被 xcap 抓进画面（录出来是静态页面）。
    // 降级到 getDisplayMedia 时本函数返回 Err，不会走到这里（那条路径窗口保持可见）。
    if result.is_ok() {
        use tauri::Manager as _;
        if let Some(win) = app_handle.get_webview_window("recorder") {
            let _ = win.set_ignore_cursor_events(true);
            let _ = win.hide();
            log::info!("[recorder] 原生录制启动成功，后端兜底：隐藏窗口 + 鼠标穿透");
        }
    }
    result
}

/// 录屏选区参数（前端 recorder.html 在开始录制时下发）
#[derive(serde::Deserialize)]
pub struct RecordRegionArg {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default = "default_dpr")]
    pub dpr: f64,
}

fn default_dpr() -> f64 {
    1.0
}
#[tauri::command]
pub async fn api_stop_native_record() -> Result<(), String> {
    crate::global_capture::stop_native_record()
}
// ── 原生截图（xcap GDI，零弹窗）：前端 JS keydown 兜底触发 ──
// 当 global-shortcut 注册失败（Alt+A 被占用）时，前端在软件前台按 Alt+A 仍可调用此命令抓屏。
#[tauri::command]
pub async fn api_trigger_screenshot(app_handle: tauri::AppHandle) -> Result<(), String> {
    // trigger_screenshot 内含 xcap 同步抓屏，必须在 blocking 线程中运行
    tauri::async_runtime::spawn_blocking(move || {
        crate::global_capture::trigger_screenshot(app_handle);
    });
    Ok(())
}

/// JS keydown 兜底触发录屏（global-shortcut 注册失败时使用）
#[tauri::command]
pub async fn api_trigger_record(app_handle: tauri::AppHandle) -> Result<(), String> {
    crate::global_capture::trigger_record(app_handle);
    Ok(())
}

// ── 截图窗口 IPC 命令（独立无边框透明全屏窗口） ──

/// 截图窗口前端加载完成，通知 Rust 发送截图数据并显示窗口
#[tauri::command]
pub async fn screenshot_window_ready(app_handle: tauri::AppHandle) -> Result<(), String> {
    crate::global_capture::on_screenshot_window_ready(&app_handle);
    Ok(())
}

/// 前端主动拉取截图文件内容（避免通过 IPC 事件传递大 base64）
#[tauri::command]
pub async fn screenshot_get_file(file_path: String) -> Result<serde_json::Value, String> {
    use base64::Engine;
    let bytes = std::fs::read(&file_path)
        .map_err(|e| format!("读取文件失败: {}", e))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(serde_json::json!({
        "dataUrl": format!("data:image/png;base64,{}", b64),
        "size": bytes.len(),
    }))
}

/// 截图窗口返回结果（标注后的图片）
#[tauri::command]
pub async fn screenshot_result(
    app_handle: tauri::AppHandle,
    image_base64: String,
    action: String,
    save_dir: Option<String>,
) -> Result<(), String> {
    // 💾 保存：action=save 且没有预置目录时，以主窗口为 parent 弹原生「另存为」对话框。
    // ⚠️ 绝不能在弹框前 hide/close 截图窗口：
    //    - 画面消解由前端 confirmEdit 移除 #screenshotOverlay DOM 完成（用户已看到画面消失），
    //      后端再 hide 是多余的；
    //    - 更致命的是 hide() 会让 WebView2 挂起，而这个 IPC 命令正是由截图窗发起的——
    //      dialog 回调/oneshot 回复通道挂在它上面，hide 后 dialog 弹不出来（真机 v2.3.27
    //      「画面消失但没有保存界面」的根因）。
    //    - 这里只取消置顶，让另存为对话框能正常显示在最前；关窗统一放到对话框结束之后。
    if action == "save" && save_dir.as_deref().map_or(true, |s| s.trim().is_empty()) {
        // IPC 与 HTTP 两条路径都汇入 save_via_picker：弹框前窗口状态处理（取消置顶 +
        // 鼠标穿透，绝不 hide）、对话框结束后的收复位都在那里统一完成。
        log::info!("[screenshot] screenshot_result 走 save_via_picker (IPC)");
        return crate::global_capture::save_via_picker(&app_handle, &image_base64).await;
    }

    // ✓ 复制 / 预置目录的旧调用方：先关窗再后台处理（PowerShell 阻塞 1-3s，不卡 async runtime）。
    crate::global_capture::close_screenshot_window(&app_handle);

    tauri::async_runtime::spawn_blocking(move || {
        let _ = crate::global_capture::handle_screenshot_result(&app_handle, image_base64, action, save_dir);
    });
    Ok(())
}

/// 截图保存按钮：弹出原生「选择文件夹」对话框，返回用户指定目录（取消返回 None）。
/// ⚠️ 必须以主窗口为 parent：无 parent 的「无主」对话框会落在全屏置顶的截图窗后面，
/// 用户表现为"文件管理器弹不出来/选不中"。不再 minimize 截图窗（无边框透明窗 minimize 不可靠，
/// 且会制造"画面还在但对话框也在"的混乱态）——主流程已改为先关窗再弹对话框（见 screenshot_result）。
#[tauri::command]
pub async fn screenshot_browse_folder(app_handle: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    use tauri::Manager as _;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let mut builder = app_handle.dialog().file();
    if let Some(main) = app_handle.get_webview_window("main") {
        if !main.is_visible().unwrap_or(false) {
            let _ = main.show();
        }
        let _ = main.unminimize();
        builder = builder.set_parent(&main);
    }
    builder.pick_folder(move |p| {
        let _ = tx.send(p.map(|x| x.to_string()));
    });
    rx.await.map_err(|_| "Dialog canceled".to_string())
}

/// 截图窗口请求 OCR 识别
#[tauri::command]
pub async fn screenshot_ocr(image_base64: String) -> Result<serde_json::Value, String> {
    use base64::Engine;

    let bytes = base64::engine::general_purpose::STANDARD.decode(&image_base64)
        .map_err(|e| format!("base64 解码失败: {}", e))?;

    let temp_path = std::env::temp_dir().join(format!("mt_ocr_{}.png", std::process::id()));
    std::fs::write(&temp_path, &bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;

    let ps_script = format!(
        r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {{
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
}})[0]
function Await($Op, $ResultType) {{
    $method = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $method.Invoke($null, @($Op))
    $task.Wait(30000) | Out-Null
    $task.Result
}}
try {{
    $stream = [System.IO.File]::OpenRead('{}')
    $winStream = $stream.AsRandomAccessStream()
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]::CreateAsync($winStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
    if (-not $engine) {{ $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromLanguage('zh-Hans-CN') }}
    if (-not $engine) {{ $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromLanguage('en-US') }}
    if (-not $engine) {{ Write-Error 'OCR engine unavailable'; exit 1 }}
    $result = Await ($engine.RecognizeAsync($decoder)) ([Windows.Media.Ocr.OcrResult])
    $stream.Dispose()
    [Console]::Out.Write($result.Text)
}} catch {{
    Write-Error $_.Exception.Message
    exit 1
}}
"#,
        temp_path.display()
    );

    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps_script])
        .output()
        .map_err(|e| format!("启动 PowerShell 失败: {}", e))?;

    let _ = std::fs::remove_file(&temp_path);

    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout).to_string();
        Ok(serde_json::json!({ "text": text }))
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        log::warn!("[OCR] PowerShell 失败: {}", stderr);
        Err("OCR 识别失败，请确认已安装 OCR 语言包".to_string())
    }
}

/// 关闭截图窗口
#[tauri::command]
pub async fn screenshot_window_close(app_handle: tauri::AppHandle) -> Result<(), String> {
    crate::global_capture::close_screenshot_window(&app_handle);
    Ok(())
}

// ── 录屏窗口 IPC 命令 ──

/// 录屏窗口前端加载完成，通知 Rust 显示窗口
#[tauri::command]
pub async fn recorder_window_ready(app_handle: tauri::AppHandle) -> Result<(), String> {
    crate::global_capture::on_recorder_window_ready(&app_handle);
    Ok(())
}

/// 录屏窗口返回结果（WebM 视频）
#[tauri::command]
pub async fn recorder_result(
    app_handle: tauri::AppHandle,
    image_base64: String,
    action: String,
    filename: String,
    save_path: Option<String>,
) -> Result<(), String> {
    // 💾 保存：IPC 与 HTTP 两条路径都汇入同一个原生「另存为」入口。
    // ⚠️ 绝不在弹框前 close/hide recorder 窗 —— 该 WebView 正是 IPC 发起方，
    // hide 会挂起 WebView2（截图 v2.3.28 已踩过），弹框回调会丢。
    // 窗口的前端视觉消解由 showSaveDialog 完成，真正 hide 放到对话框结束后。
    if action == "save" && save_path.as_deref().map_or(true, |s| s.trim().is_empty()) {
        log::info!("[recorder] recorder_result 走 recorder_save_via_picker (IPC)");
        return crate::global_capture::recorder_save_via_picker(&app_handle, &image_base64, &filename).await;
    }
    let _ = crate::global_capture::handle_recorder_result(&app_handle, image_base64, action, filename, save_path);
    Ok(())
}

/// 关闭录屏窗口
#[tauri::command]
pub async fn recorder_window_close(app_handle: tauri::AppHandle) -> Result<(), String> {
    crate::global_capture::close_recorder_window(&app_handle);
    Ok(())
}

/// 设置录屏窗口是否忽略鼠标事件（点击穿透）
/// ignore=true 时录屏窗口不阻挡鼠标操作屏幕（录制中使用）
/// ignore=false 时恢复鼠标事件捕获（选区/保存对话框时使用）
#[tauri::command]
pub async fn recorder_set_ignore_cursor(app_handle: tauri::AppHandle, ignore: bool) -> Result<(), String> {
    use tauri::Manager as _;
    if let Some(win) = app_handle.get_webview_window("recorder") {
        let _ = win.set_ignore_cursor_events(ignore);
    }
    Ok(())
}

/// 录制开始：让全屏置顶的 recorder 窗口退出交互（隐藏 + 鼠标穿透）。
///
/// 背景（v2.3.24 修复）：recorder 是一个覆盖整屏的 always_on_top 透明窗口。
/// 仅靠 set_ignore_cursor_events(true) 不够——WebView2 的合成层仍可能被
/// xcap 的 DXGI Desktop Duplication 抓进帧里，表现为「录到一张静态图」；
/// 且前端 fire-and-forget 的 IPC 一旦失败，窗口会继续吃掉所有鼠标点击，
/// 导致录制期间无法操作被录软件（视频自然静止）。
/// 这里在原生录屏启动成功后由后端强制隐藏窗口：隐藏后 WebView 仍存活，
/// Tauri 事件照常送达、captureStream(0)+requestFrame 照常推帧，
/// 但窗口不再遮挡鼠标、也不会被抓进画面。
#[tauri::command]
pub async fn recorder_enter_capture_mode(app_handle: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager as _;
    if let Some(win) = app_handle.get_webview_window("recorder") {
        let _ = win.set_ignore_cursor_events(true);
        let _ = win.hide();
        log::info!("[recorder] 已进入捕获模式：窗口隐藏 + 鼠标穿透");
    }
    Ok(())
}

/// 录制停止/保存：把窗口恢复出来显示保存对话框（反向操作 enter_capture_mode）。
#[tauri::command]
pub async fn recorder_exit_capture_mode(app_handle: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager as _;
    if let Some(win) = app_handle.get_webview_window("recorder") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        // 保存对话框需要真实点击，恢复鼠标捕获
        let _ = win.set_ignore_cursor_events(false);
        log::info!("[recorder] 已退出捕获模式：窗口显示 + 鼠标恢复");
    }
    Ok(())
}

/// 录屏保存对话框的目录选择（使用 Tauri dialog 插件，比 PowerShell 更可靠）
#[tauri::command]
pub async fn recorder_browse_folder(app_handle: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    app_handle.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|x| x.to_string()));
    });
    let picked = rx.await.map_err(|_| "Dialog canceled".to_string())?;
    Ok(picked)
}

// ── 安全防护 IPC 命令 ──

/// 启动时安全初始化
#[tauri::command]
pub async fn api_security_init() -> Result<serde_json::Value, String> {
    let integrity = crate::security::verify_binary_integrity();
    let debugger = crate::security::check_debugger();
    Ok(serde_json::json!({
        "integrityOk": integrity,
        "debuggerDetected": debugger,
        "secure": integrity && !debugger,
    }))
}

/// 运行时安全检查（前端周期调用）
#[tauri::command]
pub async fn api_security_check(s: Srv<'_>) -> Result<serde_json::Value, String> {
    let data_root = s.app.data_root.clone();
    let status = crate::security::runtime_security_check(&data_root);
    Ok(serde_json::to_value(&status).map_err(|e| e.to_string())?)
}

/// 自动下载并静默安装更新包（替代跳转浏览器手动下载）
/// 流程：下载 exe 到临时目录 → 以 /S 静默参数启动安装器 → 退出当前应用
#[tauri::command]
pub async fn api_update_download_and_install(
    url: String,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    // 下载到系统临时目录
    let tmp_dir = std::env::temp_dir();
    let file_name = url
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("MyTempleKnowledge_Setup.exe");
    // 清理文件名中的查询参数
    let file_name = file_name.split('?').next().unwrap_or(file_name);
    let dest = tmp_dir.join(file_name);

    // 下载
    let resp = reqwest::get(&url)
        .await
        .map_err(|e| format!("下载失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败: HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取下载内容失败: {}", e))?;
    std::fs::write(&dest, &bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;

    let dest_str = dest.to_string_lossy().to_string();

    // 启动安装器（NSIS /S = 静默安装），然后退出当前应用
    // 用 cmd /c start 让安装器独立运行，不被子进程退出影响
    std::process::Command::new("cmd")
        .args(["/c", "start", "", &dest_str, "/S"])
        .spawn()
        .map_err(|e| format!("启动安装器失败: {}", e))?;

    // 延迟退出，给安装器启动留时间
    let ah = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        ah.exit(0);
    });

    Ok(())
}

} // pub mod tauri_cmd
