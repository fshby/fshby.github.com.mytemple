// lan-share.test.js — 局域网共享静态结构回归
//
// 行为级验证（PIN 限速 / token / 白名单外 404）需要真桌面应用在跑，
// 用 .verify/lan-share-check.cjs 对本机 127.0.0.1:7321 实测；
// 这里锁住「结构层」的三道安全边界，防止回归：
//   ① 访客通道路由白名单：不出现删除/移动/重命名/浏览/Agent 等敏感端点
//   ② 访客静态资源白名单：不暴露主应用入口 / 云端模块
//   ③ 访客前端（guest.js）不调用任何白名单外的 API
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const readFile = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

// CI（linux）下 public/ 与 src-tauri/ 都在仓库里，直接读
function repoFile(...p) {
  const f = path.join(ROOT, ...p);
  assert.ok(fs.existsSync(f), `缺少文件 ${path.join(...p)}`);
  return readFile(...p);
}

test("LAN: 访客通道路由白名单不含敏感端点", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const start = src.indexOf("pub fn build_lan_router");
  assert.ok(start > 0, "handlers.rs 缺少 build_lan_router");
  const end = src.indexOf("}", src.indexOf(".with_state(state)", start));
  const body = src.slice(start, end);

  // 必须存在的白名单端点
  for (const route of ["/api/lan/verify", "/api/lan/state", "/api/workspaces", "/api/tree", "/api/doc", "/api/doc-check", "/api/search", "/api/save", "/api/create-doc", "/api/create-folder"]) {
    assert.ok(body.includes(`"${route}"`), `访客路由缺少白名单端点 ${route}`);
  }
  // 绝不允许出现的敏感端点（删除/移动/重命名/浏览/Agent/授权/截图/上传/云端资产）
  // 注意 /source 走的是访客专用包装版（lan_serve_source：白名单闸门 + 无模糊扫描），
  // 桌面版 serve_source（跨工作区模糊扫描 + cloud_read_cors）绝不允许挂进访客路由。
  const forbidden = ["/api/delete", "/api/move", "/api/rename", "/api/copy", "/api/browse", "/api/agent", "/api/license", "/api/screenshot", "/api/upload", "/api/asset", "/api/import", "/api/export", "/api/ai", "/api/files", "/api/frontmatter", "/ws-asset"];
  for (const f of forbidden) {
    assert.ok(!body.includes(`"${f}`), `访客路由出现了禁止端点 ${f}`);
  }
  assert.ok(!body.includes("get(serve_source)"), "桌面版 serve_source 不允许挂访客路由（模糊扫描会跨工作区泄漏）");
  // 图片/媒体资产端点（访客版）：必须存在且用 lan 包装 handler
  assert.ok(body.includes('"/source/*path", get(lan_serve_source)'), "访客路由必须有 /source 资产端点且挂 lan_serve_source 包装版");
});

test("LAN: lan_guard 无 token 必须 401 且 verify 免 token", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const guardStart = src.indexOf("pub async fn lan_guard");
  assert.ok(guardStart > 0, "缺少 lan_guard 中间件");
  const guardBody = src.slice(guardStart, src.indexOf("async fn lan_fallback", guardStart));
  assert.ok(guardBody.includes("/api/lan/verify"), "lan_guard 必须放行 /api/lan/verify（否则访客永远配不上对）");
  assert.ok(guardBody.includes("check_token"), "lan_guard 必须校验 token");
  assert.ok(guardBody.includes("UNAUTHORIZED"), "无 token 必须返回 401");
  assert.ok(guardBody.includes("FORBIDDEN"), "只读模式写入必须 403");
  // 只读写入端点集合
  const writeStart = src.indexOf("const LAN_WRITE_ROUTES");
  const writeBody = src.slice(writeStart, src.indexOf("];", writeStart));
  assert.ok(writeBody.includes('"/api/save"'), "只读集合必须包含 /api/save");
  assert.ok(writeBody.includes('"/api/create-doc"') && writeBody.includes('"/api/create-folder"'), "只读集合必须包含新建端点");
  // 回归锁（2026-11-12 真机端到端实测）：① 共享关闭后守卫必须 503 拒绝一切
  //（disable abort 只关监听，残留 keep-alive 连接仍在服务，不能放行）；
  // ② 访客静态白名单（含根路径）必须免 token，否则访客浏览器拿不到 PIN 门页面。
  assert.ok(guardBody.includes("is_enabled"), "lan_guard 必须先检查共享开关（关闭后 503 拒绝残留连接）");
  assert.ok(guardBody.includes("SERVICE_UNAVAILABLE"), "关闭态必须 503");
  assert.ok(guardBody.includes("LAN_STATIC_ALLOW"), "lan_guard 必须豁免访客静态白名单（否则 PIN 页拿不到）");
  // 豁免必须精确匹配白名单文件名（format! 逐字比对），不得用前缀放行
  assert.ok(guardBody.includes('path == format!("/{f}")'), "静态豁免必须按精确文件名匹配");
});

