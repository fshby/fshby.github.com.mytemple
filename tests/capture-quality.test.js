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
  assert.equal(uniq[0], "20261201-v1", "改了 screenshot.html 就必须递增缓存版本");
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
