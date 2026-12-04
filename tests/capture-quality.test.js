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
  assert.equal(uniq[0], "20261201-v4", "改了 screenshot.html 就必须递增缓存版本");
});

// ── 截图保存目录选择 ──────────────────────────────────────
test("截图：💾 保存必须先弹目录选择，✓ 复制保持原行为", () => {
  const click = between(shotSrc, "function onToolbarClick(e)", "function inRegion(", "onToolbarClick");
  assert.match(click, /\.anno-save'\)\)\s*\{\s*saveToFile\(\)/, "💾 必须走 saveToFile（弹目录）");
  assert.match(click, /\.anno-confirm'\)\)\s*\{\s*confirmEdit\('copy'\)/, "✓ 必须保持 confirmEdit('copy') 不变");
  assert.doesNotMatch(click, /\.anno-save'\)\)\s*\{\s*confirmEdit/, "💾 不得再直接 confirmEdit 写死 Pictures");

  const save = between(shotSrc, "async function saveToFile()", "async function confirmEdit(", "saveToFile");
  assert.match(save, /screenshot_browse_folder/, "IPC 路径必须调 screenshot_browse_folder 原生对话框");
  assert.match(save, /\/api\/browse-folder/, "HTTP 兜底必须复用 /api/browse-folder");
  assert.match(save, /if \(!dir\)[\s\S]{0,80}return/, "取消目录选择必须保持截图界面，不保存不关窗");
  assert.match(save, /confirmEdit\('both',\s*dir\)/, "选中目录后带 saveDir 走保存");
});

test("截图：saveDir 经由 IPC + HTTP 两路传给后端", () => {
  const confirm = between(shotSrc, "async function confirmEdit(action, saveDir)", "async function doOCR()", "confirmEdit");
  assert.match(confirm, /invoke\('screenshot_result'[\s\S]{0,200}saveDir:/, "IPC 必须带 saveDir");
  assert.match(confirm, /httpPost\('\/api\/screenshot\/result'[\s\S]{0,200}saveDir:/, "HTTP 兜底必须带 saveDir");

  assert.match(libSrc, /pub async fn screenshot_browse_folder/, "必须有目录选择 IPC 命令");
  assert.match(libSrc, /tauri_cmd::screenshot_browse_folder/, "目录选择命令必须注册到 generate_handler");
  assert.match(libSrc, /pub async fn screenshot_result\([\s\S]{0,200}save_dir: Option<String>/, "screenshot_result 命令必须接收 save_dir");

  const handler = captureSrc;
  assert.match(handler, /fn handle_screenshot_result\([\s\S]{0,220}save_dir: Option<String>/, "后端保存函数必须接收 save_dir");
  assert.match(handler, /save_dir[\s\S]{0,200}PathBuf::from/, "指定目录时必须用该目录");
  assert.match(handler, /unwrap_or_else\([\s\S]{0,200}Pictures/, "未指定目录时回退 Pictures");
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
  const save = between(recSrc, "async function showSaveDialog(blob, base64)", "document.body.innerHTML = '';", "showSaveDialog");
  assert.match(save, /await invoke\('recorder_exit_capture_mode'\)/, "保存前必须显示窗口，否则对话框无处可点");
  assert.match(save, /recorder_set_ignore_cursor', \{ ignore: false \}/, "退出捕获模式失败时退回恢复鼠标");
});

test("录屏：缓存戳随 recorder.html 变更递增", () => {
  const versions = captureSrc.match(/recorder\.html\?v=(\d{8}-v\d+)/g) || [];
  assert.ok(versions.length >= 1, "应存在带版本参数的 recorder.html URL");
  const uniq = [...new Set(versions.map((v) => v.split("=")[1]))];
  assert.equal(uniq.length, 1, "所有 recorder.html URL 版本必须一致");
  assert.equal(uniq[0], "20261201-v2", "改了 recorder.html 就必须递增缓存版本");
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


// ── 💾 保存目录：慢速选目录不得被短超时竞速丢弃（真机回归）──────────
// 历史 bug（v2.3.24/25）：saveToFile 用 4s Promise.race 抢跑，用户在原生对话框
// 里浏览超过 4 秒就把 IPC 结果判 null，还多弹一个 HTTP 对话框，最终什么都没存。
// 这里用“会手动 resolve 的受控 setTimeout + 延迟返回的 IPC”行为化复现：
// 只有不在 IPC 结果返回前用超时判负，慢速选目录才能落盘。
test("截图：💾 用户慢速选目录时 IPC 结果不被超时竞速丢弃", async () => {
  const s = shotSrc.indexOf("async function saveToFile()");
  const e = shotSrc.indexOf("async function confirmEdit(", s);
  assert.ok(s >= 0 && e > s, "必须能抽取 saveToFile 函数体");
  const fnSrc = shotSrc.slice(s, e);
  const calls = [];

  // 受控 setTimeout：把超时回调暂存，测试决定何时触发（模拟“竞速定时器先到”）。
  const pendingTimers = [];
  const fakeSetTimeout = (fn) => { pendingTimers.push(fn); return pendingTimers.length; };
  const factory = new Function("getInvoke", "invoke", "fetch", "log", "confirmEdit", "setTimeout",
    fnSrc + "\nreturn saveToFile;");

  // IPC 对话框：延迟到测试显式放行才返回目录（模拟用户花数秒浏览选择）。
  let resolveBrowse;
  const browsePromise = new Promise((r) => { resolveBrowse = r; });
  const mockInvoke = async (cmd, args) => {
    calls.push({ cmd, args: args || {} });
    if (cmd === "screenshot_browse_folder") return browsePromise;
    return null;
  };
  const saveToFile = factory(
    () => mockInvoke,
    mockInvoke,
    async () => ({ ok: false }),
    () => {},
    async (action, dir) => { calls.push({ cmd: "confirmEdit", action, dir }); },
    fakeSetTimeout
  );

  let done = false;
  const p = saveToFile().then(() => { done = true; });

  // 竞速定时器若在 IPC 返回前先触发，旧版会判 null 并走 HTTP / 直接 return。
  // 先把所有暂存的超时回调全部触发，模拟 4 秒竞速已到。
  while (pendingTimers.length) pendingTimers.shift()();
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, "超时回调触发时 saveToFile 不得提前结束（否则会丢弃用户选择）");

  // 用户终于选完目录：IPC resolve。
  resolveBrowse("D:/slow-picked");
  await p;

  const confirm = calls.find((c) => c.cmd === "confirmEdit");
  assert.ok(confirm, "慢速选目录后必须继续保存");
  assert.equal(confirm.dir, "D:/slow-picked", "必须把用户选中的目录带到保存步骤");
  assert.equal(confirm.action, "both", "💾 保存必须带 both（既落盘又复制）");
  assert.ok(!calls.some((c) => c.cmd === "fetch" || (c.cmd && c.cmd.url)),
    "IPC 正常返回目录后不得再弹 HTTP 兜底对话框");
});

// HTTP 兜底字段名必须与 Rust 结构体对齐（serde 不会自动 camelCase→snake_case）。
test("截图：HTTP 兜底 saveDir 字段在 Rust 侧有 alias 兼容", () => {
  const handlers = fs.readFileSync(path.join(root, "src-tauri", "src", "handlers.rs"), "utf8");
  const req = between(handlers, "struct ScreenshotResultRequest", "async fn screenshot_result_http", "ScreenshotResultRequest");
  assert.match(req, /save_dir: Option<String>/, "结构体必须接收 save_dir");
  assert.match(req, /alias\s*=\s*\"saveDir\"/, "必须给 save_dir 加 saveDir 别名，否则 HTTP 路径目录丢失");
});