test("LAN: 访客协议端点（verify/state）必须平铺返回，不得包 ApiResponse", () => {
  // 回归锁（2026-11-11 真机实测发现的 bug）：lan_verify / lan_guest_state 此前用
  // json_ok 包了一层 {ok, data:{...}}，而 guest.js 按平铺协议读 data.token /
  // s.readOnly —— 真机上输对口令也进不去访客页、只读判断恒失效。
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const verifyStart = src.indexOf("async fn lan_verify");
  const verifyBody = src.slice(verifyStart, src.indexOf("async fn lan_guest_state", verifyStart));
  assert.ok(verifyBody.includes("raw_json"), "lan_verify 成功响应必须 raw_json 平铺");
  assert.ok(!verifyBody.includes("json_ok"), "lan_verify 不得用 json_ok 包装");
  const stateStart = src.indexOf("async fn lan_guest_state");
  const stateBody = src.slice(stateStart, src.indexOf("// ── 访客工作区白名单", stateStart));
  assert.ok(stateBody.includes("raw_json"), "lan_guest_state 成功响应必须 raw_json 平铺");
  assert.ok(!stateBody.includes("json_ok"), "lan_guest_state 不得用 json_ok 包装");
  // guest.js 按平铺协议读（护栏：改协议必须两端同步）
  const guest = repoFile("public", "guest.js");
  assert.ok(guest.includes("data.ok && data.token"), "guest.js 配对读取 data.token（平铺协议）");
  assert.ok(guest.includes("s && s.readOnly"), "guest.js 会话态读取 s.readOnly（平铺协议）");
});

test("LAN: 访客静态白名单不暴露主应用与云端模块", () => {
  const src = repoFile("src-tauri", "src", "lan.rs");
  const start = src.indexOf("pub const LAN_STATIC_ALLOW");
  const body = src.slice(start, src.indexOf("];", start));
  for (const banned of ["app.js", "index.html", "cloud-", "share", "privacy", "splash", "recorder", "screenshot", "graph-worker", "markdown-worker", "cloud-config"]) {
    assert.ok(!body.includes(banned), `访客静态白名单不允许出现 ${banned}`);
  }
  for (const needed of ["guest.html", "guest.js", "guest.css", "editor-core.js", "styles.css"]) {
    assert.ok(body.includes(`"${needed}"`), `访客静态白名单缺少 ${needed}`);
  }
});

