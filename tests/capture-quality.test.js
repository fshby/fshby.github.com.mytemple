// 截图/录屏质量回归锁
// 历史1（截图停滞）：trigger_screenshot 把整张全屏 PNG 做 base64 编码拼成 _data_url，
//   但该变量从未使用 —— 全屏 PNG 可达 10MB+，白编码几十 ms。
//   前端同一张 PNG 还解码三次（探测 Image + bgImg + 背景 <img>）。
// 历史2（录屏静帧）：帧回流单个 Image 对象反复覆写 src，新帧打断旧 onload → drawImage 不执行。
// 历史3（无鼠标）：xcap 未启用 wgc 后端，DXGI 后端不含光标数据。
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const shotSrc = fs.readFileSync(path.join(root, "public", "screenshot.html"), "utf8");
const recSrc = fs.readFileSync(path.join(root, "public", "recorder.html"), "utf8");
const captureSrc = fs.readFileSync(path.join(root, "src-tauri", "src", "global_capture.rs"), "utf8");
const cargoToml = fs.readFileSync(path.join(root, "src-tauri", "Cargo.toml"), "utf8");
const cursorSrc = fs.readFileSync(path.join(root, "src-tauri", "src", "cursor_overlay.rs"), "utf8");
const libSrc = fs.readFileSync(path.join(root, "src-tauri", "src", "lib.rs"), "utf8");

function between(src, startMark, endMark, label) {
  const s = src.indexOf(startMark);
  assert.ok(s >= 0, `未找到 ${label} 起点: ${startMark}`);
  const e = src.indexOf(endMark, s);
  assert.ok(e > s, `未找到 ${label} 终点: ${endMark}`);
  return src.slice(s, e);
}