test("LAN: guest.js 的每个静态 import 都在访客白名单或豁免清单内", () => {
  // 回归锁：v2.3.17 给 guest.js 加了 /modules/math-entities.js 的 import 却漏加
  // 白名单，ES module 一处 401 → 整个 guest.js 不执行 → PIN 门表单无监听器，
  // 用户输完口令点「进入」毫无反应。这里从「消费方」（guest.js）反推「供给方」
  // （白名单），以后再加 import 忘记同步白名单会被这条测试直接拦下。
  const guest = repoFile("public", "guest.js");
  const lanRs = repoFile("src-tauri", "src", "lan.rs");
  const handlers = repoFile("src-tauri", "src", "handlers.rs");

  // 提取白名单条目
  const listStart = lanRs.indexOf("pub const LAN_STATIC_ALLOW");
  const listBody = lanRs.slice(listStart, lanRs.indexOf("];", listStart));
  const allow = [...listBody.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  // 提取 guest.js 的全部静态 import 路径（含斜杠的绝对路径）
  const imports = [...guest.matchAll(/^\s*import\s+.*?\s+from\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 2, "guest.js 至少有两条静态 import（editor-core + math-entities）");

  // 每条 import 去掉 ?v= 查询串后，必须命中白名单，或是明确豁免的公共资产
  for (const spec of imports) {
    assert.ok(spec.startsWith("/"), `guest.js 的 import 应为绝对路径：${spec}`);
    const p = spec.split("?")[0].replace(/^\//, ""); // "modules/math-entities.js"
    const exempt = p === "markdown-worker.js" || p.startsWith("vendor/");
    assert.ok(
      allow.includes(p) || exempt,
      `guest.js import 的 ${p} 未在 LAN_STATIC_ALLOW 也未豁免 —— 会导致整个 guest.js 不执行、PIN 门失效`,
    );
  }

  // 具体锁住这次修复的目标文件，避免有人把白名单条目删掉后这条测试仍因豁免分支放过
  assert.ok(allow.includes("modules/math-entities.js"), "白名单必须含 modules/math-entities.js");

  // 供给方：lan_guard 必须按 format!("/{f}") 精确匹配白名单（子目录路径才能命中），
  // lan_fallback 必须按 contains(&name) 放行并 join 读取子目录文件。
  const guardStart = handlers.indexOf("pub async fn lan_guard");
  const guard = handlers.slice(guardStart, handlers.indexOf("\n}", guardStart));
  assert.match(guard, /format!\("\/{f}"\)/, "lan_guard 必须用 format!(\"/{f}\") 匹配白名单（否则子目录路径命不中）");
  const fallbackStart = handlers.indexOf("async fn lan_fallback");
  const fallback = handlers.slice(fallbackStart, handlers.indexOf("\n}", fallbackStart));
  assert.match(fallback, /LAN_STATIC_ALLOW\.contains\(&name\)/, "lan_fallback 必须按 contains 放行白名单文件");
  assert.match(fallback, /name\.contains\("\.\."\)/, "lan_fallback 必须保留路径穿越校验（放行子目录后仍要拦 ..）");
});

test("LAN: guest.js 不调用白名单外 API 且带 token 头", () => {
  const src = repoFile("public", "guest.js");
  assert.ok(src.includes("X-Lan-Token"), "guest.js 请求必须带 X-Lan-Token");
  const forbidden = ["/api/delete", "/api/move", "/api/rename", "/api/copy", "/api/browse", "/api/agent", "/api/license", "/api/screenshot", "/api/upload", "/api/asset", "/api/ai", "/api/files"];
  for (const f of forbidden) {
    assert.ok(!src.includes(f), `guest.js 调用了禁止端点 ${f}`);
  }
  // 保存冲突处理必须存在（乐观锁语义）
  assert.ok(src.includes("conflict"), "guest.js 必须处理保存冲突");
  assert.ok(src.includes("baseHash"), "guest.js 保存必须带 baseHash");
});

test("LAN: guest.html 有 CSP 且无外链资源", () => {
  const src = repoFile("public", "guest.html");
  assert.ok(src.includes("Content-Security-Policy"), "guest.html 必须有 CSP");
  assert.ok(src.includes("default-src 'self'"), "CSP 必须 default-src 'self'");
  assert.ok(!src.includes("https://"), "guest.html 不允许任何外链（CSP self 也拦，但结构上就杜绝）");
  assert.ok(src.includes('id="gate"') && src.includes('id="pinInput"'), "必须保留 PIN 配对门");
  assert.ok(!src.includes("allow-same-origin"), "不得出现 allow-same-origin");
});

test("LAN: 管理端点只挂回环主通道", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const start = src.indexOf("pub fn build_native_router");
  const body = src.slice(start, src.indexOf("pub fn build_lan_router", start));
  for (const route of ["/api/lan/status", "/api/lan/enable", "/api/lan/disable", "/api/lan/mode", "/api/lan/regenerate-pin"]) {
    assert.ok(body.includes(`"${route}"`), `回环通道缺少管理端点 ${route}`);
  }
});

test("LAN: 桌面设置面板与持久化配置存在", () => {
  const indexHtml = repoFile("public", "index.html");
  assert.ok(indexHtml.includes('data-settings-tab="lan"') && indexHtml.includes('data-settings-panel="lan"'), "设置面板缺少局域网共享页签");
  assert.ok(indexHtml.includes('id="lanShareToggle"'), "缺少共享开关");
  const appJs = repoFile("public", "app.js");
  for (const route of ["/api/lan/status", "/api/lan/enable", "/api/lan/disable", "/api/lan/mode", "/api/lan/regenerate-pin"]) {
    assert.ok(appJs.includes(`"${route}"`) || appJs.includes(`'${route}'`), `app.js 缺少 ${route} 调用`);
  }
  const libRs = repoFile("src-tauri", "src", "lib.rs");
  assert.ok(libRs.includes("pub mod lan;"), "lib.rs 未注册 lan 模块");
  assert.ok(libRs.includes("autostart"), "lib.rs 缺少开机自启动调用");
  const appRs = repoFile("src-tauri", "src", "app.rs");
  assert.ok(appRs.includes("lan: Arc<crate::lan::LanShareState>"), "AppState 缺少 lan 字段");
});

test("LAN: 共享工作区白名单（后端执行点 + 桌面 UI）", () => {
  const lanRs = repoFile("src-tauri", "src", "lan.rs");
  assert.ok(lanRs.includes("shared_ws"), "lan.rs 缺少 shared_ws 白名单存储");
  assert.ok(lanRs.includes("pub async fn is_ws_allowed"), "缺少 is_ws_allowed");
  assert.ok(lanRs.includes("pub async fn set_workspaces"), "缺少 set_workspaces");
  assert.ok(lanRs.includes('"workspaces"'), "lan-share.json 持久化必须包含 workspaces 字段");
  const handlers = repoFile("src-tauri", "src", "handlers.rs");
  for (const fn of ["lan_get_workspaces", "lan_get_tree", "lan_get_doc", "lan_check_doc", "lan_search", "lan_save", "lan_create_doc", "lan_create_folder", "lan_ws_gate", "lan_set_workspaces"]) {
    assert.ok(handlers.includes(`async fn ${fn}`), `handlers.rs 缺少访客包装 handler ${fn}`);
  }
  // 白名单外一律 404（不泄露存在性）
  const gateStart = handlers.indexOf("async fn lan_ws_gate");
  const gateBody = handlers.slice(gateStart, handlers.indexOf("async fn lan_filter_ws_array", gateStart));
  assert.ok(gateBody.includes("NOT_FOUND"), "白名单外工作区必须 404（不泄露存在性）");
  // 访客路由必须挂包装版（不能回落主通道 handler）
  const routerStart = handlers.indexOf("pub fn build_lan_router");
  const routerBody = handlers.slice(routerStart, handlers.indexOf("pub fn build_native_router", routerStart));
  for (const route of ['"/api/workspaces", get(lan_get_workspaces)', '"/api/tree", get(lan_get_tree)', '"/api/doc", get(lan_get_doc)', '"/api/save", post(lan_save)']) {
    assert.ok(routerBody.includes(route), `访客路由必须挂 lan 包装版：${route}`);
  }
  // 桌面 UI
  const indexHtml = repoFile("public", "index.html");
  assert.ok(indexHtml.includes('id="lanWsList"'), "设置面板缺少共享工作区多选列表");
  assert.ok(indexHtml.includes("lan-switch"), "LAN 开关需要自定义滑动样式（裸 checkbox 无勾选视觉）");
  const appJs = repoFile("public", "app.js");
  assert.ok(appJs.includes("lanUnwrap"), "app.js 必须解包 /api/lan/* 的 ApiResponse 包装层（否则开关弹回、地址恒「—」）");
  assert.ok(appJs.includes("/api/lan/workspaces"), "app.js 缺少共享范围设置调用");
  assert.ok(appJs.includes('classList.toggle("hidden", !s.enabled)'), "info 显隐必须用 .hidden 类（HTML hidden 属性会被 CSS 覆盖）");
});

// 环境自检：本机（Windows 工作区）应有 lan-share.json 的 data_root 写入路径约定
test("LAN: lan-share.json 持久化文件名固定", () => {
  const src = repoFile("src-tauri", "src", "lan.rs");
  assert.ok(src.includes('join("lan-share.json")'), "lan.rs 必须持久化 lan-share.json");
  assert.ok(os.platform() !== "win32" || src.includes("lan_ips"), "lan.rs 缺少局域网 IP 探测");
});

// ══ 2026-11-12：访客页对齐桌面端（预览视图 / 图片 / 侧栏折叠）════════════

test("LAN: /source 访客资产端点安全收紧（白名单闸门 + 无模糊扫描 + 防穿越）", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const start = src.indexOf("async fn lan_serve_source");
  assert.ok(start > 0, "缺少 lan_serve_source");
  const body = src.slice(start, src.indexOf("async fn lan_save", start));
  assert.ok(body.includes("is_ws_allowed"), "必须校验共享工作区白名单（未共享工作区资产不得 404 之外的响应）");
  // 桌面版的跨工作区模糊扫描会泄漏未共享工作区的同名图片，访客版禁止
  assert.ok(!body.includes("read_dir"), "访客版不得做跨工作区模糊扫描（泄漏面不可控）");
  assert.ok(!body.includes("data_root"), "访客版不得读 data_root 全局资产");
  // 防路径穿越 / Windows 盘符（PathBuf::join 遇绝对路径会整体替换前缀）
  assert.ok(body.includes('".."'), "必须拒绝 .. 穿越");
  assert.ok(body.includes("':'"), "必须拒绝盘符冒号");
  assert.ok(body.includes("'\\\\'"), "必须拒绝反斜杠");
});

test("LAN: 访客静态放行 vendor/ 与 markdown-worker.js（预览管线依赖）+ 防穿越", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const start = src.indexOf("async fn lan_fallback");
  const body = src.slice(start, start + 2200);
  assert.ok(body.includes('name == "markdown-worker.js"'), "访客预览渲染需要 markdown-worker.js");
  assert.ok(body.includes('name.starts_with("vendor/")'), "访客预览需要 vendor/ 子树（KaTeX/Mermaid/hljs 自托管库）");
  // 放行范围扩大后，路径穿越防护必须先行（名称含 .. : \ 一律 404）
  const guardIdx = body.indexOf('name.contains("..")');
  const vendorIdx = body.indexOf('name.starts_with("vendor/")');
  assert.ok(guardIdx > 0 && vendorIdx > 0 && guardIdx < vendorIdx, "穿越防护必须先于 vendor 放行判断");
  assert.ok(body.includes("woff2"), "KaTeX 字体 woff2 需要 mime");
  // 主应用入口仍然不可达（vendor 放行是目录级的，不含根级文件）
  const lanRs = repoFile("src-tauri", "src", "lan.rs");
  const constBody = lanRs.slice(lanRs.indexOf("pub const LAN_STATIC_ALLOW"), lanRs.indexOf("];", lanRs.indexOf("pub const LAN_STATIC_ALLOW")));
  for (const banned of ["app.js", "index.html"]) {
    assert.ok(!constBody.includes(banned), `静态白名单不允许 ${banned}`);
  }
});

test("LAN: guest.html/guest.js 有编辑/预览双视图与完整预览管线", () => {
  const html = repoFile("public", "guest.html");
  assert.ok(html.includes('id="viewToggle"') && html.includes('id="editViewBtn"') && html.includes('id="previewViewBtn"'), "缺少视图切换控件");
  assert.ok(html.includes('id="readerHost"') && html.includes('id="markdownView"') && html.includes('markdown-body'), "缺少预览阅读区");
  assert.ok(html.includes("/vendor/highlight") === false, "hljs 由 guest.js 按需加载，html 里不预载");

  const js = repoFile("public", "guest.js");
  // 预览管线五件套：worker / KaTeX / Mermaid（含塌缩防护）/ hljs / 图片改写
  assert.ok(js.includes("/markdown-worker.js?v=") && js.includes("&assets=/vendor/"), "必须用同源 worker + vendor 资产");
  assert.ok(js.includes("mt-html-frame-height"), "必须监听沙箱帧高度上报");
  assert.ok(js.includes("HTML_FRAME_MAX_HEIGHT = 200000"), "沙箱帧高度上限必须三端同值 200000");
  assert.ok(js.includes("renderMathInPreview"), "必须有 KaTeX 公式渲染");
  assert.ok(js.includes("loadMermaidAsync") && js.includes("renderMermaidSerialized"), "必须有 Mermaid 渲染");
  // Mermaid 塌缩防护与桌面端同源（页面隐藏期间渲染 → 布局压成一条线）
  assert.ok(js.includes("waitUntilChartsPageVisible"), "渲染前必须等页面可见（后台标签页渲染会塌缩）");
  assert.ok(js.includes("mermaidMeasurementDegenerate"), "必须有自测量塌缩检测");
  assert.ok(js.includes("rewriteMediaSrc"), "必须有图片/视频相对路径改写");
  assert.ok(js.includes("highlightCodeBlocks") && js.includes("highlight.min.js"), "必须有 hljs 代码高亮");
  // 只读共享默认进预览（访客主要场景是阅读）；可编辑默认双栏/编辑
  assert.match(js, /state\.readOnly[\s\S]{0,40}\?\s*"preview"/, "只读共享应默认预览视图");
});