// ── 截图提速 ──────────────────────────────────────────────
test("截图：Rust 侧不得再做无用的全屏 base64 编码", () => {
  const fn = between(captureSrc, "pub fn trigger_screenshot", "pub fn precreate_windows", "trigger_screenshot");
  assert.doesNotMatch(fn, /base64_encode\s*\(/, "trigger_screenshot 不应做 base64 编码（前端走文件通道）");
  assert.doesNotMatch(fn, /_data_url/, "不应再拼接从未使用的 data URL");
});

test("截图：全屏 PNG 只解码一次（复用已解码 Image，不再新建背景 img）", () => {
  const load = between(shotSrc, "async function loadAndShow()", "function signalReady()", "loadAndShow");
  assert.match(load, /startScreenshot\([^)]*,\s*img\)/, "loadAndShow 必须把已解码的 img 传给 startScreenshot 复用");
  assert.doesNotMatch(load, /new Image\(\)[\s\S]{0,400}startScreenshot\([^)]*,\s*new Image/, "不得重复解码");

  const start = between(shotSrc, "function startScreenshot(", "function createOverlay()", "startScreenshot");
  assert.match(start, /decodedImg/, "startScreenshot 必须接受已解码 Image 参数");
  assert.match(start, /bgImg\s*=\s*decodedImg/, "必须复用已解码 Image 作为 bgImg");
  assert.match(start, /decodedImg\.complete/, "复用前必须确认图片已解码完成");

  const overlay = between(shotSrc, "function createOverlay()", "function startRegionSelection()", "createOverlay");
  assert.doesNotMatch(overlay, /<img[^>]*class="capture-fullscreen-bg"[^>]*src=/,
    "overlay 不得再新建 <img src> 解码第二遍全屏 PNG");
  assert.match(overlay, /insertBefore\(bgImg/, "必须把已解码的 bgImg 节点插入 overlay 作为背景");
});

test("截图：缩放比用 naturalWidth/naturalHeight（物理像素，不随 CSS 拉伸变化）", () => {
  const start = between(shotSrc, "function startScreenshot(", "function createOverlay()", "startScreenshot");
  assert.match(start, /naturalWidth\s*\/\s*cssW/, "scaleX 必须基于 naturalWidth");
  assert.match(start, /naturalHeight\s*\/\s*cssH/, "scaleY 必须基于 naturalHeight");
});

test("截图：缓存戳已随内容变更递增（预创建窗口页面不刷新会吃旧版）", () => {
  const versions = captureSrc.match(/screenshot\.html\?v=(\d{8}-v\d+)/g) || [];
  assert.ok(versions.length >= 1, "预创建 URL 应带版本参数");
  const uniq = [...new Set(versions.map((v) => v.split("=")[1]))];
  assert.equal(uniq.length, 1, "所有截图页 URL 版本必须一致");
  assert.equal(uniq[0], "20261201-v6", "改了 screenshot.html 就必须递增缓存版本");
});

// ── 截图保存：一段式（前端生成图片 → 后端关窗+另存为）──────
test("截图：💾 一段式保存，✓ 复制保持原行为", () => {
  const click = between(shotSrc, "function onToolbarClick(e)", "function inRegion(", "onToolbarClick");
  assert.match(click, /\.anno-save'\)\)\s*\{\s*saveToFile\(\)/, "💾 必须走 saveToFile");
  assert.match(click, /\.anno-confirm'\)\)\s*\{\s*confirmEdit\('copy'\)/, "✓ 必须保持 confirmEdit('copy') 不变");

  const save = between(shotSrc, "async function saveToFile()", "async function confirmEdit(", "saveToFile");
  assert.match(save, /confirmEdit\('save'\)/, "💾 必须一段式提交 confirmEdit('save')，目录/对话框交给后端");
  assert.doesNotMatch(save, /screenshot_browse_folder/, "前端不得再自己弹目录对话框（会与截图窗抢层级）");
  assert.doesNotMatch(save, /Promise\.race|setTimeout/, "前端不得再用短超时竞速");
});

test("截图：IPC 与 HTTP 两条路径都汇入 save_via_picker（架构级收敛）", () => {
  const result = between(libSrc, "pub async fn screenshot_result(", "/// 截图保存按钮", "screenshot_result");
  assert.match(result, /action == "save"/, "仅 💾 保存走另存为；✓ 复制走原剪贴板链路");
  assert.match(result, /map_or\(true/, "save 且无预置目录时才弹另存为");
  assert.match(result, /save_via_picker/, "IPC 路径必须走 save_via_picker");
  // 弹框前不得 hide/close 截图窗（WebView2 挂起 → dialog 回调丢失）。
  const saveBranch = result.slice(result.indexOf('if action == "save"'), result.indexOf("save_via_picker"));
  assert.doesNotMatch(saveBranch, /close_screenshot_window|\.hide\(\)/, "弹另存为前不得关闭/hide 截图窗");

  // ⚠️ v2.3.29 根因：External HTTP 页面上 IPC 可能不可用，前端走 HTTP 兜底 handler。
  // 旧 handler 直接 close + 退回 Pictures，根本不弹对话框 →「画面消失但没有保存界面」。
  const handlers = fs.readFileSync(path.join(root, "src-tauri", "src", "handlers.rs"), "utf8");
  const httpSave = between(handlers, "async fn screenshot_result_http(", "/// GET /api/screenshot/bg", "screenshot_result_http");
  assert.match(httpSave, /action == "save"/, "HTTP handler 必须识别 action=save");
  assert.match(httpSave, /save_via_picker/, "HTTP 兜底路径也必须弹另存为对话框（与 IPC 行为一致）");
});

test("截图：save_via_picker 不设 parent、不 hide、失败保留窗口", () => {
  const picker = between(captureSrc, "pub async fn save_via_picker(", "fn copy_image_to_clipboard", "save_via_picker");
  assert.match(picker, /set_ignore_cursor_events\(true\)/, "弹框前必须让截图窗鼠标穿透，避免挡住对话框");
  assert.doesNotMatch(picker, /set_parent/, "不得设 dialog parent —— 项目其他可用对话框都不设，set_parent 是层级异常嫌疑源");
  assert.doesNotMatch(picker, /\.hide\(\)/, "弹框前绝不 hide 截图窗（WebView2 挂起）");
  assert.match(picker, /save_file\(/, "必须用另存为对话框（可直接改文件名/选目录）");
  assert.match(picker, /set_file_name/, "另存为必须给默认文件名");
  const iAwait = picker.indexOf("let picked");
  const iClose = picker.search(/\n\s*close_screenshot_window\(app\);/);
  assert.ok(iAwait >= 0 && iClose > iAwait, "关窗必须在对话框结束后");
  // 失败时保留窗口供前端恢复画面重试（否则「画面消失且没保存」死局）。
  assert.match(picker, /result\.is_ok\(\)/, "只有成功/取消才关窗，失败必须保留截图窗");
  assert.match(picker, /set_ignore_cursor_events\(false\)/, "对话框结束后恢复鼠标捕获");
  assert.match(picker, /copy_image_to_clipboard/, "保存仍保持复制到剪贴板的既有语义");
});

test("截图：前端保存失败保留画面可重试（架构级收敛）", () => {
  const ce = between(shotSrc, "async function confirmEdit(", "// 轻量提示条", "confirmEdit");
  // 画面销毁推迟：提交前只隐藏 overlay 视觉，不 resetScreenshotUI / 不 revoke blob。
  const iSubmit = ce.indexOf("window.__mtSubmitting = true;");
  const iHide = ce.indexOf("overlayEl.style.display = 'none'");
  assert.ok(iSubmit >= 0 && iHide > iSubmit, "提交前先标记 submitting 再隐藏画面");
  assert.doesNotMatch(ce.slice(0, iSubmit), /resetScreenshotUI\(\)|revokeObjectURL/,
    "提交前不得销毁画面状态（失败后无法重试）");
  // 失败恢复：两条路径都失败时恢复画面 + 提示。
  assert.match(ce, /restoreOnFailure/, "必须有失败恢复函数");
  assert.match(ce, /ov\.style\.display = ''/, "失败时重新显示 overlay 供重试");
  assert.match(ce, /isActive = true/, "失败时恢复激活状态");
  // IPC + HTTP 双路径。
  assert.match(ce, /invoke\('screenshot_result'/, "必须优先走 IPC");
  assert.match(ce, /doHttp\(\)/, "必须有 HTTP 兜底");
  assert.match(ce, /doHttp\(\)\.then\(finalizeOnSuccess\)/, "HTTP 兜底成功也要清理 UI");
});

// ── 录屏保存：原生另存为，IPC/HTTP 同构 ────────────────────
test("录屏：💾 用原生另存为，取消置顶 + 鼠标穿透，弹框前不 hide", () => {
  const show = between(recSrc, "async function showSaveDialog(base64)", "function cleanupAndClose()", "showSaveDialog");
  assert.doesNotMatch(show, /save-dialog|saveFilePath|browseBtn|recorder_browse_folder/,
    "不得再自建 HTML 两段式保存弹窗（无主原生对话框会落在置顶窗后面）");
  assert.match(show, /await invoke\('recorder_exit_capture_mode'\)/, "保存前必须显示 recorder 窗");
  assert.match(show, /if \(getInvoke\(\)\)/, "IPC 可用时只走 IPC，避免保存失败时重复弹第二个对话框");
  assert.match(show, /invoke\('recorder_result'/, "IPC 路径必须提交给 recorder_result");
  assert.match(show, /httpPost\('\/api\/recorder\/result'/, "IPC 不可用时必须能降级 HTTP");

  const result = between(libSrc, "pub async fn recorder_result(", "/// 关闭录屏窗口", "recorder_result");
  assert.match(result, /action == "save"/, "仅 save 走另存为");
  assert.match(result, /recorder_save_via_picker/, "IPC 路径必须汇入统一另存为入口");
  assert.doesNotMatch(result, /close_recorder_window/, "弹框前绝不 hide 发起 IPC 的 recorder WebView");

  const handlers = fs.readFileSync(path.join(root, "src-tauri", "src", "handlers.rs"), "utf8");
  const http = between(handlers, "async fn recorder_result_http(", "/// POST /api/screenshot/result", "recorder_result_http");
  assert.match(http, /recorder_save_via_picker/, "HTTP 兜底必须与 IPC 汇入同一另存为入口");
  assert.doesNotMatch(http, /close_recorder_window/, "HTTP 兜底弹框前也不得 hide recorder WebView");

  const picker = between(captureSrc, "pub async fn recorder_save_via_picker(", "// ── 录屏 IPC 命令", "recorder_save_via_picker");
  assert.match(picker, /set_always_on_top\(false\)/, "弹框前必须取消置顶，否则原生对话框落在后面");
  assert.match(picker, /set_ignore_cursor_events\(true\)/, "弹框前必须鼠标穿透，避免挡住对话框");
  assert.match(picker, /save_file\(/, "必须用原生另存为对话框（可改文件名/选任意目录）");
  assert.match(picker, /set_file_name/, "另存为必须给默认文件名");
  assert.doesNotMatch(picker, /set_parent/, "不设 parent（对齐截图 v2.3.29 收敛结论）");
  assert.doesNotMatch(picker, /\.hide\(\)/, "弹框前绝不 hide（WebView2 挂起丢回调）");
  const iAwait = picker.indexOf("let picked");
  const iRestore = picker.indexOf("set_always_on_top(true)");
  assert.ok(iAwait >= 0 && iRestore > iAwait, "恢复交互状态必须在对话框结束后");
});

// ── 录屏动态画面 ──────────────────────────────────────────
test("录屏：帧流用串行解码避免 Image 复用竞态", () => {
  const frameFlow = between(recSrc, "async function drainFrame()", "function getInvoke()", "drainFrame");
  assert.match(frameFlow, /createImageBitmap/, "帧解码必须用 createImageBitmap 保证逐帧完成（Image.src 覆写会打断 onload）");
  assert.match(frameFlow, /bitmap\.close\(\)/, "解码后的位图必须 close 释放内存");
  assert.match(frameFlow, /requestFrame\(\)/, "每帧绘制后必须手动推帧，不依赖 WebView2 合成可见性");
  const listener = between(recSrc, "window.__TAURI__.event.listen('native-record-frame'", "recorder-stop-request", "native-record-frame 监听");
  assert.doesNotMatch(listener, /frameImg\.src\s*=\s*dataUrl/, "不得再对单个 Image 对象反复覆写 src（新帧打断旧 onload → 停帧）");
  assert.match(listener, /pendingFrame\s*=\s*b64/, "新帧应存为 pending，由 drainFrame 串行处理");
  assert.match(listener, /if \(decodingFrame\) return/, "解码中到达的帧不得并行处理");
});

test("录屏：录制期间隐藏全屏置顶窗口，消除鼠标遮挡与静态画面", () => {
  // 后端：原生录制启动成功后兜底隐藏窗口 + 鼠标穿透（与前端构成双保险）
  const start = between(libSrc, "pub async fn api_start_native_record", "/// 录屏选区参数", "api_start_native_record");
  assert.match(start, /start_native_record\(app_handle\.clone\(\)\)/, "必须 clone 句柄，启动后还要操作窗口");
  assert.match(start, /result\.is_ok\(\)/, "仅在原生录制成功后才隐藏（降级路径窗口须保持可见）");
  assert.match(start, /get_webview_window\("recorder"\)/, "必须拿到 recorder 窗口才能隐藏");
  assert.match(start, /set_ignore_cursor_events\(true\)/, "后端兜底必须设鼠标穿透");
  assert.match(start, /\.hide\(\)/, "后端兜底必须隐藏全屏置顶窗口（否则挡鼠标 + 被 xcap 抓进画面）");

  // 进入/退出捕获模式两个 IPC 命令都存在且注册
  assert.match(libSrc, /pub async fn recorder_enter_capture_mode/, "必须有进入捕获模式命令");
  assert.match(libSrc, /pub async fn recorder_exit_capture_mode/, "必须有退出捕获模式命令");
  assert.match(libSrc, /tauri_cmd::recorder_enter_capture_mode/, "进入捕获模式命令必须注册");
  assert.match(libSrc, /tauri_cmd::recorder_exit_capture_mode/, "退出捕获模式命令必须注册");
  const enter = between(libSrc, "pub async fn recorder_enter_capture_mode", "/// 录制停止/保存", "enter_capture_mode");
  assert.match(enter, /\.hide\(\)/, "进入捕获模式必须隐藏窗口");
  const exit = between(libSrc, "pub async fn recorder_exit_capture_mode", "/// 录屏保存对话框的目录选择", "exit_capture_mode");
  assert.match(exit, /\.show\(\)/, "退出捕获模式必须显示窗口（保存对话框要用）");
  assert.match(exit, /set_ignore_cursor_events\(false\)/, "退出捕获模式必须恢复鼠标（保存对话框要点）");
});

test("录屏：原生 + 降级两条路径都确保点击穿透，保存前恢复窗口", () => {
  // 原生路径：await 进入捕获模式，失败退回仅穿透（不再 fire-and-forget 吞错误）
  const native = between(recSrc, "let captureModeOk = false;", "function showRecordingHint(", "原生录制启动");
  assert.match(native, /await invoke\('recorder_enter_capture_mode'\)/, "原生路径必须 await 进入捕获模式");
  assert.match(native, /captureModeOk\s*=\s*true/, "必须确认捕获模式成功");
  assert.match(native, /recorder_set_ignore_cursor', \{ ignore: true \}/, "IPC 失败必须退回仅穿透");

  // 降级路径：getDisplayMedia 分支也必须设点击穿透（历史遗漏）
  const fallback = between(recSrc, "if (!nativeStarted) {", "// 原生录屏模式", "降级录制");
  assert.match(fallback, /recorder_set_ignore_cursor', \{ ignore: true \}/, "降级路径必须设点击穿透，否则窗口挡鼠标");
  assert.doesNotMatch(fallback, /recorder_enter_capture_mode/, "降级路径靠 rAF 推帧，不能隐藏窗口（会被节流停帧）");

  // 保存对话框：先退出捕获模式显示窗口，再恢复鼠标
  const save = between(recSrc, "async function showSaveDialog(base64)", "function cleanupAndClose()", "showSaveDialog");
  assert.match(save, /await invoke\('recorder_exit_capture_mode'\)/, "保存前必须显示窗口，否则对话框无处可点");
  assert.match(save, /recorder_set_ignore_cursor', \{ ignore: false \}/, "退出捕获模式失败时退回恢复鼠标");
});

test("录屏：缓存戳随 recorder.html 变更递增", () => {
  const versions = captureSrc.match(/recorder\.html\?v=(\d{8}-v\d+)/g) || [];
  assert.ok(versions.length >= 1, "应存在带版本参数的 recorder.html URL");
  const uniq = [...new Set(versions.map((v) => v.split("=")[1]))];
  assert.equal(uniq.length, 1, "所有 recorder.html URL 版本必须一致");
  assert.equal(uniq[0], "20261201-v3", "改了 recorder.html 就必须递增缓存版本");
});

test("录屏：节流跳过帧时 sleep 避免忙等", () => {
  const fn = between(captureSrc, "fn stream_frames_to_frontend", "// ── 辅助函数", "stream_frames_to_frontend");
  const continueIdx = fn.indexOf("continue;");
  assert.ok(continueIdx > 0, "应存在节流 continue 分支");
  const around = fn.slice(Math.max(0, continueIdx - 200), continueIdx + 60);
  assert.match(around, /sleep\(/, "continue 前必须 sleep，避免 20fps 节流时忙等吃满 CPU");
});

// ── 录屏鼠标 ──────────────────────────────────────────────
test("录屏：用 Win32 自绘光标补偿 xcap 的 DXGI 后端（不含光标）", () => {
  // xcap 官方明确 Windows duplication 不含光标，WGC 后端又写死 SetIsCursorCaptureEnabled(false)，
  // 所以升级/启用 wgc 都拿不到鼠标；必须自绘叠加。
  assert.match(cursorSrc, /GetCursorInfo/, "必须用 Win32 GetCursorInfo 读取当前光标");
  assert.match(cursorSrc, /GetIconInfo/, "必须用 GetIconInfo 读取光标形状位图");
  assert.match(cursorSrc, /blend_in_place/, "必须有光标像素混合到帧的函数");
  assert.match(libSrc, /pub mod cursor_overlay/, "cursor_overlay 模块必须注册到 lib.rs");
  assert.match(captureSrc, /cursor_overlay::capture_cursor/, "帧编码前必须读取并叠加光标");
  assert.match(captureSrc, /cursor_overlay::blend_in_place/, "帧编码前必须执行光标合成");

  const fn = between(captureSrc, "fn encode_region_jpeg", "fn base64_encode", "encode_region_jpeg");
  const iBlend = fn.indexOf("blend_in_place");
  const iEncode = fn.indexOf("JpegEncoder");
  assert.ok(iBlend > 0 && iEncode > iBlend, "必须先叠加光标再编码 JPEG（顺序错误会导致光标不进画面）");

  assert.match(cargoToml, /Win32_UI_WindowsAndMessaging/, "windows crate 必须启用 UI feature（GetCursorInfo）");
  assert.match(cargoToml, /Win32_Graphics_Gdi/, "windows crate 必须启用 GDI feature（GetDIBits 读光标位图）");
});


test("录屏：无桌面更新时按固定间隔用最近帧 + 当前光标补帧", () => {
  const fn = between(captureSrc, "fn stream_frames_to_frontend", "fn show_focus_main", "stream_frames_to_frontend");
  assert.match(fn, /CURSOR_REFRESH_INTERVAL/, "必须存在独立的定时补帧间隔常量");
  assert.match(fn, /last_raw/, "必须缓存最近一帧用于无新帧时重采样光标");
  assert.match(fn, /last_raw\.is_some\(\)\s*&&\s*last_emit\.elapsed\(\)\s*>=\s*CURSOR_REFRESH_INTERVAL/,
    "无新桌面帧时必须定时补帧（鼠标移动不会触发 DXGI 送帧）");
  assert.match(fn, /emit_encoded_frame\(&app, raw, last_w, last_h\)/, "补帧必须与正常帧走同一编码/emit 入口");
  // 补帧也必须受 20fps 上限约束，不能把静态桌面变成忙等。
  assert.match(fn, /let min_interval = std::time::Duration::from_millis\(50\)/, "仍保持 20fps 上限");
});

test("录屏：单色光标按 AND/XOR 双位面合成，不再只读上半掩码", () => {
  assert.match(cursorSrc, /read_dib_rows\(info\.hbmMask, 1\)/, "必须按 1bpp 读取 AND+XOR 掩码");
  assert.match(cursorSrc, /and_bit/, "必须处理 AND 透明位");
  assert.match(cursorSrc, /xor_bit/, "必须处理 XOR 颜色位");
  assert.match(cursorSrc, /mask\[h as usize \* mask_stride as usize \+ mi\]/, "必须读取下半 XOR 位面，而非只读上半");
  assert.match(cursorSrc, /pixels\[di \+ 3\] = 255/, "不透明像素必须写 alpha=255，否则 blend 会跳过整枚光标");
  // 彩色光标也要用 AND 掩码修正 alpha，避免 GetDIBits 的 alpha=0 让光标整体消失。
  assert.match(cursorSrc, /if and_set \{[\s\S]{0,80}pixels\[di \+ 3\] = 0/, "彩色光标必须按 AND 掩码清 alpha");
});

// ── 💾 保存：前端立即完成、不阻塞在对话框（真机回归）──────────
// 历史 bug（v2.3.24/25）：前端自己弹目录对话框，截图窗还开着挡住对话框，
// 且 4s 竞速抢跑丢弃结果 —— 真机「画面不消解 + 文件管理器选不中」。
// 新流程：前端只负责生成图片并立即提交，对话框全在后端关窗后弹出。
test("截图：💾 saveToFile 立即提交，不在前端等待对话框", async () => {
  const s = shotSrc.indexOf("async function saveToFile()");
  const e = shotSrc.indexOf("async function confirmEdit(", s);
  assert.ok(s >= 0 && e > s, "必须能抽取 saveToFile 函数体");
  const fnSrc = shotSrc.slice(s, e);
  const calls = [];

  const factory = new Function("invoke", "log", "confirmEdit", fnSrc + "\nreturn saveToFile;");
  const mockInvoke = async (cmd, args) => { calls.push({ cmd, args: args || {} }); return null; };
  const saveToFile = factory(mockInvoke, () => {}, async (action, dir) => {
    calls.push({ cmd: "confirmEdit", action, dir });
  });

  await saveToFile();

  const confirm = calls.find((c) => c.cmd === "confirmEdit");
  assert.ok(confirm, "saveToFile 必须调用 confirmEdit");
  assert.equal(confirm.action, "save", "💾 保存必须以 action=save 提交");
  assert.ok(!calls.some((c) => c.cmd === "screenshot_browse_folder"), "前端不得弹目录对话框");
});

// HTTP 兜底字段名必须与 Rust 结构体对齐（serde 不会自动 camelCase→snake_case）。
test("截图：HTTP 兜底 saveDir 字段在 Rust 侧有 alias 兼容", () => {
  const handlers = fs.readFileSync(path.join(root, "src-tauri", "src", "handlers.rs"), "utf8");
  const req = between(handlers, "struct ScreenshotResultRequest", "async fn screenshot_result_http", "ScreenshotResultRequest");
  assert.match(req, /save_dir: Option<String>/, "结构体必须接收 save_dir");
  assert.match(req, /alias\s*=\s*\"saveDir\"/, "必须给 save_dir 加 saveDir 别名，否则 HTTP 路径目录丢失");
});