test("LAN: 手机顶栏必须解除 styles.css 的固定高度（触摸命中保存/新建按钮回归锁）", () => {
  const css = repoFile("public", "guest.css");
  // v2.3.15 手机两行布局只加 flex-wrap，未解除 styles.css .topbar 的
  // height/max-height:58px + overflow:hidden + sticky，第二行按钮溢出顶栏被
  // .layout 与工具栏盖住。鼠标 page.click 绕过命中测试看似正常，真机触摸
  // 点到工具栏按钮 → 保存/新建/图片全失效。这里锁定解除约束的契约。
  const mq = css.indexOf("@media (max-width: 720px)");
  assert.ok(mq > 0, "必须存在 720px 手机媒体查询");
  const block = css.slice(mq, css.indexOf("\n}", mq));
  assert.match(block, /flex-wrap:\s*wrap/, "顶栏必须换行成两行");
  assert.match(block, /\.topbar\s*\{[\s\S]*?max-height:\s*none/, "手机顶栏必须覆盖 styles.css 的 max-height:58px，否则第二行溢出");
  assert.match(block, /\.topbar\s*\{[\s\S]*?height:\s*auto/, "手机顶栏必须 height:auto 按内容撑高");
  assert.match(block, /\.topbar\s*\{[\s\S]*?overflow:\s*visible/, "手机顶栏必须 overflow:visible，不能裁掉第二行");
  assert.match(block, /\.topbar\s*>\s*\*\s*\{\s*max-height:\s*none/, "顶栏子元素也必须解除 styles.css 的 max-height:100%");
});

test("LAN: 手机端打开文档后必须自动收起浮层侧栏与标题目录（正文被盖住回归锁）", () => {
  const js = repoFile("public", "guest.js");
  // 手机侧栏 position:absolute / z-index:20 / 260px（占 430px 屏 60%），
  // 标题目录 220px / z-index:6 浮层；点文档后若不一起收起，正文只剩右侧窄缝、
  // 看起来像「文档被隐藏」。锁定 openDoc 成功分支的窄屏收起契约：
  // 只改 DOM class / 不持久化，桌面常驻布局不回归。
  const fn = js.indexOf("async function openDoc(");
  assert.ok(fn > 0, "必须存在 openDoc 函数");
  const body = js.slice(fn, js.indexOf("\n}", fn));
  assert.match(body, /innerWidth\s*<=\s*720/, "openDoc 必须只在手机宽度收起浮层（桌面常驻不回归）");
  assert.match(body, /sidebar\.classList\.add\("collapsed"\)/, "必须真的收起侧栏 class");
  assert.match(body, /setTocOpen\(false,\s*\{\s*persist:\s*false\s*\}\)/, "标题目录浮层也必须收起且不持久化");
  assert.doesNotMatch(body, /localStorage\.setItem\(\s*["']guestSidebar["']/, "不得把手机临时收起写成桌面持久状态");
  const css = repoFile("public", "guest.css");
  const mq = css.indexOf("@media (max-width: 720px)");
  const block = css.slice(mq, css.indexOf("\n}", mq));
  assert.match(block, /\.sidebar\s*\{[^}]*position:\s*absolute/, "手机侧栏必须是浮层（否则收起逻辑的前提不成立）");
  assert.match(block, /\.toc-panel\s*\{[^}]*position:\s*absolute/, "手机标题目录必须是浮层");
});

test("LAN: guest.css 侧栏折叠在所有宽度生效（「目录不能隐藏」回归锁）", () => {
  const css = repoFile("public", "guest.css");
  const collapsedIdx = css.indexOf(".sidebar.collapsed");
  assert.ok(collapsedIdx > 0, "缺少 .sidebar.collapsed 规则");
  const mediaIdx = css.indexOf("@media");
  assert.ok(mediaIdx > collapsedIdx, ".sidebar.collapsed 必须在 @media 之外（全局生效；旧实现只在窄屏生效）");
  // 折叠用 display:none（语义上直接隐藏，不参与布局）
  const rule = css.slice(collapsedIdx, css.indexOf("}", collapsedIdx));
  assert.ok(rule.includes("display: none"), "折叠必须 display:none");
  // 配色必须引用主应用 tokens（观感对齐桌面端）
  assert.ok(css.includes("var(--accent"), "配色必须使用主应用 accent token");
  assert.ok(css.includes("var(--bg"), "背景必须使用主应用 bg token");
});


// ── v2.3.11 实测反馈回归锁：访客 <img>/Worker 带不了自定义请求头 ──
test("LAN: lan_guard 豁免公共静态资产（vendor/ + markdown-worker）", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const g = src.indexOf("pub async fn lan_guard");
  const guard = src.slice(g, src.indexOf("async fn lan_fallback", g) > 0 ? src.indexOf("/// 访客静态资源", g) : g + 4000);
  assert.match(guard, /markdown-worker\.js/, "lan_guard 必须豁免 markdown-worker.js（Worker 脚本请求带不了 token 头，401 会让预览整体渲染超时）");
  assert.match(guard, /starts_with\("\/vendor\/"\)/, "lan_guard 必须豁免 /vendor/ 子树（KaTeX/Mermaid/hljs 全在里面）");
  // 豁免仅限这两类公共资产：guest 入口白名单与 /api/ 仍受 token 保护
  assert.ok(!/is_public_asset = .*\bsource\b/.test(guard), "/source 绝不能进免鉴权名单（会向任意局域网设备泄漏共享工作区文件）");
});
test("LAN: lan_guard 接受 ?lan_token= 查询参数（img 标签发不了自定义头）", () => {
  const src = repoFile("src-tauri", "src", "handlers.rs");
  const g = src.indexOf("pub async fn lan_guard");
  const guard = src.slice(g, g + 4000);
  assert.match(guard, /lan_token=/, "必须支持 lan_token 查询参数");
  assert.match(guard, /x-lan-token/, "头字段必须保留且优先");
  // 查询参数分支必须在头字段之后（or_else），头字段优先
  const headerIdx = guard.indexOf("x-lan-token");
  const queryIdx = guard.indexOf('strip_prefix("lan_token=') ;
  assert.ok(headerIdx >= 0 && headerIdx < queryIdx, "头字段优先于查询参数");
});
test("LAN: guest.js 图片 URL 追加 lan_token（含已带工作区前缀的引用）", () => {
  const js = repoFile("public", "guest.js");
  const fnIdx = js.indexOf("function rewriteMediaSrc");
  assert.ok(fnIdx > 0, "缺少 rewriteMediaSrc");
  const fn = js.slice(fnIdx, js.indexOf("}", js.indexOf("/source/${wsId}")) + 1);
  assert.match(fn, /lan_token=/, "改写后的 /source URL 必须追加 lan_token 查询参数");
  assert.match(fn, /withToken\(abs\)/, "已带 ws_ 前缀的引用也必须追加 token");
  assert.match(fn, /encodeURIComponent/, "token 必须经 URL 编码");
});

// ══ 2026-11-13：访客端补齐编辑能力（粘贴图片 / 双栏同步 / 基础工具 / 标题目录）══

test("LAN: 访客页三档视图 + 工具栏 + 目录面板结构", () => {
  const html = repoFile("public", "guest.html");
  assert.ok(html.includes('id="splitViewBtn"'), "缺少双栏视图按钮");
  assert.ok(html.includes('id="viewToggle"'), "缺少视图切换容器");
  assert.ok(html.includes('id="mdToolbar"'), "缺少 Markdown 工具栏");
  for (const cmd of ["h1", "bold", "italic", "quote", "ul", "ol", "link", "image", "table", "codeblock"]) {
    assert.ok(html.includes(`data-cmd="${cmd}"`), `工具栏缺少命令 ${cmd}`);
  }
  assert.ok(html.includes('id="tocPanel"') && html.includes('id="tocList"'), "缺少标题目录面板");
  assert.ok(html.includes('id="readerScroll"'), "阅读区滚动容器缺失（目录跳转与滚动同步依赖它）");
  assert.ok(html.includes('id="imageInput"') && html.includes('accept="image/'), "缺少图片选择输入");
});

test("LAN: 访客端粘贴图片走 /api/lan/asset（不上主通道资产端点）", () => {
  const js = repoFile("public", "guest.js");
  assert.ok(js.includes("/api/lan/asset"), "粘贴上传必须走访客专用资产端点");
  assert.ok(js.includes("clipboardImageFiles"), "缺少剪贴板图片提取");
  assert.ok(js.includes("uploadAndInsertImages"), "缺少图片上传 → 插入 markdown 流程");
  assert.ok(js.includes("workspaceId: state.currentWs"), "上传必须带工作区归属（决定 source/ 落点）");
  assert.ok(js.includes("resolveWsForPath"), "打开文档必须按工作区根反查工作区 id");
  // 编辑器内捕获 + 文档级兜底两条路径都要在
  assert.ok(js.includes('els.editorHost.addEventListener("paste"'), "缺少编辑器内 paste 捕获");
  assert.ok(/document\.addEventListener\("paste"/.test(js), "缺少文档级 paste 兜底");
});

test("LAN: 访客端双栏实时预览 + 滚动同步 + 目录跳转", () => {
  const js = repoFile("public", "guest.js");
  assert.ok(js.includes('"split"'), "必须支持 split 视图");
  assert.ok(js.includes("schedulePreview"), "双栏必须输入防抖实时预览");
  assert.ok(js.includes("wireScrollSync"), "双栏必须滚动同步");
  assert.ok(js.includes("includeOutline: true"), "预览必须让 worker 返回大纲（目录与正文同一份 id）");
  assert.ok(js.includes("renderToc"), "必须渲染标题目录");
  assert.ok(js.includes("jumpToHeading"), "目录必须支持点击跳转");
  assert.ok(js.includes("updateTocActive"), "目录必须随滚动高亮当前标题");
  const css = repoFile("public", "guest.css");
  assert.ok(css.includes('.panes[data-view="split"]'), "缺少双栏布局样式");
  assert.ok(css.includes(".md-toolbar"), "缺少工具栏样式");
  assert.ok(css.includes(".toc-panel"), "缺少目录面板样式");
});

test("LAN: 访客资产端点安全收紧（白名单 + 只读拦截 + 图片扩展名）", () => {
  const handlers = repoFile("src-tauri", "src", "handlers.rs");
  assert.ok(handlers.includes("async fn lan_upload_asset"), "缺少 lan_upload_asset handler");
  const routerStart = handlers.indexOf("pub fn build_lan_router");
  const routerBody = handlers.slice(routerStart, handlers.indexOf("pub fn build_native_router", routerStart));
  assert.ok(routerBody.includes('"/api/lan/asset"'), "访客路由缺少 /api/lan/asset");
  const writeIdx = handlers.indexOf("const LAN_WRITE_ROUTES");
  const writeBody = handlers.slice(writeIdx, writeIdx + 400);
  assert.ok(writeBody.includes('"/api/lan/asset"'), "只读模式必须拦截资产写入（LAN_WRITE_ROUTES）");
  const fnIdx = handlers.indexOf("async fn lan_upload_asset");
  const fn = handlers.slice(fnIdx, handlers.indexOf("upload_asset(State(state), Json(gated))", fnIdx));
  assert.ok(fn.includes("is_ws_allowed"), "资产上传必须校验共享工作区白名单");
  assert.ok(fn.includes("IMAGE_EXT"), "资产上传必须限制图片扩展名（禁止写任意文件）");
  assert.ok(fn.includes("LAN_ASSET_MAX_BYTES") || handlers.includes("DefaultBodyLimit::max(LAN_ASSET_MAX_BYTES)"),
    "资产端点必须有体量上限");
});

// ══ 2026-11-13 第二轮：预览区删图 / 桌面端快捷键对齐 / 行点击预览跳转 ══

test("LAN: 访客删图端点（白名单 + 媒体扩展名 + 只读拦截）", () => {
  const handlers = repoFile("src-tauri", "src", "handlers.rs");
  assert.ok(handlers.includes("async fn lan_delete_asset"), "缺少 lan_delete_asset handler");
  assert.ok(handlers.includes("LanDeleteAssetRequest"), "缺少请求结构");
  const routerStart = handlers.indexOf("pub fn build_lan_router");
  const routerBody = handlers.slice(routerStart, handlers.indexOf("pub fn build_native_router", routerStart));
  assert.ok(routerBody.includes('"/api/lan/asset-delete"'), "访客路由缺少 /api/lan/asset-delete");
  const writeIdx = handlers.indexOf("const LAN_WRITE_ROUTES");
  const writeBody = handlers.slice(writeIdx, writeIdx + 500);
  assert.ok(writeBody.includes('"/api/lan/asset-delete"'), "只读模式必须拦截删图（LAN_WRITE_ROUTES）");
  const fnIdx = handlers.indexOf("async fn lan_delete_asset");
  const fn = handlers.slice(fnIdx, handlers.indexOf("async fn lan_set_workspaces", fnIdx));
  assert.ok(fn.includes("is_ws_allowed"), "删图必须校验共享工作区白名单");
  assert.ok(fn.includes("MEDIA_EXT"), "删图必须限制媒体扩展名（禁删任意文件）");
  assert.ok(fn.includes('rel.contains("..")'), "删图必须拒绝路径穿越");
  assert.ok(fn.includes('join("source")'), "删图落点必须与读取端点一致（source/ 目录）");
});

test("LAN: 访客页预览区删图按钮 + 引用移除（对齐桌面端）", () => {
  const js = repoFile("public", "guest.js");
  assert.ok(js.includes("attachMediaDeleteButtons"), "缺少预览媒体删除按钮挂载");
  assert.ok(js.includes("deleteMediaFromDoc"), "缺少删除流程");
  assert.ok(js.includes("/api/lan/asset-delete"), "删除必须走访客专用端点");
  assert.ok(js.includes('el.dataset.docSrc = src'), "必须记录文档原始引用路径供删除反查");
  assert.ok(js.includes("dataset.deleteAttached"), "必须防重复挂载");
  assert.ok(js.includes('state.readOnly') && /readOnly.*无法删除|无法删除/.test(js), "只读共享必须拒绝删除");
  const css = repoFile("public", "guest.css");
  assert.ok(css.includes(".image-delete-wrapper") && css.includes(".image-delete-btn"), "缺少删图按钮样式");
  assert.ok(css.includes("@media (hover: none)"), "触屏设备删除按钮必须常显（无 hover）");
});

test("LAN: 访客页桌面端快捷键对齐（Ctrl+Q/Alt+Q/Alt+E/Alt+W/Ctrl+±0）", () => {
  const js = repoFile("public", "guest.js");
  assert.ok(js.includes('toggleSidebar()'), "Ctrl+Q 必须切换侧栏");
  assert.ok(js.includes("setTocOpen(!state.tocOpen)"), "Alt+Q 必须切换标题目录");
  assert.ok(js.includes('setView(state.view === "preview" ? state.lastEditView : "preview")'), "Alt+E 必须编辑/预览切换");
  assert.ok(js.includes('setView(state.view === "split" ? state.lastEditView : "split")'), "Alt+W 必须双栏开/关");
  assert.ok(js.includes("adjustEditorFontSize(1)") && js.includes("adjustEditorFontSize(-1)") && js.includes("adjustEditorFontSize(0)"), "Ctrl+±/0 必须调整编辑器字号");
  assert.ok(js.includes("--doc-font-size"), "字号必须走 --doc-font-size（CM6 同一变量）");
  assert.ok(js.includes("guestEditorFontSize"), "字号必须持久化");
  assert.ok(js.includes("guestSidebar"), "侧栏折叠状态必须持久化");
  const css = repoFile("public", "guest.css");
  assert.ok(css.includes(".pane-editor .cm-content"), "编辑器内容必须应用字号变量");
});

test("LAN: 访客页点击编辑行 → 预览跳转对应标题", () => {
  const js = repoFile("public", "guest.js");
  assert.ok(js.includes("sourceHeadingLines"), "缺少源码标题行扫描");
  // 与 worker extractOutline 同序：代码块跳过 + 四类标题模式都在
  assert.ok(js.includes("#{1,6}"), "标准 # 标题");
  assert.ok(js.includes("[一二三四五六七八九十]"), "中文序号标题");
  assert.ok(js.includes("\\d+(?:\\.\\d+)+"), "点分编号标题");
  assert.ok(js.includes('startsWith("```")'), "必须跳过代码块（与 worker 一致）");
  assert.ok(js.includes("syncPreviewToCursor"), "缺少光标→预览跳转");
  assert.ok(js.includes('addEventListener("mouseup"'), "点击编辑区必须触发跳转");
  assert.ok(js.includes('"ArrowUp"'), "方向键导航必须触发跳转");
  assert.ok(js.includes("wireCursorJump()"), "编辑器创建后必须接线跳转");
  assert.ok(js.includes("state.scrollLock = true"), "跳转期间必须挂起比例同步防抖动");
  assert.ok(js.includes("lastJumpedHeadingId"), "同一节内移动光标不得反复跳转");
});

test("LAN: 访客页预览区代码块复制按钮（非安全上下文兜底）", () => {
  const js = repoFile("public", "guest.js");
  // markdown-worker 输出 .code-copy（与桌面端同源），桌面端由 app.js 委托，
  // 访客端必须自己挂接，否则按钮点击无反应（v2.3.12 前实测不生效）
  assert.ok(/markdownView\.addEventListener\("click"[\s\S]*?\.code-copy/.test(js),
    "markdownView 上必须有 .code-copy 点击委托");
  assert.ok(js.includes("closest(\".code-block\")?.querySelector(\"code\")"), "复制内容取自同块 code 文本");
  // 访客页走明文 HTTP（192.168.x.x），navigator.clipboard 为 undefined → 必须 execCommand 兜底
  assert.ok(js.includes("window.isSecureContext"), "剪贴板 API 必须先判安全上下文");
  assert.ok(js.includes("legacyCopyText") && js.includes('document.execCommand("copy")'),
    "非安全上下文必须退回 execCommand 复制");
  assert.ok(js.includes("复制失败，请手动选择代码复制"), "复制失败必须有可见反馈");
});

test("LAN: 访客目录独立停靠最左侧（编辑/双栏/预览通用）", () => {
  const html = repoFile("public", "guest.html");
  const js = repoFile("public", "guest.js");
  const css = repoFile("public", "guest.css");
  // DOM：tocPanel 是 panes 第一个子元素（editorHost 之前）——贴屏幕左缘
  const panesIdx = html.indexOf('id="panes"');
  const tocIdx = html.indexOf('id="tocPanel"');
  const edIdx = html.indexOf('id="editorHost"');
  assert.ok(panesIdx !== -1 && tocIdx > panesIdx && tocIdx < edIdx, "tocPanel 必须在 panes 内且位于编辑区之前");
  assert.ok(!/pane-reader[^"]*"[^>]*>\s*<aside id="tocPanel"/.test(html.replace(/\r?\n/g, "")), "tocPanel 不得再嵌在阅读面板内");
  // JS：no-toc 状态挂在 panes（列位收回）
  assert.ok(/panes\?\.classList\.toggle\("no-toc"/.test(js), "目录开关必须切换 panes 的 no-toc");
  // CSS：目录列组合（编辑/预览 196+1fr；双栏 196+1fr+1fr；no-toc 回退）
  assert.ok(css.includes('.panes:not(.no-toc)[data-view="edit"]'), "编辑视图目录列规则缺失");
  assert.ok(css.includes('.panes:not(.no-toc)[data-view="split"] { grid-template-columns: 196px minmax(0, 1fr) minmax(0, 1fr); }'), "双栏三列规则缺失");
  assert.ok(!css.includes("196px minmax(0, 1fr);\n}"), "pane-reader 内不得再保留目录列");
});

test("LAN: 访客页双击 Shift 调起全局搜索 + 保存防并发 + worker 自愈", () => {
  const js = repoFile("public", "guest.js");
  // 双击 Shift（与桌面端同一 350ms 窗口）→ 展开侧栏并聚焦搜索框
  assert.ok(js.includes("_guestShiftTracker"), "缺少双击 Shift 跟踪器");
  assert.ok(/lastTime < 350/.test(js) && /lastTime = 0;/.test(js) && js.includes("searchInput.focus()"), "双击 Shift 必须聚焦全局搜索框");
  assert.ok(/collapsed"\)\)\s*toggleSidebar\(\)/.test(js), "折叠态必须先展开侧栏");
  // 保存防并发：in-flight 标志包住整个请求
  assert.ok(js.includes("_saveInFlight"), "保存缺少 in-flight 互斥");
  assert.ok(/if \(_saveInFlight\) return;/.test(js) && /finally \{\s*_saveInFlight = false;/.test(js), "保存互斥必须在 finally 释放");
  // worker 崩溃自愈：丢弃死实例 + 拒绝 pending + 自动重渲染
  assert.ok(/_mdWorker\.onerror = \(err\) => \{/.test(js), "worker onerror 必须接管");
  assert.ok(/onerror[\s\S]{0,400}_mdWorker = null;/.test(js), "worker 崩溃后必须置空以便重建");
  assert.ok(/onerror[\s\S]{0,400}schedulePreview\(true\)/.test(js), "worker 恢复后必须自动重渲染");
});

test("LAN: 访客页渲染不回顶（滚动快照恢复）+ 编辑快捷键转发", () => {
  const js = repoFile("public", "guest.js");
  // 渲染前记录预览滚动比例，渲染后恢复（防 reader→editor 同步把编辑器拉回顶部）
  assert.ok(js.includes("previewScrollSnapshot") && js.includes("restorePreviewScroll"), "缺少渲染滚动快照/恢复");
  assert.ok(/restorePreviewScroll\(snap\);\s*\n\s*lastJumpedHeadingId/.test(js), "渲染主路径必须在恢复滚动后才解锁同步");
  // 打开新文档必须重置预览滚动（否则上一篇快照带入新文档）
  assert.ok(/els\.readerScroll\) els\.readerScroll\.scrollTop = 0;/.test(js), "openDoc 必须重置预览滚动");
  // 焦点在编辑器外时转发撤销/重做与链接快捷键
  assert.ok(/k === "z" \|\| k === "y"/.test(js), "Ctrl+Z/Y 转发缺失");
  assert.ok(/k === "k"\) \{ e\.preventDefault\(\); runToolbarCmd\("link"\);/.test(js), "Ctrl+K 链接快捷键缺失");
  assert.ok(/state\.editor\.undo\(\)/.test(js) && /state\.editor\.redo\(\)/.test(js), "撤销/重做必须走编辑器实例");
});
