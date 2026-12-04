// handlers.rs - Native API handlers for MyTemple
//
// Phase 2 native handlers: workspace management, file CRUD, search, graph,
// file operations (move/copy/rename), frontmatter, health check, system ops.
// Unimplemented endpoints are handled by the sidecar proxy in server.rs.

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderName, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use std::os::windows::process::CommandExt;
use crate::server::ServerState;

// ── 重导出：ipc.rs 的 get_version 需要调用 handlers 内部的 fetch_remote_version_pub()
pub async fn fetch_remote_version_pub() -> Result<serde_json::Value, String> {
    fetch_remote_version().await
}

// ── AI 格式强约束常量：MyTemple 支持渲染的图表/思维导图/图标格式 ──
// 所有 AI 调用的 system prompt 都会注入此段，确保 AI 输出格式与前端渲染能力对齐。
// 禁止 PlantUML、draw.io XML、Graphviz DOT、ASCII 假装图 等前端无法渲染的格式。
const AI_DIAGRAM_FORMAT_RULE: &str = r#"
【图表/思维导图/图标格式强约束 — 必须 100% 遵守】
当用户请求生成图表、思维导图、流程图、架构图、时序图、甘特图、类图、状态图、关系图、旅程图、Git 图、图标、插画、数据可视化或任何图形内容时，你必须使用以下格式之一（按优先级排序）：

1. Mermaid（首选）：使用 ```mermaid fenced code block 包裹，语法必须是 Mermaid 官方规范。支持的类型：
   - 思维导图 → mindmap
   - 流程图/架构图 → flowchart TD / LR
   - 时序图 → sequenceDiagram
   - 甘特图 → gantt
   - 类图 → classDiagram
   - 状态图 → stateDiagram-v2
   - 实体关系图 → erDiagram
   - 用户旅程 → journey
   - Git 分支 → gitGraph
   - 饼图 → pie
   - 时间线 → timeline

2. HTML 内嵌图表（当需要交互式/动画/复杂数据可视化时）：
   使用 ```html-inline fenced code block，内部写完整 HTML，可引入 Chart.js / ECharts / SVG / Canvas。
   禁止使用外部图片 URL（可能无法加载）。SVG 图标直接写 <svg>...</svg> 标签。

3. Excalidraw 绘图（手绘风格）：
   使用 ```excalidraw fenced code block，内部是 Excalidraw 兼容的 JSON 格式对象。

【绝对禁止】
- 禁止输出 PlantUML（@startuml…@enduml）— 前端无法渲染
- 禁止输出 draw.io / diagrams.net 原始 XML — 前端无法渲染
- 禁止输出 Graphviz DOT 语法 — 前端无法渲染
- 禁止用 ASCII 字符（+、-、|、┌、┐、└、┘ 等）假装画思维导图/图表
- 禁止输出需要外部服务渲染的 Markdown 扩展语法

【输出要求】
- 只输出 fence block 内的内容，不要额外解释文字
- Mermaid 关键字必须小写（flowchart 不是 FlowChart）
- 输出前自检：我用的格式是否在上列 1/2/3 中？是则继续，否则立即替换
"#;

// ── AI 忠实性/反幻觉强约束常量 ──
// 注入到所有「选中文本加工」模式的 system prompt，确保输出严格基于原文、杜绝 AI 幻觉。
// 适用模式：polish / rewrite / summary / keypoints / terms / translate / comment
// 不适用：inline-chat（生成新内容）、continue（续写新内容）、code（代码补全）
const AI_FAITHFULNESS_RULE: &str = r#"
【忠实性强约束 — 必须 100% 遵守，违反即为严重错误】
1. 严格基于原文：你的输出必须且只能基于用户提供的「待处理文本」中已有的信息。
   - 禁止编造、臆测、补充原文中不存在的事实、数据、引用、人名、日期、结论。
   - 禁止引入你的训练数据中的「常识」来填补原文未提及的内容。
   - 如原文信息不足以完成任务，请在输出末尾标注「【注意】原文中缺少XXX信息，已跳过」。
2. 不得篡改原文核心语义：润色/改写时可以调整措辞与语序，但不得改变原文的事实判断、
   观点立场、因果关系、数量关系。原文说「可能」不得改为「必然」，原文说「A 导致 B」不得改为「B 导致 A」。
3. 不得删减关键信息：摘要/要点提取时可以精简冗余表述，但不得删除原文中的关键事实、
   数据、条件、前提、限定词（如「在特定条件下」「截至 2024 年」）。
4. 反幻觉自检：输出完成前逐句自问——「这句话的信息是否直接来自原文？」
   若答案为否，立即删除该句或替换为原文的忠实转述。
5. 用户自定义要求即硬边界：用户在「自定义要求」中设定的规范、风格、长度、格式、禁用词
   等指令，你必须严格执行，不得以「更好」为由偏离或超越用户设定的边界。
"#;

// ── 通用响应封装 ──────────────────────────────────────────

#[derive(Serialize)]
struct ApiResponse<T: Serialize> {
    ok: bool,
    data: Option<T>,
    error: Option<String>,
}

impl<T: Serialize> ApiResponse<T> {
    fn success(data: T) -> Self {
        Self { ok: true, data: Some(data), error: None }
    }
    fn error(msg: impl Into<String>) -> Self {
        Self { ok: false, data: None, error: Some(msg.into()) }
    }
}

fn json_ok<T: Serialize>(data: T) -> Response {
    (StatusCode::OK, Json(ApiResponse::success(data))).into_response()
}

fn json_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(ApiResponse::<()>::error(msg))).into_response()
}

fn raw_json<T: Serialize>(data: T) -> Response {
    (StatusCode::OK, Json(data)).into_response()
}

// ── 云端工作台的只读跨源放行（「一键推送到云端」）────────────────
//
// 场景：同一台电脑上，浏览器里打开的云端工作台需要读取本机知识库，
// 再由它上传到云端（云服务强制「请求来源 == 应用发布域名」，所以上传动作
// 只能发生在云端页面里，桌面 WebView 的 127.0.0.1 源不在白名单）。
//
// 安全边界（刻意收紧到最小）：
//   1. 只放行**唯一一个**来源（云端工作台的发布域名），不是 "*"；
//   2. 只挂在**三个只读 GET 端点**上（/api/workspaces、/api/files、/api/files/*path），
//      所有写端点（save/delete/move/ai/asset…）完全不挂这一层；
//   3. 本机服务仍只绑定 127.0.0.1，外网无法直接访问。
// 另外必须回 `Access-Control-Allow-Private-Network: true`：Chrome 的私有网络访问
// （PNA）策略会拦「公网页面 → 127.0.0.1」的请求，没有这个响应头预检直接失败。
const CLOUD_WORKBENCH_ORIGIN: &str = "https://mytemple-cloud.app.workbuddy.host";

fn apply_cloud_cors_headers(res: &mut Response, origin: &str) {
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    }
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, OPTIONS"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type"),
    );
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    h.insert(
        HeaderName::from_static("access-control-allow-private-network"),
        HeaderValue::from_static("true"),
    );
}

/// 只读端点的跨源中间件：来源不匹配时**不加任何头**，行为与改动前逐字节一致。
async fn cloud_read_cors(req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned());
    let allowed = origin.as_deref() == Some(CLOUD_WORKBENCH_ORIGIN);

    if allowed && req.method() == Method::OPTIONS {
        // 预检：直接回 204，不进业务处理（GET 路由默认对 OPTIONS 回 405）
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NO_CONTENT;
        apply_cloud_cors_headers(&mut res, CLOUD_WORKBENCH_ORIGIN);
        return res;
    }

    let mut res = next.run(req).await;
    if allowed {
        apply_cloud_cors_headers(&mut res, CLOUD_WORKBENCH_ORIGIN);
    }
    res
}

// ── Host 头守卫（防 DNS rebinding）─────────────────────────
//
// 服务只监听 127.0.0.1，但「只绑回环」并不等于「只有本机页面能调」：
// 恶意网页可以把自己的域名解析到 127.0.0.1（DNS rebinding），浏览器随后
// 就把请求当成同源发过来，此时浏览器带来的 Host 是**攻击者域名**。
// 因此凡 Host 不是回环名的请求一律拒绝（421），正常场景（桌面 WebView、
// 云端工作台跨源读本机、本机脚本）Host 都是 127.0.0.1 / localhost。
pub async fn host_guard(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !crate::path_guard::is_allowed_host(host) {
        log::warn!("[security] 拒绝非回环 Host 请求 | host={} | path={}", host, req.uri().path());
        return (
            StatusCode::MISDIRECTED_REQUEST,
            Json(ApiResponse::<()>::error("invalid host")),
        )
            .into_response();
    }
    next.run(req).await
}

// ── 局域网共享（LAN Share）────────────────────────────────
//
// 访客通道：独立监听 0.0.0.0:17321..17420，lan_guard 鉴权。
// 白名单原则：访客路由只挂「读 + 保存」类 handler；删除/移动/重命名/
// 目录浏览/Agent/授权/截图等敏感端点不进路由，对访客根本不存在。

/// 只读模式下对访客 403 的写入端点（method, path）
const LAN_WRITE_ROUTES: &[(&str, &str)] = &[
    ("POST", "/api/save"),
    ("POST", "/api/create-doc"),
    ("POST", "/api/create-folder"),
    ("POST", "/api/lan/asset"),
    ("POST", "/api/lan/asset-delete"),
];

/// 访客鉴权中间件。三层闸门，顺序敏感：
///   1. 共享已关闭 → 一律 503（含残留 keep-alive 连接上的请求：disable abort
///      只关监听套接字，hyper 的已建立连接任务会存活到空闲超时，绝不能继续服务）；
///   2. 免鉴权：/api/lan/verify（PIN 配对）+ 访客静态白名单（含根路径=guest.html，
///      访客浏览器必须能先拿到 PIN 门页面才能配对；白名单外的静态文件由
///      lan_fallback 兜底 404，绝不暴露 index.html/app.js）；
///   3. 其余 /api/* 必须带有效 X-Lan-Token；只读模式下写入端点 403。
pub async fn lan_guard(
    State(lan): State<Arc<crate::lan::LanShareState>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    if !lan.is_enabled().await {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"ok": false, "error": "局域网共享已关闭"})),
        )
            .into_response();
    }
    let is_static = path == "/"
        || crate::lan::LAN_STATIC_ALLOW.iter().any(|f| path == format!("/{f}"));
    // 预览管线的公共静态资产：自托管第三方库与渲染 worker，不含任何用户数据，
    // 免 token 放行。<img> / new Worker / importScripts / srcdoc 内 <link> 都带不了
    // 自定义请求头，不豁免它们访客预览会整体 401（worker 加载失败 → 渲染超时）。
    let is_public_asset = path == "/markdown-worker.js" || path.starts_with("/vendor/");
    if path == "/api/lan/verify" || is_static || is_public_asset {
        return next.run(req).await;
    }
    // 文档图片走 <img src="/source/…">：浏览器发不了 X-Lan-Token 头，允许以
    // ?lan_token=… 查询参数携带（guest.js 在改写图片 URL 时追加）。头字段优先。
    let token = req
        .headers()
        .get("x-lan-token")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| {
            req.uri().query().and_then(|q| {
                q.split('&')
                    .find_map(|kv| kv.strip_prefix("lan_token=").map(str::to_string))
            })
        })
        .unwrap_or_default();
    if !lan.check_token(&token).await {
        log::warn!("[lan] 拒绝无 token 访客请求 | path={} | ua={:?}", path, req.headers().get(header::USER_AGENT));
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "需要访问口令"})),
        )
            .into_response();
    }
    // 只读模式拦截写入端点
    let method = req.method().as_str();
    if lan.is_read_only().await
        && LAN_WRITE_ROUTES.iter().any(|(m, p)| *m == method && *p == path)
    {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"ok": false, "error": "当前为只读共享，无法修改文档"})),
        )
            .into_response();
    }
    next.run(req).await
}

/// 访客静态资源：白名单内读文件返回（no-cache），根路径返回 guest.html，
/// 其余 /api/* 404 JSON、其他路径 404。绝不回退到主应用入口 index.html。
async fn lan_fallback(public_root: PathBuf, req: Request) -> Response {
    let raw = req.uri().path().trim_start_matches('/');
    let name = if raw.is_empty() { "guest.html" } else { raw };
    if name.starts_with("api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "not found"})),
        )
            .into_response();
    }
    // 路径穿越 / Windows 盘符一律拒绝（名称里出现任何 `..`、`:`、`\` 都不放行）
    if name.contains("..") || name.contains(':') || name.contains('\\') {
        return StatusCode::NOT_FOUND.into_response();
    }
    // vendor/ 子树整目录放行：KaTeX/Mermaid/Chart.js/ECharts/highlight 及字体，
    // 与桌面端 public/vendor 同一份自托管开源库，无任何用户数据。
    // markdown-worker.js：访客预览渲染（与桌面端同一份 worker）。
    let is_vendor = name.starts_with("vendor/") && name.len() > "vendor/".len();
    let allowed_exact =
        crate::lan::LAN_STATIC_ALLOW.contains(&name) || name == "markdown-worker.js";
    if !(allowed_exact || is_vendor) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let full = public_root.join(name);
    match tokio::fs::read(&full).await {
        Ok(bytes) => {
            let mime = match full.extension().and_then(|e| e.to_str()) {
                Some("html") => "text/html; charset=utf-8",
                Some("css") => "text/css; charset=utf-8",
                Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
                Some("png") => "image/png",
                Some("webp") => "image/webp",
                Some("ico") => "image/x-icon",
                Some("svg") => "image/svg+xml",
                Some("json") => "application/json",
                Some("woff") => "font/woff",
                Some("woff2") => "font/woff2",
                Some("ttf") => "font/ttf",
                _ => "application/octet-stream",
            };
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime.to_string()),
                    (header::CACHE_CONTROL, "no-cache".to_string()),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct LanVerifyRequest {
    pin: String,
}

/// POST /api/lan/verify（访客通道唯一免 token 端点，内部带限速锁定）
/// 注意：访客配对协议**必须平铺**（lan.rs 的错误响应 401/429 也是平铺 json），
/// guest.js 直接读 `data.token` / `data.error`；这里绝不能用 json_ok 包 ApiResponse 层。
async fn lan_verify(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<LanVerifyRequest>,
) -> Response {
    match state.app.lan.verify_pin(&req.pin).await {
        Ok(v) => raw_json(v),
        Err((status, v)) => (StatusCode::from_u16(status).unwrap_or(StatusCode::UNAUTHORIZED), Json(v)).into_response(),
    }
}

/// GET /api/lan/state（访客已配对后的会话态：只读/可编辑）
/// 同 verify：平铺返回，guest.js 读 `s.readOnly`。
async fn lan_guest_state(State(state): State<Arc<ServerState>>) -> impl IntoResponse {
    let lan = &state.app.lan;
    raw_json(serde_json::json!({
        "ok": true,
        "readOnly": lan.is_read_only().await,
    }))
}

// ── 访客工作区白名单（共享工作区限制）────────────────────────
//
// 桌面端可选择只共享哪些工作区（lan.rs shared_ws；空 = 共享全部）。
// 执行原则与端点白名单一致：**过滤发生在访客通道的包装 handler 里**，
// 主通道 handler 一行不动；被拒一律 404（不向访客泄露该工作区的存在）。

/// 从访客请求的路径引用解析出 workspace id：
///   - 绝对路径（盘符/UNC）→ 按各工作区 root 前缀反查；
///   - "ws_id/rel" 或 "ws_id:rel" → 校验前缀确为已知工作区 id；
///   - 其余相对路径 → 归属默认工作区（与 normalize_doc_path 的默认语义一致）。
async fn lan_ws_of_ref(state: &ServerState, r: &str) -> Option<String> {
    let d = r.replace('\\', "/");
    let b = d.as_bytes();
    let looks_absolute = (b.len() >= 2 && b[1] == b':') || d.starts_with("//");
    let ws_list = state.app.get_workspaces().await;
    if looks_absolute {
        for w in &ws_list {
            if crate::path_guard::path_within(&d, &w.root.replace('\\', "/")) {
                return Some(w.id.clone());
            }
        }
        return None;
    }
    let known = |id: &str| ws_list.iter().any(|w| w.id == id);
    let candidate = if let Some(idx) = d.find(':') {
        let prefix = &d[..idx];
        (!prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .then(|| prefix.to_string())
    } else {
        d.find('/').and_then(|idx| {
            let prefix = &d[..idx];
            (!prefix.is_empty()).then(|| prefix.to_string())
        })
    };
    match candidate {
        Some(id) if known(&id) => Some(id),
        // 无工作区前缀或前缀不是已知 id：默认工作区（可能不在列表 → 拒绝）
        _ => {
            let def = state.app.get_default_workspace_id().await;
            if def.is_empty() { None } else { Some(def) }
        }
    }
}

/// 访客请求的工作区不在白名单 → Err(404)（不泄露存在性）
async fn lan_ws_gate(
    state: &ServerState,
    lan: &Arc<crate::lan::LanShareState>,
    r: &str,
) -> Result<(), Response> {
    match lan_ws_of_ref(state, r).await {
        Some(ws) if lan.is_ws_allowed(&ws).await => Ok(()),
        _ => Err((
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "not found"})),
        )
            .into_response()),
    }
}

/// 按 id 过滤 json 里的工作区对象数组（workspaces / visible / recent 共用）
async fn lan_filter_ws_array(state: &ServerState, arr: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value as V;
    let lan = &state.app.lan;
    match arr {
        V::Array(items) => {
            let mut out = Vec::new();
            for it in items {
                let id = it.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if lan.is_ws_allowed(id).await {
                    out.push(it.clone());
                }
            }
            V::Array(out)
        }
        other => other.clone(),
    }
}

/// GET /api/workspaces（访客版：只暴露白名单内的工作区）
async fn lan_get_workspaces(State(state): State<Arc<ServerState>>) -> impl IntoResponse {
    let mut v = crate::ipc::get_workspaces(&state).await;
    if let Some(obj) = v.as_object_mut() {
        for key in ["workspaces", "visible", "recent"] {
            if let Some(arr) = obj.get(key).cloned() {
                obj.insert(key.to_string(), lan_filter_ws_array(&state, &arr).await);
            }
        }
    }
    crate::ipc::ok_response(v)
}

/// GET /api/tree（访客版：过滤 workspaces 数组与树顶层工作区节点）
async fn lan_get_tree(
    State(state): State<Arc<ServerState>>,
    Query(query): Query<TreeQuery>,
) -> impl IntoResponse {
    let mut v = crate::ipc::get_tree(&state, query.refresh).await;
    if let Some(obj) = v.as_object_mut() {
        if let Some(arr) = obj.get("workspaces").cloned() {
            obj.insert("workspaces".into(), lan_filter_ws_array(&state, &arr).await);
        }
        if let Some(nodes) = obj.get_mut("tree").and_then(|t| t.as_array_mut()) {
            let mut kept = Vec::new();
            for n in nodes.iter() {
                let ws = n
                    .get("workspace_id")
                    .or_else(|| n.get("workspaceId"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                if state.app.lan.is_ws_allowed(ws).await {
                    kept.push(n.clone());
                }
            }
            obj.insert("tree".into(), serde_json::Value::Array(kept));
        }
    }
    crate::ipc::ok_response(v)
}

/// GET /api/doc（访客版：工作区白名单校验）
async fn lan_get_doc(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<DocQuery>,
) -> impl IntoResponse {
    if let Err(resp) = lan_ws_gate(&state, &state.app.lan, &params.path).await {
        return resp.into_response();
    }
    crate::ipc::to_response_err(
        crate::ipc::get_doc(&state, params.path, params.force).await,
        StatusCode::NOT_FOUND,
    )
    .into_response()
}

/// GET /api/doc-check（访客版：工作区白名单校验）
async fn lan_check_doc(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<DocQuery>,
) -> impl IntoResponse {
    if let Err(resp) = lan_ws_gate(&state, &state.app.lan, &params.path).await {
        return resp;
    }
    crate::ipc::to_response_err(
        crate::ipc::check_doc(&state, params.path).await,
        StatusCode::NOT_FOUND,
    )
    .into_response()
}

/// GET /api/search（访客版：过滤白名单外工作区的命中项）
async fn lan_search(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<SearchQuery>,
) -> impl IntoResponse {
    let offset = params.offset.unwrap_or(0);
    let limit = params.limit.unwrap_or(80).min(500);
    let mut v = crate::ipc::search(&state, params.q, offset, limit).await;
    if let Some(obj) = v.as_object_mut() {
        if let Some(results) = obj.get_mut("results").and_then(|r| r.as_array_mut()) {
            let mut kept = Vec::new();
            for item in results.iter() {
                let p = item.get("path").and_then(|x| x.as_str()).unwrap_or("");
                if matches!(lan_ws_of_ref(&state, p).await, Some(ws) if state.app.lan.is_ws_allowed(&ws).await) {
                    kept.push(item.clone());
                }
            }
            let kept_len = kept.len();
            obj.insert("results".into(), serde_json::Value::Array(kept));
            obj.insert("total".into(), serde_json::json!(kept_len));
        }
    }
    crate::ipc::ok_response(v)
}

/// GET /source/*path（访客版：文档内嵌图片/媒体资产）
///
/// 与桌面端 serve_source 的关键差别（安全收紧）：
///   ① 只认 `ws_<id>/<相对路径>` 一种格式 —— 桌面端「裸文件名跨全部工作区模糊扫描」
///     会把未共享工作区里的同名图片泄漏给访客，访客版一律 404；
///   ② 不查 data_root 全局资产（访客没有全局资产上下文）；
///   ③ 工作区必须在共享白名单内（空 = 全部），否则 404；
///   ④ 相对路径额外拒绝 `:` `\\` 与前导 `/`（Windows 下 PathBuf::join 遇绝对路径
///     或盘符会整体替换前缀，直接逃出工作区目录）。
async fn lan_serve_source(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
) -> Response {
    if path.contains("..") {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let segments: Vec<&str> = path.splitn(2, '/').collect();
    let valid = segments.len() == 2
        && segments[0].starts_with("ws_")
        && !segments[1].is_empty()
        && !segments[1].contains("..")
        && !segments[1].contains(':')
        && !segments[1].contains('\\')
        && !segments[1].starts_with('/');
    if !valid {
        return StatusCode::NOT_FOUND.into_response();
    }
    let ws_id = segments[0];
    if !state.app.lan.is_ws_allowed(ws_id).await {
        return StatusCode::NOT_FOUND.into_response();
    }
    let workspaces = state.app.get_workspaces().await;
    let Some(ws) = workspaces.iter().find(|w| w.id == ws_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let relative = segments[1];
    let root = std::path::PathBuf::from(&ws.root);
    // 候选与桌面端一致：<root>/source/<rel>（现布局）、<root>/<rel>（最老布局）
    for candidate in [root.join("source").join(relative), root.join(relative)] {
        if candidate.is_file() {
            return serve_file(candidate);
        }
    }
    StatusCode::NOT_FOUND.into_response()
}

/// POST /api/save（访客版：工作区白名单校验）
async fn lan_save(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SaveDocRequest>,
) -> Response {
    if let Err(resp) = lan_ws_gate(&state, &state.app.lan, &req.path).await {
        return resp;
    }
    crate::ipc::save_doc(&state, req.path, req.content, req.base_hash, req.origin, req.encoding)
        .await
        .map(|v| (StatusCode::OK, Json(v)).into_response())
        .unwrap_or_else(|msg| json_err(StatusCode::BAD_REQUEST, msg))
}

/// POST /api/create-doc（访客版：工作区白名单校验）
async fn lan_create_doc(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CreateDocRequest>,
) -> impl IntoResponse {
    if let Err(resp) = lan_ws_gate(&state, &state.app.lan, &req.parent).await {
        return resp.into_response();
    }
    crate::ipc::to_response(crate::ipc::create_document(&state, req.parent, req.name).await)
        .into_response()
}

/// POST /api/create-folder（访客版：工作区白名单校验）
async fn lan_create_folder(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CreateFolderRequest>,
) -> impl IntoResponse {
    if let Err(resp) = lan_ws_gate(&state, &state.app.lan, &req.parent).await {
        return resp.into_response();
    }
    crate::ipc::to_response(crate::ipc::create_folder(&state, req.parent, req.name).await)
        .into_response()
}

/// 访客图片体量上限：32MB（桌面端 /api/asset 为 50MB；访客通道收紧）
const LAN_ASSET_MAX_BYTES: usize = 32 * 1024 * 1024;

/// POST /api/lan/asset（访客粘贴图片 → 落盘到共享工作区的 source/ 目录）
///
/// 复用主通道 upload_asset（同名去重、文件名净化、markdown 片段生成完全一致），
/// 只在入口收紧三条：
///   ① 工作区归属必须在共享白名单内（未指定则落默认工作区，同样校验）；
///   ② 只接受图片扩展名 —— 访客不能借这个端点往工作区写任意文件；
///   ③ 只读共享时由 lan_guard 直接 403（本端点登记在 LAN_WRITE_ROUTES）。
/// 返回平铺 JSON（upload_asset 原样）：{ok, path:"source/xxx.png", markdown:"![](…)"}。
async fn lan_upload_asset(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<UploadAssetRequest>,
) -> Response {
    let ws_id = match req.workspace_id.as_deref().filter(|s| !s.is_empty()) {
        Some(id) => id.to_string(),
        None => state.app.get_default_workspace_id().await,
    };
    if ws_id.is_empty() || !state.app.lan.is_ws_allowed(&ws_id).await {
        return json_err(StatusCode::NOT_FOUND, "not found".to_string());
    }
    // 扩展名闸门：name 缺失时退回 dataUrl 的 mime 推断（粘贴截图常带 image/png）
    let ext = req
        .name
        .as_deref()
        .and_then(|n| std::path::Path::new(n).extension().and_then(|e| e.to_str()))
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| match req.data_url.as_deref().unwrap_or("") {
            u if u.starts_with("data:image/png") => "png".to_string(),
            u if u.starts_with("data:image/jpeg") => "jpg".to_string(),
            u if u.starts_with("data:image/gif") => "gif".to_string(),
            u if u.starts_with("data:image/webp") => "webp".to_string(),
            u if u.starts_with("data:image/bmp") => "bmp".to_string(),
            u if u.starts_with("data:image/svg") => "svg".to_string(),
            _ => String::new(),
        });
    const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif"];
    if !IMAGE_EXT.contains(&ext.as_str()) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "仅支持图片文件（png/jpg/gif/webp/bmp/svg）".to_string(),
        );
    }
    // 未显式给 name 时补一个干净文件名，避免 upload_asset 落成 asset.bin
    let mut req = req;
    if req.name.as_deref().map_or(true, |n| n.trim().is_empty()) {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        req.name = Some(format!("paste_{}.{}", ms, ext));
    }
    let gated = UploadAssetRequest { workspace_id: Some(ws_id), ..req };
    upload_asset(State(state), Json(gated)).await.into_response()
}

#[derive(Deserialize)]
struct LanDeleteAssetRequest {
    /// 文档里的相对引用（source/xxx.png）或 /source/ws_xxx/xxx.png 形态
    path: String,
    /// 工作区归属；path 未带 ws_ 前缀时必须提供
    #[serde(rename = "workspaceId", default)]
    workspace_id: Option<String>,
}

/// POST /api/lan/asset-delete（访客预览区删除图片/视频：清理磁盘文件，引用由前端移除）
///
/// 与桌面端 /api/asset/delete 对齐，但入口收紧三条：
///   ① 只删媒体文件（图片+视频扩展名白名单），不能借端点删任意文件；
///   ② 文件必须落在共享白名单工作区内（path 带 ws_ 前缀或显式 workspaceId）；
///   ③ 只读共享时由 lan_guard 直接 403（本端点登记在 LAN_WRITE_ROUTES）。
async fn lan_delete_asset(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<LanDeleteAssetRequest>,
) -> Response {
    let raw = req.path.replace('\\', "/");
    let raw = raw.trim_start_matches('/').to_string();
    // 形态一：/source/ws_<id>/<rel> —— 工作区在 path 里
    // 形态二：source/<rel> —— 工作区必须由 workspaceId 显式给出
    let (ws_id, rel) = if let Some(rest) = raw.strip_prefix("source/") {
        let seg: Vec<&str> = rest.splitn(2, '/').collect();
        if seg.len() == 2 && seg[0].starts_with("ws_") && !seg[1].is_empty() {
            (seg[0].to_string(), seg[1].to_string())
        } else if seg.len() == 1 && !seg[0].is_empty() {
            match req.workspace_id.as_deref().filter(|s| !s.is_empty()) {
                Some(id) => (id.to_string(), seg[0].to_string()),
                None => return json_err(StatusCode::BAD_REQUEST, "缺少工作区归属".to_string()),
            }
        } else {
            return json_err(StatusCode::BAD_REQUEST, "路径格式不合法".to_string());
        }
    } else {
        return json_err(StatusCode::BAD_REQUEST, "路径格式不合法".to_string());
    };
    if rel.contains("..") || rel.contains(':') || rel.contains('\\') || rel.starts_with('/') {
        return json_err(StatusCode::FORBIDDEN, "Forbidden".to_string());
    }
    if ws_id.is_empty() || !state.app.lan.is_ws_allowed(&ws_id).await {
        return json_err(StatusCode::NOT_FOUND, "not found".to_string());
    }
    // 媒体扩展名白名单：与上传闸门（图片）+ 常见录屏格式（视频）对齐
    let ext = std::path::Path::new(&rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    const MEDIA_EXT: &[&str] = &[
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif",
        "mp4", "webm", "mov", "m4v", "mkv",
    ];
    if !MEDIA_EXT.contains(&ext.as_str()) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "仅支持删除图片/视频文件".to_string(),
        );
    }
    let workspaces = state.app.get_workspaces().await;
    let Some(ws) = workspaces.iter().find(|w| w.id == ws_id) else {
        return json_err(StatusCode::NOT_FOUND, "not found".to_string());
    };
    let root = std::path::PathBuf::from(&ws.root);
    // 候选与读取端点 lan_serve_source 一致：<root>/source/<rel>（现布局）、<root>/<rel>（最老布局）
    let mut removed = false;
    for candidate in [root.join("source").join(&rel), root.join(&rel)] {
        if candidate.is_file() {
            if std::fs::remove_file(&candidate).is_ok() {
                removed = true;
            }
            break;
        }
    }
    log::info!("[lan-asset-delete] ws={} rel={} removed={}", ws_id, rel, removed);
    raw_json(serde_json::json!({ "ok": true, "removed": removed }))
}

#[derive(Deserialize)]
struct LanSharedWsRequest {
    /// 空数组 = 共享全部
    #[serde(default)]
    ids: Vec<String>,
}

/// POST /api/lan/workspaces（仅回环主通道：设置共享工作区白名单，空 = 全部）
async fn lan_set_workspaces(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<LanSharedWsRequest>,
) -> Response {
    json_ok(state.app.lan.set_workspaces(req.ids).await)
}

#[derive(Deserialize)]
struct LanEnableRequest {
    #[serde(rename = "readOnly", default)]
    read_only: Option<bool>,
}

/// POST /api/lan/enable（仅回环主通道）
async fn lan_enable(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<LanEnableRequest>,
) -> Response {
    match state
        .app
        .lan
        .clone()
        .enable(state.clone(), req.read_only.unwrap_or(false))
        .await
    {
        Ok(v) => json_ok(v),
        Err(m) => json_err(StatusCode::INTERNAL_SERVER_ERROR, m),
    }
}

/// POST /api/lan/disable（仅回环主通道）
async fn lan_disable(State(state): State<Arc<ServerState>>) -> Response {
    json_ok(state.app.lan.disable().await)
}

#[derive(Deserialize)]
struct LanModeRequest {
    #[serde(rename = "readOnly", default)]
    read_only: Option<bool>,
}

/// POST /api/lan/mode（仅回环主通道：运行中切换只读/可编辑）
async fn lan_mode(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<LanModeRequest>,
) -> Response {
    json_ok(state.app.lan.set_mode(req.read_only.unwrap_or(false)).await)
}

/// POST /api/lan/regenerate-pin（仅回环主通道：换 PIN 同时失效全部访客 token）
async fn lan_regenerate_pin(State(state): State<Arc<ServerState>>) -> Response {
    json_ok(state.app.lan.regenerate_pin().await)
}

/// GET /api/lan/status（仅回环主通道：开关/模式/PIN/端口/局域网 IP/访客数）
async fn lan_status(State(state): State<Arc<ServerState>>) -> impl IntoResponse {
    json_ok(state.app.lan.status().await)
}

/// 访客通道路由（lan.rs start_listener 调用；只挂白名单内的 handler）。
/// 注意：写端点（save/create-doc/create-folder）也挂载，由 lan_guard 按模式放行/403。
pub fn build_lan_router(
    state: Arc<ServerState>,
    lan: Arc<crate::lan::LanShareState>,
) -> Router {
    let public_root = lan.public_root.clone();
    Router::new()
        // 配对（唯一免 token 端点）
        .route("/api/lan/verify", post(lan_verify))
        // 已配对会话态
        .route("/api/lan/state", get(lan_guest_state))
        // 读类（lan_* 包装版：按共享工作区白名单过滤，白名单外一律 404）
        .route("/api/workspaces", get(lan_get_workspaces))
        .route("/api/tree", get(lan_get_tree))
        .route("/api/doc", get(lan_get_doc))
        .route("/api/doc-check", get(lan_check_doc))
        .route("/api/search", get(lan_search))
        // 图片/媒体资产（访客版：仅 ws_ 前缀格式 + 共享白名单闸门，不跨工作区模糊扫描）
        .route("/source/*path", get(lan_serve_source))
        // 写类（只读模式由 lan_guard 403；工作区白名单由 lan_* 校验）
        .route("/api/save", post(lan_save))
        .route("/api/create-doc", post(lan_create_doc))
        .route("/api/create-folder", post(lan_create_folder))
        // 访客粘贴图片 → 共享工作区 source/（只读模式下 lan_guard 403）
        .route(
            "/api/lan/asset",
            post(lan_upload_asset).layer(DefaultBodyLimit::max(LAN_ASSET_MAX_BYTES)),
        )
        // 访客删除图片/视频（预览区 × 按钮；只读模式下 lan_guard 403）
        .route("/api/lan/asset-delete", post(lan_delete_asset))
        // 静态白名单 + 访客页
        .fallback(get(move |req| lan_fallback(public_root.clone(), req)))
        .layer(axum::middleware::from_fn_with_state(lan, lan_guard))
        .with_state(state)
}

// ── 路由构建 ──────────────────────────────────────────────

pub fn build_native_router(state: Arc<ServerState>) -> Router {
    Router::new()
        // 健康检查
        .route("/api/health", get(health))
        .route("/api/knowledge/health", get(knowledge_health))
        // 版本信息
        .route("/api/version", get(get_version))
        // 系统路径
        .route("/api/system-paths", get(get_system_paths))
        // 工作区
        // （/api/workspaces 与下面两个 /api/files 只读端点额外挂 cloud_read_cors：
        //   仅放行云端工作台域名，供「一键推送到云端」读取本机内容；写端点一律不挂。）
        .route(
            "/api/workspaces",
            get(get_workspaces).layer(axum::middleware::from_fn(cloud_read_cors)),
        )
        .route("/api/workspaces/add", post(add_workspace))
        .route("/api/workspaces/remove", post(remove_workspace))
        .route("/api/workspaces/rename", post(rename_workspace))
        .route("/api/workspaces/set-default", post(set_default_workspace))
        .route("/api/workspaces/show", post(show_workspace))
        .route("/api/workspaces/set-md-only", post(set_md_only))
        // 文件树
        .route("/api/tree", get(get_tree))
        // 文件 CRUD
        .route(
            "/api/files",
            get(list_files).layer(axum::middleware::from_fn(cloud_read_cors)),
        )
        .route(
            "/api/files/*path",
            get(read_file).layer(axum::middleware::from_fn(cloud_read_cors)),
        )
        .route("/api/files", post(save_file))
        .route("/api/files/*path", delete(delete_file))
        // 文档
        .route("/api/doc", get(get_doc))
        .route("/api/doc-check", get(check_doc))
        .route("/api/save", post(save_doc))
        .route("/api/delete", post(delete_docs))
        .route("/api/create-folder", post(create_folder))
        .route("/api/create-doc", post(create_document))
        // 搜索
        .route("/api/search", get(search))
        // 知识图谱
        .route("/api/graph", get(get_graph))
        // 缓存刷新
        .route("/api/refresh-cache", post(refresh_cache))
        // 文件操作
        .route("/api/move", post(move_entry))
        .route("/api/copy", post(copy_entry))
        .route("/api/rename", post(rename_entry))
        // Frontmatter
        .route("/api/frontmatter", get(get_frontmatter))
        .route("/api/frontmatter/preview", post(preview_frontmatter))
        .route("/api/frontmatter/apply", post(apply_frontmatter))
        // 系统操作
        .route("/api/open-folder", post(open_folder))
        .route("/api/open-url", post(open_url))
        .route("/api/browse-folder", post(browse_folder))
        // 渲染自愈：强制 WebView2 重新合成一帧（修复合成层丢失导致的白屏）
        .route("/api/window/nudge", post(window_nudge))
        // 低显存模式：切 ICoreWebView2_19::MemoryUsageTargetLevel（LOW/NORMAL）
        .route("/api/memory/target", post(memory_target))
        // AI 智能功能
        .route("/api/ai/status", get(ai_status))
        .route("/api/ai/test", post(ai_test))
        .route("/api/ai/config", post(ai_config))
        .route("/api/ai/reindex", post(ai_reindex))
        .route("/api/ai/query", post(ai_query))
        .route("/api/ai/transform", post(ai_transform))
        // 资源管理
        .route("/api/asset", post(upload_asset).layer(DefaultBodyLimit::max(50 * 1024 * 1024)))
        .route("/api/asset/delete", post(delete_asset))
        // 资源文件服务
        // `/source/*path` 额外挂 cloud_read_cors：云端工作台「一键推送」要把笔记里引用的
        // 本机截图一并传上云，而它只能通过跨源读本机服务拿字节（/api/files 只回文本索引）。
        // 与另外两个只读端点同一条安全边界：仅 GET、仅本站域名、本机服务仍只绑 127.0.0.1。
        .route(
            "/source/*path",
            get(serve_source).layer(axum::middleware::from_fn(cloud_read_cors)),
        )
        .route("/ws-asset/:ws_id/*relative", get(serve_ws_asset))
        // Import/Export
        .route("/api/import", post(import_document).layer(DefaultBodyLimit::max(50 * 1024 * 1024)))
        .route("/api/export", post(export_document))
        // 原生对话框导出（External URL 模式下替代 Tauri IPC）
        .route("/api/export/save-as", post(export_save_as_http).layer(DefaultBodyLimit::max(200 * 1024 * 1024)))
        .route("/api/export/save-images", post(save_images_http).layer(DefaultBodyLimit::max(500 * 1024 * 1024)))
        .route("/api/export/open-file", post(export_open_file_http))
        .route("/api/export/reveal-folder", post(export_reveal_in_folder_http))
        // 语义标签
        .route("/api/semantic-tags", post(semantic_tags))
        // Markdown 规范化
        .route("/api/normalize-md", post(normalize_md))
        // Agent 策略
        .route("/api/agent/policy", get(get_agent_policy))
        .route("/api/agent/policy/create", post(create_agent_policy))
        // 局域网共享管理（仅回环主通道；访客通道另有独立白名单路由）
        .route("/api/lan/status", get(lan_status))
        .route("/api/lan/enable", post(lan_enable))
        .route("/api/lan/disable", post(lan_disable))
        .route("/api/lan/mode", post(lan_mode))
        .route("/api/lan/regenerate-pin", post(lan_regenerate_pin))
        .route("/api/lan/workspaces", post(lan_set_workspaces))
        // 更新检查
        .route("/api/update/check", post(check_update))
        // 视频上传（base64 编码后体积膨胀 ~33%，100MB 原始视频 ≈ 133MB payload）
        .route("/api/upload-video", post(upload_video).layer(DefaultBodyLimit::max(200 * 1024 * 1024)))
        // 工作区粘贴
        .route("/api/workspaces/paste", post(paste_workspace))
        // 目录浏览
        .route("/api/browse-directory", get(browse_directory_roots))
        .route("/api/browse-directory", post(browse_directory))
        // Agent 操作
        .route("/api/agent/action/preview", post(agent_action_preview))
        .route("/api/agent/action/apply", post(agent_action_apply))
        // 授权管理
        .route("/api/license/status", get(license_status))
        .route("/api/license/check", get(license_check))
        .route("/api/license/activate", post(license_activate))
        .route("/api/license/deactivate", post(license_deactivate))
        // 截图触发（HTTP 模式下替代 Tauri IPC，前端通过 fetch 调用）
        .route("/api/screenshot/trigger", post(screenshot_trigger))
        // 截图背景图：GET 返回 PNG 二进制（最可靠方案，不依赖 IPC）
        .route("/api/screenshot/bg", get(screenshot_bg_http))
        // 录屏背景帧（前端 init 时 fetch：404 = 预创建自检不发 ready；有数据 = 真实触发流程）
        .route("/api/recorder/bg", get(recorder_bg_http))
        // 截图版本号：前端轮询检测是否有新截图
        .route("/api/screenshot/version", get(screenshot_version_http))
        // 截图心跳：前端每 2 秒发送，后端检测卡死
        .route("/api/screenshot/heartbeat", post(screenshot_heartbeat_http))
        // 截图窗口就绪信号（HTTP：前端图片加载完成后通知后端 show 窗口）
        .route("/api/screenshot/ready", post(screenshot_ready_http))
        // 截图窗口关闭信号
        .route("/api/screenshot/close", post(screenshot_close_http))
        // 截图结果保存/复制（IPC 降级方案，前端 IPC 失败时走 HTTP）
        .route("/api/screenshot/result", post(screenshot_result_http).layer(DefaultBodyLimit::max(10 * 1024 * 1024)))
        // 截图 OCR 文字识别（调用 Windows.Media.Ocr）
        .route("/api/screenshot/ocr", post(screenshot_ocr).layer(DefaultBodyLimit::max(10 * 1024 * 1024)))
        // 录屏窗口就绪信号（录屏窗口唯一的显示出口）
        .route("/api/recorder/ready", post(recorder_ready_http))
        // 录屏窗口关闭信号（独立于截图窗口：关闭 recorder 窗口 + 停止原生录屏 + 释放锁）
        .route("/api/recorder/close", post(recorder_close_http))
        // 录屏结果保存（IPC 降级方案，前端 IPC 失败时走 HTTP）
        .route("/api/recorder/result", post(recorder_result_http).layer(DefaultBodyLimit::max(50 * 1024 * 1024)))
        // 安全防护
        .route("/api/security/check", get(security_check))
        .with_state(state)
}

// ── Handler 实现 ──────────────────────────────────────────

/// GET /api/health
async fn health() -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::health().await)
}

#[derive(Deserialize)]
struct KnowledgeHealthQuery {
    days: Option<u32>,
}

/// GET /api/knowledge/health?days=N
/// days = 温习周期（天），缺省 30；后端会夹到 1..365
async fn knowledge_health(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<KnowledgeHealthQuery>,
) -> impl IntoResponse {
    let days = params.days.unwrap_or(30);
    crate::ipc::ok_response(crate::ipc::knowledge_health(&state, days).await)
}

/// GET /api/version
/// ?refresh=1 → 强制从远程服务器拉取最新版本信息（用于升级检查）
/// 默认 → 读本地 version.json（不存在则 fallback 到 CARGO_PKG_VERSION），启动加载很快
#[derive(Deserialize)]
struct VersionQuery {
    #[serde(default)]
    refresh: String,
}

#[derive(Deserialize)]
struct TreeQuery {
    /// refresh=1 / refresh=true 时，返回前强制 refresh_cache() 全量扫描磁盘
    /// —— 修复：前端 bootstrap(true) / refreshTreeThrottled / 手动刷新按钮 调 /api/tree?refresh=1
    ///        但原 get_tree 没有 Query 参数，refresh=1 被完全忽略，后端只读 cache 不重读磁盘，
    ///        导致外部写入新文件/软件内新建文档后树不显示。
    #[serde(default)]
    refresh: String,
}

async fn get_version(query: Query<VersionQuery>) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::get_version(&query.refresh).await)
}

// ── 远程版本拉取 + 版本比较 ──────────────────────────────────

const REMOTE_VERSION_URL: &str = "https://mytemple.fshby.cc/version.json";

/// 拉取远程 version.json
async fn fetch_remote_version() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| format!("HTTP client: {}", e))?;
    let resp = client
        .get(REMOTE_VERSION_URL)
        .send()
        .await
        .map_err(|e| format!("请求失败: {}", e))?;
    let text = resp.text().await.map_err(|e| format!("读取失败: {}", e))?;
    serde_json::from_str(&text).map_err(|e| format!("解析失败: {}", e))
}

/// 比较 a 和 b 两个语义化版本字符串（如 "1.8.93"）
/// 返回 Ordering::Greater 表示 a > b
fn cmp_versions(a: &str, b: &str) -> std::cmp::Ordering {
    fn parse(v: &str) -> Vec<u64> {
        v.split('.')
            .map(|s| s.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let mut pa = parse(a);
    let mut pb = parse(b);
    let n = pa.len().max(pb.len());
    pa.resize(n, 0);
    pb.resize(n, 0);
    pa.cmp(&pb)
}

/// GET /api/system-paths
async fn get_system_paths() -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::get_system_paths().await)
}

// ── 工作区 ───────────────────────────────────────────────

/// GET /api/workspaces
async fn get_workspaces(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::get_workspaces(&state).await)
}

#[derive(Deserialize)]
struct AddWorkspaceRequest {
    path: String,
    name: Option<String>,
}

async fn add_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AddWorkspaceRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::add_workspace(&state, req.path, req.name).await)
}

#[derive(Deserialize)]
struct RemoveWorkspaceRequest {
    id: String,
}

async fn remove_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<RemoveWorkspaceRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::remove_workspace(&state, req.id).await)
}

#[derive(Deserialize)]
struct RenameWorkspaceRequest {
    id: String,
    name: String,
}

async fn rename_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<RenameWorkspaceRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::rename_workspace(&state, req.id, req.name).await)
}

#[derive(Deserialize)]
struct SetDefaultRequest {
    id: String,
}

async fn set_default_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SetDefaultRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::set_default_workspace(&state, req.id).await)
}

#[derive(Deserialize)]
struct ShowWorkspaceRequest {
    id: String,
    visible: Option<bool>,
}

async fn show_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<ShowWorkspaceRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::show_workspace(&state, req.id, req.visible).await)
}

#[derive(Deserialize)]
struct SetMdOnlyRequest {
    id: String,
    #[serde(rename = "mdOnly")]
    md_only: Option<bool>,
}

async fn set_md_only(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SetMdOnlyRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::set_md_only(&state, req.id, req.md_only).await)
}

// ── 文件树 ───────────────────────────────────────────────

async fn get_tree(
    State(state): State<Arc<ServerState>>,
    Query(query): Query<TreeQuery>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::get_tree(&state, query.refresh).await)
}

// ── 文件 CRUD ────────────────────────────────────────────

async fn list_files(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::list_files(&state).await)
}

async fn read_file(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::read_file(&state, path).await,
        StatusCode::NOT_FOUND,
    )
}

#[derive(Deserialize)]
struct SaveFileRequest {
    path: String,
    content: String,
    /// 写入来源标记：`"ai"` 表示由 AI 生成内容后写入，需先过工作区规则校验。
    /// 缺省（人类编辑、导入等）不触发任何校验，行为与既有版本完全一致。
    #[serde(default)]
    origin: Option<String>,
}

async fn save_file(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SaveFileRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::save_file_raw(&state, req.path, req.content, req.origin).await)
}

async fn delete_file(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::delete_file(&state, path).await,
        StatusCode::NOT_FOUND,
    )
}

// ── 文档 API ─────────────────────────────────────────────

#[derive(Deserialize)]
struct DocQuery {
    path: String,
    #[serde(default)]
    force: Option<String>,
}

async fn get_doc(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<DocQuery>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::get_doc(&state, params.path, params.force).await,
        StatusCode::NOT_FOUND,
    )
}

/// Issue 2: 轻量级文件修改检查——返回磁盘文件当前 sha256 + modified 毫秒。
async fn check_doc(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<DocQuery>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::check_doc(&state, params.path).await,
        StatusCode::NOT_FOUND,
    )
}

#[derive(Deserialize)]
struct SaveDocRequest {
    path: String,
    content: String,
    #[serde(rename = "baseHash", default)]
    base_hash: Option<String>,
    /// 写入来源标记；`"ai"` = AI 生成内容写入，先过工作区规则（.mytemple/AGENTS.md）。
    #[serde(default)]
    origin: Option<String>,
    /// 落盘编码（编码转换功能）：utf-8 / utf-8-bom / gbk(ansi) / gb18030 / big5 /
    /// shift_jis / euc-kr / windows-1252 / utf-16le(-bom) / utf-16be(-bom)。缺省 = UTF-8。
    #[serde(rename = "encoding", default)]
    encoding: Option<String>,
}

async fn save_doc(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SaveDocRequest>,
) -> impl IntoResponse {
    // ipc::save_doc 内部处理 __CONFLICT__: 前缀 → 返回 {ok:false,conflict:true,...}（200）
    // 其它错误仍按约定转为 BAD_REQUEST
    match crate::ipc::save_doc(&state, req.path, req.content, req.base_hash, req.origin, req.encoding).await {
        Ok(v) => (StatusCode::OK, Json(v)).into_response(),
        Err(msg) => json_err(StatusCode::BAD_REQUEST, msg),
    }
}

#[derive(Deserialize)]
struct DeleteDocRequest {
    path: serde_json::Value,
}

async fn delete_docs(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<DeleteDocRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::delete_docs(&state, req.path).await,
        StatusCode::PARTIAL_CONTENT,
    )
}

#[derive(Deserialize)]
struct CreateFolderRequest {
    parent: String,
    name: String,
}

async fn create_folder(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CreateFolderRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::create_folder(&state, req.parent, req.name).await)
}

#[derive(Deserialize)]
struct CreateDocRequest {
    parent: String,
    name: String,
}

async fn create_document(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CreateDocRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::create_document(&state, req.parent, req.name).await)
}

// ── 搜索 ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    offset: Option<usize>,
    limit: Option<usize>,
}

async fn search(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<SearchQuery>,
) -> impl IntoResponse {
    let offset = params.offset.unwrap_or(0);
    let limit = params.limit.unwrap_or(80).min(500);
    crate::ipc::ok_response(crate::ipc::search(&state, params.q, offset, limit).await)
}

// ── 知识图谱 ─────────────────────────────────────────────

async fn get_graph(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::get_graph(&state).await)
}

// ── 缓存刷新 ─────────────────────────────────────────────

async fn refresh_cache(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::refresh_cache(&state).await,
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

// ── 文件操作 ─────────────────────────────────────────────

#[derive(Deserialize)]
struct MoveRequest {
    source: String,
    #[serde(rename = "targetFolder")]
    target_folder: String,
}

async fn move_entry(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<MoveRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::move_entry(&state, req.source, req.target_folder).await)
}

#[derive(Deserialize)]
struct CopyRequest {
    source: String,
    #[serde(rename = "targetFolder")]
    target_folder: String,
}

async fn copy_entry(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CopyRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::copy_entry(&state, req.source, req.target_folder).await)
}

#[derive(Deserialize)]
struct RenameRequest {
    path: String,
    #[serde(rename = "newName")]
    new_name: String,
}

async fn rename_entry(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<RenameRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::rename_entry(&state, req.path, req.new_name).await)
}

// ── Frontmatter ──────────────────────────────────────────

#[derive(Deserialize)]
struct FrontmatterQuery {
    path: String,
}

async fn get_frontmatter(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<FrontmatterQuery>,
) -> impl IntoResponse {
    crate::ipc::to_response_err(
        crate::ipc::get_frontmatter(&state, params.path).await,
        StatusCode::NOT_FOUND,
    )
}

#[derive(Deserialize)]
struct FrontmatterPreviewRequest {
    path: String,
    metadata: Option<serde_json::Value>,
}

async fn preview_frontmatter(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<FrontmatterPreviewRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::preview_frontmatter(&state, req.path, req.metadata).await)
}

#[derive(Deserialize)]
struct FrontmatterApplyRequest {
    path: String,
    metadata: Option<serde_json::Value>,
    #[serde(rename = "baseHash")]
    base_hash: String,
    confirmed: Option<bool>,
}

async fn apply_frontmatter(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<FrontmatterApplyRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::apply_frontmatter(&state, req.path, req.metadata, req.base_hash, req.confirmed).await)
}

// ── 系统操作 ─────────────────────────────────────────────

#[derive(Deserialize)]
struct OpenFolderRequest {
    path: String,
}

async fn open_folder(
    Json(req): Json<OpenFolderRequest>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::open_folder(req.path).await)
}

#[derive(Deserialize)]
struct OpenUrlRequest {
    url: String,
}

async fn open_url(
    Json(req): Json<OpenUrlRequest>,
) -> impl IntoResponse {
    crate::ipc::to_response(crate::ipc::open_url(req.url).await)
}

async fn browse_folder() -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::browse_folder().await)
}

/// 渲染自愈：强制 WebView2 重新合成一帧。
/// 修复合成层丢失（DOM 健康但窗口不绘制）导致的白屏；前端「显示修复」按钮调用。
/// 返回 { ok, nudged }：ok=false 表示 AppHandle 未初始化或主窗口不存在。
async fn window_nudge() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h,
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    let ok = crate::nudge_webview_composition(app_handle, true);
    json_ok(serde_json::json!({ "ok": ok, "nudged": ok }))
}

/// POST /api/memory/target  body {low: bool}
/// 低显存模式 → ICoreWebView2_19::MemoryUsageTargetLevel 切 LOW；
/// low=false 恢复 NORMAL（完整缓存，毛玻璃/阴影性能不受影响）。
/// applied=0 表示 WebView2 运行时版本过旧不支持该接口（前端静默忽略）。
async fn memory_target(
    Json(req): Json<serde_json::Value>,
) -> impl IntoResponse {
    let low = req.get("low").and_then(|v| v.as_bool()).unwrap_or(true);
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h,
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    let applied = crate::set_memory_usage_target(app_handle, low);
    json_ok(serde_json::json!({ "ok": true, "low": low, "applied": applied }))
}

// ── AI 智能功能 ──────────────────────────────────────────

/// GET /api/ai/status
async fn ai_status(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    let rag = &state.rag;
    // Try to load if not loaded
    let _ = rag.load();
    raw_json(rag.status())
}

/// POST /api/ai/test — 真实连接测试
/// 接受完整 config payload（与 /api/ai/config 相同），实测 Ollama /api/tags、/api/embed
/// 以及 DeepSeek chat，返回前端期望的结构化结果。
#[derive(Deserialize)]
#[serde(default)]
struct AiTestRequest {
    #[serde(rename = "baseUrl")]
    base_url: String,
    #[serde(rename = "embeddingModel")]
    embedding_model: String,
    #[serde(rename = "chatModel")]
    chat_model: String,
    #[serde(rename = "chatProvider")]
    chat_provider: String,
    #[serde(rename = "deepseekApiKey")]
    deepseek_api_key: String,
    #[serde(rename = "deepseekBaseUrl")]
    deepseek_base_url: String,
    #[serde(rename = "deepseekChatModel")]
    deepseek_chat_model: String,
}

impl Default for AiTestRequest {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            embedding_model: String::new(),
            chat_model: String::new(),
            chat_provider: "ollama".to_string(),
            deepseek_api_key: String::new(),
            deepseek_base_url: "https://api.deepseek.com".to_string(),
            deepseek_chat_model: "deepseek-chat".to_string(),
        }
    }
}

async fn ai_test(
    State(state): State<Arc<ServerState>>,
    Json(mut req): Json<AiTestRequest>,
) -> impl IntoResponse {
    let provider = req.chat_provider.trim().to_lowercase();
    // 前端 API Key 输入框为空（已配置密钥时不回显）时，使用已保存的密钥进行测试
    if req.deepseek_api_key.trim().is_empty() {
        let _ = state.rag.load();
        let saved = state.rag.settings.lock().unwrap().deepseek_api_key.clone();
        if !saved.trim().is_empty() {
            req.deepseek_api_key = saved;
        }
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build();
    let client = match client {
        Ok(c) => c,
        Err(e) => {
            return raw_json(serde_json::json!({
                "ok": false,
                "error": format!("HTTP 客户端创建失败: {}", e),
            }));
        }
    };

    let mut models: Vec<serde_json::Value> = Vec::new();
    let mut recommended_embedding: Option<String> = None;
    let mut embedding_check = serde_json::json!({ "ok": true });
    let mut chat_check = serde_json::json!({ "ok": true });
    let mut compat_embedding = serde_json::json!({});
    let mut compat_chat = serde_json::json!({});

    // ── Ollama 测试 ──
    if provider == "ollama" {
        let base = req.base_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            embedding_check = serde_json::json!({
                "ok": false,
                "error": "未配置 Ollama 服务地址（baseUrl）"
            });
            chat_check = serde_json::json!({
                "ok": false,
                "error": "未配置 Ollama 服务地址（baseUrl）"
            });
        } else {
            // 1) 列出 Ollama 所有模型
            let tags_url = format!("{}/api/tags", base);
            match client.get(&tags_url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(json) = resp.json::<serde_json::Value>().await {
                        if let Some(arr) = json.get("models").and_then(|v| v.as_array()) {
                            for m in arr {
                                let name = m.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                if !name.is_empty() {
                                    models.push(serde_json::json!({ "name": name }));
                                }
                            }
                        }
                    }
                }
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let err = resp.text().await.unwrap_or_default();
                    embedding_check = serde_json::json!({
                        "ok": false,
                        "error": format!("Ollama /api/tags HTTP {}: {}", code, err)
                    });
                    chat_check = embedding_check.clone();
                }
                Err(e) => {
                    let msg = format!("无法连接 Ollama ({}): {}", base, e);
                    embedding_check = serde_json::json!({ "ok": false, "error": msg });
                    chat_check = embedding_check.clone();
                }
            }

            // 2) 推荐 embedding 模型：优先选不含 chat 关键字的
            let emb_model_names: Vec<String> = models
                .iter()
                .filter_map(|m| m.get("name").and_then(|v| v.as_str()))
                .map(|s| s.to_string())
                .collect();
            let current_emb = req.embedding_model.trim();
            if !emb_model_names.is_empty() {
                // 如果当前配置的模型在列表中，推荐它
                if !current_emb.is_empty() && emb_model_names.iter().any(|n| n == current_emb) {
                    recommended_embedding = Some(current_emb.to_string());
                } else {
                    // 找第一个看起来像 embedding 的（不含 chat、llama、gemma、qwen2.5 等）
                    let emb_like = emb_model_names.iter().find(|n| {
                        let lower = n.to_lowercase();
                        lower.contains("embed")
                            || lower.contains("bge")
                            || lower.contains("e5-")
                            || lower.contains("jina")
                            || lower.contains("minilm")
                    });
                    if let Some(n) = emb_like {
                        recommended_embedding = Some(n.clone());
                    } else {
                        // 兜底：排除聊天类模型后的第一个
                        let chat_keywords = ["chat", "llama", "gemma", "qwen2", "mistral", "mixtral", "phi"];
                        let fallback = emb_model_names.iter().find(|n| {
                            let lower = n.to_lowercase();
                            !chat_keywords.iter().any(|kw| lower.contains(kw))
                        });
                        if let Some(n) = fallback {
                            recommended_embedding = Some(n.clone());
                        } else {
                            recommended_embedding = Some(emb_model_names[0].clone());
                        }
                    }
                }
            }

            // 3) 实测 embedding
            if !req.embedding_model.trim().is_empty() {
                let embed_url = format!("{}/api/embed", base);
                let body = serde_json::json!({
                    "model": req.embedding_model.trim(),
                    "input": "test"
                });
                match client.post(&embed_url).json(&body).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(json) = resp.json::<serde_json::Value>().await {
                            let dim = json
                                .get("embedding")
                                .and_then(|v| v.as_array())
                                .map(|a| a.len())
                                .or_else(|| {
                                    json.get("embeddings")
                                        .and_then(|v| v.as_array())
                                        .and_then(|arr| arr.first())
                                        .and_then(|v| v.as_array())
                                        .map(|a| a.len())
                                });
                            if let Some(d) = dim {
                                embedding_check = serde_json::json!({ "ok": true, "dimension": d });
                            } else {
                                embedding_check = serde_json::json!({
                                    "ok": false,
                                    "error": "Ollama /api/embed 返回缺少 embedding 字段"
                                });
                            }
                        } else {
                            embedding_check = serde_json::json!({
                                "ok": false,
                                "error": "Ollama /api/embed 返回非 JSON"
                            });
                        }
                    }
                    Ok(resp) => {
                        let code = resp.status().as_u16();
                        let err = resp.text().await.unwrap_or_default();
                        embedding_check = serde_json::json!({
                            "ok": false,
                            "error": format!("Embedding 模型测试失败 HTTP {}: {}", code, err)
                        });
                    }
                    Err(e) => {
                        embedding_check = serde_json::json!({
                            "ok": false,
                            "error": format!("Embedding 请求失败: {}", e)
                        });
                    }
                }
            }

            // 4) 实测 chat
            if !req.chat_model.trim().is_empty() {
                let chat_url = format!("{}/api/chat", base);
                let body = serde_json::json!({
                    "model": req.chat_model.trim(),
                    "messages": [{ "role": "user", "content": "hi" }],
                    "stream": false
                });
                match client.post(&chat_url).json(&body).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        chat_check = serde_json::json!({ "ok": true });
                    }
                    Ok(resp) => {
                        let code = resp.status().as_u16();
                        let err = resp.text().await.unwrap_or_default();
                        chat_check = serde_json::json!({
                            "ok": false,
                            "error": format!("Chat 模型测试失败 HTTP {}: {}", code, err)
                        });
                    }
                    Err(e) => {
                        chat_check = serde_json::json!({
                            "ok": false,
                            "error": format!("Chat 请求失败: {}", e)
                        });
                    }
                }
            }
        }
    }

    // ── DeepSeek 测试 ──
    if provider == "deepseek" {
        // embedding 跳过（DeepSeek 无向量模型）
        embedding_check = serde_json::json!({
            "ok": true,
            "note": "DeepSeek 不提供向量模型，语义索引仍使用本地 Ollama 向量模型"
        });

        let api_key = req.deepseek_api_key.trim();
        if api_key.is_empty() {
            chat_check = serde_json::json!({
                "ok": false,
                "error": "未配置 DeepSeek API Key"
            });
        } else {
            let deepseek_base = req.deepseek_base_url.trim().trim_end_matches('/').to_string();
            let deepseek_chat = req.deepseek_chat_model.trim().to_string();
            let chat_url = format!("{}/chat/completions", deepseek_base);
            let body = serde_json::json!({
                "model": if deepseek_chat.is_empty() { "deepseek-chat" } else { deepseek_chat.as_str() },
                "messages": [{ "role": "user", "content": "hi" }],
                "max_tokens": 5
            });
            match client
                .post(&chat_url)
                .header("Authorization", format!("Bearer {}", api_key))
                .json(&body)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    chat_check = serde_json::json!({ "ok": true });
                }
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let err = resp.text().await.unwrap_or_default();
                    chat_check = serde_json::json!({
                        "ok": false,
                        "error": format!("DeepSeek API HTTP {}: {}", code, err)
                    });
                }
                Err(e) => {
                    chat_check = serde_json::json!({
                        "ok": false,
                        "error": format!("DeepSeek 连接失败: {}", e)
                    });
                }
            }
        }
    }

    raw_json(serde_json::json!({
        "ok": true,
        "models": models,
        "recommendedEmbeddingModel": recommended_embedding,
        "embeddingCheck": embedding_check,
        "chatCheck": chat_check,
        "compatibility": serde_json::json!({
            "embedding": compat_embedding,
            "chat": compat_chat
        })
    }))
}

/// POST /api/ai/config
#[derive(Deserialize)]
struct AiConfigRequest {
    enabled: Option<bool>,
    #[serde(rename = "baseUrl")]
    base_url: Option<String>,
    #[serde(rename = "embeddingModel")]
    embedding_model: Option<String>,
    #[serde(rename = "chatModel")]
    chat_model: Option<String>,
    #[serde(rename = "chatProvider")]
    chat_provider: Option<String>,
    #[serde(rename = "deepseekApiKey")]
    deepseek_api_key: Option<String>,
    #[serde(rename = "deepseekBaseUrl")]
    deepseek_base_url: Option<String>,
    #[serde(rename = "deepseekChatModel")]
    deepseek_chat_model: Option<String>,
    #[serde(rename = "maxSources")]
    max_sources: Option<u32>,
    #[serde(rename = "retrievalMode")]
    retrieval_mode: Option<String>,
}

async fn ai_config(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AiConfigRequest>,
) -> impl IntoResponse {
    let rag = &state.rag;
    let _ = rag.load();

    {
        let mut settings = rag.settings.lock().unwrap();
        if let Some(v) = req.enabled { settings.enabled = v; }
        if let Some(v) = req.base_url { settings.base_url = v; }
        if let Some(v) = req.embedding_model { settings.embedding_model = v; }
        if let Some(v) = req.chat_model { settings.chat_model = v; }
        if let Some(v) = req.chat_provider { settings.chat_provider = v; }
        if let Some(v) = req.deepseek_api_key { settings.deepseek_api_key = v; }
        if let Some(v) = req.deepseek_base_url { settings.deepseek_base_url = v; }
        if let Some(v) = req.deepseek_chat_model { settings.deepseek_chat_model = v; }
        if let Some(v) = req.max_sources { settings.max_sources = v; }
        if let Some(v) = req.retrieval_mode { settings.retrieval_mode = v; }
    }

    // Save settings — 路径必须与 RagService::new 中的 settings_path 一致（data_root/ai-settings.json），
    // 不能使用 rag.root.join("..") 这种相对路径，升级/不同环境下可能指向不同位置。
    let settings = rag.settings.lock().unwrap();
    let settings_json = serde_json::to_string_pretty(&*settings).unwrap_or_default();
    drop(settings);

    let settings_path = rag.settings_path.clone();
    if let Some(parent) = settings_path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let _ = std::fs::write(&settings_path, settings_json);

    raw_json(rag.public_settings())
}

/// POST /api/ai/reindex
async fn ai_reindex(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    let rag = &state.rag;
    let _ = rag.load();

    // 并发安全：防止重复触发重建索引（用户快速点击或前端重试）
    {
        let (done, total) = *rag.progress.lock().unwrap();
        if total > 0 && done < total {
            return raw_json(serde_json::json!({
                "ok": false,
                "error": "索引重建正在进行中，请稍候",
                "progress": { "done": done, "total": total },
            }));
        }
    }
    let files = state.app.get_files().await;
    let total_files = files.len() as u32;
    *rag.progress.lock().unwrap() = (0, total_files);

    // Build index from files
    // 预分配：1 文件 ≈ 2~6 个 chunk（取 4 中值）；避免文件数 × 多轮 realloc
    let est_chunks = files.len().saturating_mul(4).max(64);
    let mut all_chunks: Vec<crate::rag::Chunk> = Vec::with_capacity(est_chunks);
    let mut manifest_docs = std::collections::HashMap::with_capacity(files.len().max(16));
    let mut skipped = 0u32;

    for file in &files {
        // FileEntry.content 采用懒加载（scan_workspace 时为 None），RAG 索引需要真实正文，
        // 通过 read_file_force 触发磁盘读取并回填缓存，确保 chunk_markdown 拿到非空内容。
        let entry = match state.app.read_file_force(&file.path).await {
            Ok(e) => e,
            Err(e) => {
                log::warn!("[ai_reindex] 读取文件失败，跳过: {} — {}", file.path, e);
                skipped += 1;
                continue;
            }
        };
        let content = entry.content.clone().unwrap_or_default();
        if content.trim().is_empty() {
            log::debug!("[ai_reindex] 文件内容为空，跳过: {}", file.path);
            skipped += 1;
            continue;
        }
        let indexed = crate::rag::IndexedFile {
            path: file.path.clone(),
            title: file.title.clone(),
            content,
            content_sha256: file.content_sha256.clone(),
            workspace_id: file.workspace_id.clone(),
        };
        let chunks = crate::rag::chunk_markdown(&indexed);
        // 收集 chunk_ids 时直接从 chunks 提取 id，避免额外的 iter().map().collect()
        let chunk_ids: Vec<String> = chunks.iter().map(|c| c.id.clone()).collect();
        manifest_docs.insert(file.path.clone(), crate::rag::DocManifest {
            signature: file.content_sha256.clone(),
            chunk_ids,
        });
        all_chunks.extend(chunks);
        // 更新进度
        let done = {
            let mut p = rag.progress.lock().unwrap();
            p.0 += 1;
            p.0
        };
        if done % 10 == 0 {
            log::info!("[ai_reindex] 进度: {}/{}", done, total_files);
        }
    }

    // chunk_count 必须在分块数组仍完整时先算好（下方写盘与 Manifest 都要用）
    let chunk_count = all_chunks.len();
    // 更新进度为完成
    *rag.progress.lock().unwrap() = (total_files, total_files);

    // Build manifest
    // ⚠️ chunk_count 必须用局部变量：all_chunks 在下方写盘后才被 move 进 rag.chunks。
    // 此前这里写的是 all_chunks.len()，而 std::mem::take 已把它清空 → manifest.chunk_count
    // 恒为 0、chunks.ndjson 写出空文件（v2.1.1 起「重建索引」落盘的一直是空索引）。
    let manifest = crate::rag::Manifest {
        schema_version: crate::rag::SCHEMA_VERSION,
        knowledge_version: format!("k{}", Utc::now().timestamp_millis()),
        embedding_model: String::new(),
        requested_embedding_model: String::new(),
        dimension: 0,
        chunk_count,
        vector_count: 0,
        indexed_at: Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
        documents: manifest_docs,
    };

    {
        let mut m = rag.manifest.lock().unwrap();
        *m = manifest.clone();
    }

    // Save chunks — 流式写避免把全部 JSON 再拼一份大 String 放堆上
    // （万 chunk 量级下 chunks_json 可达几十 MB，流式写直接 reduce 到文件 fd buffer）
    if let Some(parent) = rag.chunks_path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    {
        use std::io::Write;
        match std::fs::File::create(&rag.chunks_path) {
            Ok(mut f) => {
                // 8 MiB 缓冲：比默认 BufWriter 8 KiB 大 1024×，对几万行 NDJSON 约少 1000× syscall
                let mut buf = std::io::BufWriter::with_capacity(8 * 1024 * 1024, &mut f);
                let mut first = true;
                for c in &all_chunks {
                    if !first { let _ = buf.write_all(b"\n"); }
                    first = false;
                    if let Ok(line) = serde_json::to_string(c) {
                        let _ = buf.write_all(line.as_bytes());
                    }
                }
                let _ = buf.flush();
            }
            Err(e) => log::warn!("[ai_reindex] 创建 chunks.ndjson 失败: {}", e),
        }
    }

    // Save manifest
    let _ = std::fs::write(&rag.manifest_path, serde_json::to_string_pretty(&manifest).unwrap_or_default());

    // 移交索引到内存（必须放在写盘之后：上面的 chunks.ndjson 循环还要遍历 all_chunks）。
    // 直接 move，不 clone（万级 chunk 时省几十 MB 堆拷贝）。
    {
        let mut chunks_ref = rag.chunks.lock().unwrap();
        *chunks_ref = all_chunks;
    }
    raw_json(serde_json::json!({
        "ok": true,
        "chunkCount": chunk_count,
        "documentCount": manifest.documents.len(),
        "skipped": skipped,
        "totalFiles": total_files,
        "mode": "keyword",
        "note": "Vector indexing requires Ollama embedding model. Currently using keyword-only retrieval.",
    }))
}

/// POST /api/ai/query
#[derive(Deserialize)]
struct AiQueryRequest {
    question: String,
    scope: Option<String>,
    path: Option<String>,
    #[serde(rename = "maxSources")]
    max_sources: Option<u32>,
}

async fn ai_query(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AiQueryRequest>,
) -> impl IntoResponse {
    let rag = &state.rag;
    let _ = rag.load();

    let scope = req.scope.unwrap_or_else(|| "all".to_string());
    let path = req.path.unwrap_or_default();
    let max_sources = req.max_sources.unwrap_or(6);

    let result = rag.retrieve(&req.question, &scope, &path, max_sources).await;

    // 拼接检索到的上下文，调用 AI 生成回答
    let context = result.sources.iter()
        .enumerate()
        .map(|(i, s)| format!("[{}] {}（{}）\n{}", i + 1, s.title, s.path, s.excerpt))
        .collect::<Vec<_>>()
        .join("\n\n---\n\n");

    let system_prompt = format!(
        "你是一个知识库助手。根据以下检索到的文档片段回答用户问题。\
        【反幻觉强约束】\
        1. 只能基于检索到的文档片段内容回答，不得引入训练数据中的「常识」或外部信息。\
        2. 如果文档片段中没有相关信息，必须如实说明「检索到的文档中未包含相关内容」，不得编造答案。\
        3. 不得将片段中的碎片信息拼接臆测为完整结论；信息不完整时如实说明。\
        4. 回答时引用来源编号 [n]，让用户可溯源验证。{}",
        AI_DIAGRAM_FORMAT_RULE
    );
    let user_prompt = format!("检索到的文档片段：\n\n{}\n\n用户问题：{}", context, req.question);

    let answer = match rag.chat(&system_prompt, &user_prompt).await {
        Ok(text) => text,
        Err(e) => {
            // AI 调用失败时返回 sources 作为降级
            return raw_json(serde_json::json!({
                "ok": true,
                "answer": format!("（AI 生成失败：{}。以下为检索到的相关文档片段供参考）", e),
                "sources": result.sources,
                "retrievalMode": result.retrieval_mode,
                "question": req.question,
                "warning": e,
            }));
        }
    };

    raw_json(serde_json::json!({
        "ok": true,
        "answer": answer,
        "sources": result.sources,
        "retrievalMode": result.retrieval_mode,
        "question": req.question,
    }))
}

/// POST /api/ai/transform
#[derive(Deserialize)]
struct AiTransformRequest {
    text: String,
    #[serde(rename = "mode")]
    transform_mode: String,
    instruction: Option<String>,
    context: Option<String>,
    /// 翻译方向："zh2en" / "en2zh" / 自定义目标语种（如 "fr" / "ja"）
    #[serde(default)]
    direction: Option<String>,
}

async fn ai_transform(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AiTransformRequest>,
) -> impl IntoResponse {
    let rag = &state.rag;
    let mode = req.transform_mode.as_str();

    // inline-chat：纯 AI 对话模式（Ctrl+I 入口），不做向量检索
    if mode == "inline-chat" {
        let system_prompt = format!(
            "你是一个写作助手。请根据用户的要求，在当前文档光标位置生成或补充内容。\
            直接输出要插入的内容，不要添加额外解释、标题或前后缀。\
            【用户指令即硬边界】用户在请求中设定的风格、字数、格式、视角、禁用词等要求，\
            你必须严格执行，不得以「更好」为由偏离或超越用户设定的边界。\
            若用户请求与文档上下文矛盾，以用户请求为准。{}",
            AI_DIAGRAM_FORMAT_RULE
        );
        let mut user_prompt = String::new();
        if let Some(ref ctx) = req.context {
            if !ctx.is_empty() {
                user_prompt.push_str(&format!("当前文档上下文：\n{}\n\n", ctx));
            }
        }
        user_prompt.push_str(&format!("用户请求：{}\n\n请直接输出要插入到光标位置的内容：", req.text));
        return match rag.chat(&system_prompt, &user_prompt).await {
            Ok(content) => raw_json(serde_json::json!({ "ok": true, "content": content, "mode": mode })),
            Err(e) => json_err(StatusCode::BAD_REQUEST, format!("AI 调用失败: {}", e)),
        };
    }

    // 翻译模式：根据 direction 构建强约束 prompt
    if mode == "translate" {
        let direction = req.direction.clone().unwrap_or_default();
        let user_instruction = req.instruction.clone().unwrap_or_default();

        // 自动检测源语言（简易 CJK / Latin 比率判断）
        let source_text = &req.text;
        let cjk_count = source_text.chars().filter(|c| {
            let cp = *c as u32;
            (0x4e00..=0x9fff).contains(&cp) || (0x3400..=0x4dbf).contains(&cp) || (0x3040..=0x30ff).contains(&cp) || (0xac00..=0xd7af).contains(&cp)
        }).count();
        let latin_count = source_text.chars().filter(|c| c.is_ascii_alphabetic()).count();
        let total_chars = source_text.chars().count().max(1);
        let source_is_cjk = cjk_count as f64 / total_chars as f64 > 0.15;

        let (source_label, target_label) = match direction.as_str() {
            "zh2en" => ("中文", "English (英语)"),
            "en2zh" => ("English (英语)", "中文"),
            "zh2ja" => ("中文", "日本語 (日语)"),
            "ja2zh" => ("日本語 (日语)", "中文"),
            "en2ja" => ("English (英语)", "日本語 (日语)"),
            "ja2en" => ("日本語 (日语)", "English (英语)"),
            other if !other.is_empty() => {
                // 自定义目标语种：源语言用检测结果
                let src = if source_is_cjk { "中文" } else { "English (英语)" };
                (src, other)
            }
            _ => ("中文", "English (英语)"), // direction 为空默认中译英
        };

        // 强约束 system prompt：三重强制 + 禁止 + 格式保留 + 忠实性
        let system_prompt = format!(
            r#"你是严谨的专业翻译引擎。请完成以下翻译任务。

【核心指令 — 必须 100% 遵守】
1. 将「{}」文本翻译成「{}」。
2. 译文的每一个字符、每一个词、每一句话、每一个段落 — 全部必须是「{}」，绝对禁止输出「{}」，绝对禁止混合两种语言。
3. 输出只能是译文，不要任何解释、注释、括号说明、原文对照、致谢、问候语或 Markdown 代码块标记。

【忠实性约束 — 杜绝翻译中的 AI 幻觉】
4. 译文必须忠实于原文内容：不得擅自增加原文没有的信息、观点、举例、数据。
5. 不得删减原文的关键信息：原文的每一段、每一句、每个关键术语都必须有对应译文，不得跳过或省略。
6. 不得篡改原文语义：原文的条件、因果、程度、时态等限定关系必须准确传达。
7. 逐句对照自检：原文有几句话，译文就应有对应数量的句段。若发现译文多出或缺少信息，立即修正。

【保留要求】
- 保留原文的 Markdown 格式（标题、列表、代码块、表格、链接、图片语法等）。
- 保留原文中的专有名词、代码、命令、URL、版本号等不必翻译的内容原样输出。
- 译文语言必须自然流畅，符合目标语言的母语表达习惯。

【自检提示】
输出完成前请自问：① 我的输出里有没有一个字不是「{}」？② 我有没有增加或删减原文信息？若发现违规，立即修正。"#,
            source_label, target_label, target_label, source_label, target_label
        );

        let mut user_prompt = String::new();
        if !user_instruction.is_empty() {
            user_prompt.push_str(&format!("【用户翻译要求 — 硬边界，必须严格执行】\n（请融入译文但不得影响目标语言一致性与忠实性）\n{}\n\n", user_instruction));
        }
        user_prompt.push_str(&format!("【源语言：{}】\n【目标语言：{}】\n\n请翻译以下文本：\n{}", source_label, target_label, req.text));

        return match rag.chat(&system_prompt, &user_prompt).await {
            Ok(content) => raw_json(serde_json::json!({
                "ok": true, "content": content, "mode": mode,
            })),
            Err(e) => json_err(StatusCode::BAD_REQUEST, format!("AI 调用失败: {}", e)),
        };
    }

    // 其他模式：润色/续写/摘要/改写/代码补全/注释/提示
    let mode_labels = match mode {
        "polish" => "润色",
        "continue" => "续写",
        "summary" => "摘要",
        "keypoints" => "要点",
        "terms" => "术语解释",
        "rewrite" => "改写",
        "code" => "代码补全",
        "comment" => "注释",
        "hint" => "提示",
        _ => "整理",
    };

    // 润色模式：更自然的 prompt
    // polish/rewrite/summary/keypoints/terms/comment 等选中文本加工模式注入 AI_FAITHFULNESS_RULE
    // （忠实性强约束 + 反幻觉 + 用户指令硬边界），确保输出严格基于原文。
    // continue/code 为生成性模式（续写新内容/补全新代码），不注入忠实性约束。
    let system_prompt: String = match mode {
        "polish" => format!("你是专业文字润色助手。请在保持原意不变的前提下，让文本更通顺、更专业，直接输出润色后的结果。{}{}", AI_DIAGRAM_FORMAT_RULE, AI_FAITHFULNESS_RULE),
        "continue" => format!("你是写作助手。请根据给定的内容，续写合理的后续，直接输出续写部分。{}", AI_DIAGRAM_FORMAT_RULE),
        "rewrite" => format!("你是专业写作助手。请根据用户的要求重写文本，直接输出改写后的结果。{}{}", AI_DIAGRAM_FORMAT_RULE, AI_FAITHFULNESS_RULE),
        "code" => format!("你是代码助手。请根据上下文生成合适的代码，直接输出代码。{}", AI_DIAGRAM_FORMAT_RULE),
        "comment" => format!("你是代码助手。请为代码添加清晰的注释，直接输出添加注释后的代码或注释内容。{}{}", AI_DIAGRAM_FORMAT_RULE, AI_FAITHFULNESS_RULE),
        _ => format!("你是一个文本处理助手。用户要求执行「{}」操作。请根据要求处理文本，直接输出结果，不要添加额外解释。{}{}", mode_labels, AI_DIAGRAM_FORMAT_RULE, AI_FAITHFULNESS_RULE),
    };

    let instruction = req.instruction.unwrap_or_default();
    let context = req.context.unwrap_or_default();

    let mut user_prompt = String::new();
    if !instruction.is_empty() {
        // 用户自定义要求作为硬边界注入（而非软建议），确保 AI 严格在用户设定边界内执行
        user_prompt.push_str(&format!("【用户自定义要求 — 硬边界，必须严格执行，不得偏离】\n{}\n\n", instruction));
    }
    if !context.is_empty() {
        user_prompt.push_str(&format!("上下文：\n{}\n\n", context));
    }
    user_prompt.push_str(&format!("待处理文本：\n{}", req.text));

    match rag.chat(&system_prompt, &user_prompt).await {
        Ok(content) => raw_json(serde_json::json!({
            "ok": true,
            "content": content,
            "mode": req.transform_mode,
        })),
        Err(e) => {
            // AI 调用失败时降级为本地 fallback
            let fallback = crate::rag::fallback_transform_selection(&req.text, mode);
            match fallback {
                Ok(transformed) => raw_json(serde_json::json!({
                    "ok": true,
                    "content": transformed,
                    "mode": req.transform_mode,
                    "warning": format!("AI 调用失败，已使用本地处理: {}", e),
                })),
                Err(err) => json_err(StatusCode::BAD_REQUEST, err),
            }
        }
    }
}

// ── 资源管理 ──────────────────────────────────────────

#[derive(Deserialize)]
struct UploadAssetRequest {
    // New format (matches both editor paste and imageToMarkdown callers):
    #[serde(rename = "dataUrl")]
    data_url: Option<String>,
    name: Option<String>,
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,

    // Legacy format (backwards-compat):
    path: Option<String>,
    #[serde(rename = "base64")]
    base64_data: Option<String>,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
}

fn parse_data_url(data_url: &str) -> Result<(String, String), String> {
    // data:[<mime>][;base64],<payload>
    let trimmed = data_url.trim();
    if !trimmed.starts_with("data:") {
        return Err("not a data url".to_string());
    }
    let after_data = &trimmed[5..];
    let comma = after_data.find(',').ok_or_else(|| "missing data url comma".to_string())?;
    let meta = &after_data[..comma];
    let payload = &after_data[comma + 1..];

    let mut mime: Option<String> = None;
    let mut is_base64 = false;
    for part in meta.split(';') {
        if part == "base64" {
            is_base64 = true;
        } else if !part.is_empty() && mime.is_none() {
            mime = Some(part.to_string());
        }
    }
    if !is_base64 {
        return Err("data url is not base64 encoded".to_string());
    }
    Ok((
        mime.unwrap_or_else(|| "application/octet-stream".to_string()),
        payload.to_string(),
    ))
}

async fn upload_asset(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<UploadAssetRequest>,
) -> impl IntoResponse {
    use base64::Engine;

    // Normalize both old/new request formats into (bytes, preferred_name, mime)
    let (base64_raw, preferred_name, mime_from_req) = if let Some(data_url) = req.data_url.as_deref() {
        match parse_data_url(data_url) {
            Ok((m, payload)) => (payload, req.name.clone(), Some(m)),
            Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("Invalid dataUrl: {}", e)),
        }
    } else if let (Some(b64), Some(path)) = (req.base64_data.as_deref(), req.path.as_deref()) {
        let p = std::path::Path::new(path);
        let name_from_path = p.file_name().and_then(|n| n.to_str()).map(|s| s.to_string());
        (b64.to_string(), name_from_path, req.mime_type.clone())
    } else {
        return json_err(StatusCode::BAD_REQUEST, "Missing fields: provide either {dataUrl} or {path, base64}".to_string());
    };

    let decoded = match base64::engine::general_purpose::STANDARD.decode(&base64_raw) {
        Ok(bytes) => bytes,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("Invalid base64: {}", e)),
    };

    // Resolve workspace root if workspaceId provided AND non-empty → save to <ws_root>/source/
    let ws_id_received = req.workspace_id.as_deref().filter(|id| !id.is_empty()).map(|s| s.to_string());
    let ws_root: Option<std::path::PathBuf> = if let Some(ws_id) = ws_id_received.as_deref() {
        let workspaces = state.app.get_workspaces().await;
        let found = workspaces.iter().find(|w| w.id == ws_id).map(|w| std::path::PathBuf::from(&w.root));
        log::info!("[upload_asset] workspaceId='{}', found_root={:?}, all_workspace_ids=[{}]",
            ws_id, found.as_ref().map(|p| p.to_string_lossy().to_string()),
            workspaces.iter().map(|w| w.id.as_str()).collect::<Vec<_>>().join(","));
        found
    } else {
        log::info!("[upload_asset] workspaceId empty or missing → using global data_root/assets");
        None
    };

    let file_name = preferred_name
        .clone()
        .or_else(|| req.path.clone())
        .unwrap_or_else(|| "asset".to_string());

    let p = std::path::Path::new(&file_name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("asset");
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("bin");

    let safe_stem: String = stem.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let safe_ext: String = ext.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect::<String>().to_lowercase();

    // Desired clean filename (without timestamp prefix)
    let desired_filename = format!("{}.{}", safe_stem, safe_ext);

    // Resolve actual asset directory — prefer workspace source/ if workspaceId valid
    let asset_dir: std::path::PathBuf;
    let display_filename: String;  // the one used in markdown URL
    if let Some(root) = ws_root {
        asset_dir = root.join("source");
        std::fs::create_dir_all(&asset_dir).ok();
        display_filename = desired_filename.clone();
    } else {
        asset_dir = state.app.data_root.join("assets");
        std::fs::create_dir_all(&asset_dir).ok();
        display_filename = desired_filename.clone();
    }

    // Avoid collisions: if file exists, append _1, _2...
    let mut final_filename = desired_filename.clone();
    let mut counter = 1u32;
    while asset_dir.join(&final_filename).exists() {
        final_filename = format!("{}_{}.{}", safe_stem, counter, safe_ext);
        counter += 1;
    }

    let asset_path = asset_dir.join(&final_filename);

    let final_mime = mime_from_req.unwrap_or_else(|| {
        match ext.to_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            _ => "application/octet-stream",
        }.to_string()
    });

    match std::fs::write(&asset_path, &decoded) {
        Ok(()) => {
            // Unified clean markdown format: ![name](source/<filename>)
            let url_path = format!("source/{}", final_filename);
            let markdown = format!(
                "![{}]({})",
                display_filename,
                url_path
            );
            log::info!("[upload_asset] saved → {} ({} bytes)", asset_path.display(), decoded.len());
            raw_json(serde_json::json!({
                "ok": true,
                "url": url_path,
                "path": url_path,
                "absolutePath": asset_path.to_string_lossy().to_string(),
                "size": decoded.len(),
                "mimeType": final_mime,
                "markdown": markdown,
            }))
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
struct DeleteAssetRequest {
    path: String,
}

async fn delete_asset(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<DeleteAssetRequest>,
) -> impl IntoResponse {
    // Support workspace-scoped assets: "ws-asset/<ws_id>/<filename>"
    if req.path.starts_with("ws-asset/") {
        let rest = &req.path["ws-asset/".len()..];
        let slash = match rest.find('/') {
            Some(i) => i,
            None => return json_err(StatusCode::BAD_REQUEST, "Invalid ws-asset path"),
        };
        let ws_id = &rest[..slash];
        let relative = &rest[slash + 1..];

        if relative.contains("..") || ws_id.contains("..") {
            return json_err(StatusCode::FORBIDDEN, "Forbidden");
        }

        let workspaces = state.app.get_workspaces().await;
        let ws_root = match workspaces.iter().find(|w| w.id == ws_id) {
            Some(w) => std::path::PathBuf::from(&w.root),
            None => return json_err(StatusCode::NOT_FOUND, "Workspace not found"),
        };
        let actual_path = ws_root.join("source").join(relative);
        if actual_path.exists() {
            std::fs::remove_file(&actual_path).ok();
        }
        return raw_json(serde_json::json!({ "ok": true }));
    }

    // Legacy: global assets under data_root/assets
    let asset_dir = state.app.data_root.join("assets");
    let target = std::path::Path::new(&req.path);

    // Support old-style workspace source paths: "source/xxx.png" (not "source/assets/")
    if req.path.starts_with("source/") && !req.path.starts_with("source/assets/") {
        let rest = &req.path["source/".len()..];
        if rest.contains("..") {
            return json_err(StatusCode::FORBIDDEN, "Forbidden");
        }

        // Variant A: "source/ws_<id>/filename" — first segment is workspace id
        let segments: Vec<&str> = rest.splitn(2, '/').collect();
        if segments.len() == 2 && segments[0].starts_with("ws_") && !segments[1].is_empty() {
            let workspaces = state.app.get_workspaces().await;
            if let Some(ws) = workspaces.iter().find(|w| w.id == segments[0]) {
                for rel in [segments[1].to_string(), rest.to_string()] {
                    let candidate = std::path::PathBuf::from(&ws.root).join("source").join(&rel);
                    if candidate.exists() { std::fs::remove_file(&candidate).ok(); break; }
                    let candidate2 = std::path::PathBuf::from(&ws.root).join(&rel);
                    if candidate2.exists() { std::fs::remove_file(&candidate2).ok(); break; }
                }
                return raw_json(serde_json::json!({ "ok": true }));
            }
        }

        // Variant B: "source/filename" — plain file name, search all workspaces
        let workspaces = state.app.get_workspaces().await;
        for ws in &workspaces {
            if !ws.visible { continue; }
            let candidate = std::path::PathBuf::from(&ws.root).join("source").join(rest);
            if candidate.exists() && candidate.is_file() {
                std::fs::remove_file(&candidate).ok();
                return raw_json(serde_json::json!({ "ok": true }));
            }
            // Fuzzy: filename may contain a timestamp prefix — 递归搜索 source/ 下所有子目录（含 recorde/）
            let source_dir = std::path::PathBuf::from(&ws.root).join("source");
            if let Ok(entries) = std::fs::read_dir(&source_dir) {
                let mut stack: Vec<std::path::PathBuf> = entries.flatten().map(|e| e.path()).collect();
                while let Some(entry_path) = stack.pop() {
                    if entry_path.is_dir() {
                        if let Ok(sub) = std::fs::read_dir(&entry_path) {
                            stack.extend(sub.flatten().map(|e| e.path()));
                        }
                    } else if entry_path.is_file() {
                        if let Some(name) = entry_path.file_name().and_then(|n| n.to_str()) {
                            if name.contains(rest) {
                                std::fs::remove_file(&entry_path).ok();
                                return raw_json(serde_json::json!({ "ok": true }));
                            }
                        }
                    }
                }
            }
        }
        return raw_json(serde_json::json!({ "ok": true }));
    }

    let is_safe = target.starts_with(&asset_dir) ||
        (req.path.starts_with("source/assets/") || req.path.starts_with("assets/"));

    if !is_safe {
        return json_err(StatusCode::BAD_REQUEST, "Can only delete assets from the assets directory");
    }

    let actual_path = if target.exists() {
        target.to_path_buf()
    } else {
        let name = req.path.split('/').last().unwrap_or("");
        asset_dir.join(name)
    };

    if actual_path.exists() {
        std::fs::remove_file(&actual_path).ok();
    }

    raw_json(serde_json::json!({ "ok": true }))
}

// ── 资源文件服务 ──────────────────────────────────────

async fn serve_source(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
) -> impl IntoResponse {
    log::info!("[serve_source] GET /source/{}", path);

    // Security: prevent path traversal
    if path.contains("..") {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }

    let filename = path.rsplit('/').next().unwrap_or(&path).to_string();
    let workspaces = state.app.get_workspaces().await;
    log::info!("[serve_source] filename={}, workspace_count={}", filename, workspaces.len());

    // ── 1. data_root (global assets: source/assets/xxx) ──
    let data_root_path = state.app.data_root.join(&path);
    log::info!("[serve_source] step1 data_root_path={}, exists={}", data_root_path.display(), data_root_path.exists());
    if data_root_path.exists() && data_root_path.is_file() {
        return serve_file(data_root_path);
    }

    // ── 2. Old ws_id prefix format: "source/ws_xxx/filename.webp" ──
    let segments: Vec<&str> = path.splitn(2, '/').collect();
    if segments.len() == 2 && segments[0].starts_with("ws_") && !segments[1].is_empty() {
        let ws_id = segments[0];
        let relative = segments[1];
        if let Some(ws) = workspaces.iter().find(|w| w.id == ws_id) {
            // Try exact: <root>/source/<filename>
            let candidate = std::path::PathBuf::from(&ws.root).join("source").join(relative);
            if candidate.exists() && candidate.is_file() {
                return serve_file(candidate);
            }
            // Try under root/ directly (oldest layout)
            let candidate2 = std::path::PathBuf::from(&ws.root).join(relative);
            if candidate2.exists() && candidate2.is_file() {
                return serve_file(candidate2);
            }
            // Fuzzy: scan all files in <root>/source/ looking for anything containing filename
            if let Ok(entries) = std::fs::read_dir(std::path::PathBuf::from(&ws.root).join("source")) {
                for entry in entries.flatten() {
                    if entry.path().is_file() {
                        if let Some(name) = entry.file_name().to_str() {
                            if name.contains(relative) {
                                return serve_file(entry.path());
                            }
                        }
                    }
                }
            }
        }
        // fall through to step 3 if ws_xxx not found
    }

    // ── 3. NEW primary format: "source/<filename>" → scan workspace source/ dirs ──
    //    a) Exact match first
    for ws in &workspaces {
        if !ws.visible { continue; }
        let candidate = std::path::PathBuf::from(&ws.root).join("source").join(&filename);
        if candidate.exists() && candidate.is_file() {
            return serve_file(candidate);
        }
    }

    //    b) Fuzzy: file with timestamp prefix that CONTAINS our filename
    //       e.g. we want "screenshot-xxx.webp" but file is "1787884967587_screenshot-xxx.webp"
    for ws in &workspaces {
        if !ws.visible { continue; }
        let source_dir = std::path::PathBuf::from(&ws.root).join("source");
        if let Ok(entries) = std::fs::read_dir(&source_dir) {
            for entry in entries.flatten() {
                if entry.path().is_file() {
                    if let Some(name) = entry.file_name().to_str() {
                        if name.contains(&filename) {
                            return serve_file(entry.path());
                        }
                    }
                }
            }
        }
    }

    //    c) Also try: join raw path (for "source/assets/xxx" without explicit assets segment)
    for ws in &workspaces {
        if !ws.visible { continue; }
        let candidate = std::path::PathBuf::from(&ws.root).join("source").join(&path);
        if candidate.exists() && candidate.is_file() {
            return serve_file(candidate);
        }
    }

    (StatusCode::NOT_FOUND, "Not Found").into_response()
}

/// Helper: read a local path and return binary response with correct MIME + cache header.
fn serve_file(path: std::path::PathBuf) -> axum::response::Response {
    use axum::body::Body;
    use axum::http::{HeaderMap, StatusCode};

    let ext = path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    };

    match std::fs::read(&path) {
        Ok(data) => {
            let mut headers = HeaderMap::new();
            headers.insert("Content-Type", mime.parse().unwrap_or_else(|_| "application/octet-stream".parse().unwrap()));
            headers.insert("Cache-Control", "public, max-age=86400".parse().unwrap());
            (StatusCode::OK, headers, data).into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Error reading file".to_string()).into_response(),
    }
}

/// Serve workspace-scoped assets: GET /ws-asset/:ws_id/<relative>
/// Resolves <workspace_root>/source/<relative> and serves the binary file.
async fn serve_ws_asset(
    State(state): State<Arc<ServerState>>,
    Path(params): Path<(String, String)>,
) -> impl IntoResponse {
    let (ws_id, relative) = params;

    // Security: prevent path traversal
    if relative.contains("..") || ws_id.contains("..") {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }

    let workspaces = state.app.get_workspaces().await;
    let ws_root = match workspaces.iter().find(|w| w.id == ws_id) {
        Some(w) => std::path::PathBuf::from(&w.root),
        None => return (StatusCode::NOT_FOUND, "Workspace not found").into_response(),
    };

    let file_path = ws_root.join("source").join(&relative);

    if !file_path.exists() || !file_path.is_file() {
        return (StatusCode::NOT_FOUND, "Not Found").into_response();
    }

    match std::fs::read(&file_path) {
        Ok(data) => {
            let ext = file_path.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            let mime = match ext.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "svg" => "image/svg+xml",
                "webp" => "image/webp",
                "mp4" => "video/mp4",
                "webm" => "video/webm",
                "pdf" => "application/pdf",
                _ => "application/octet-stream",
            };
            (StatusCode::OK, [("Content-Type", mime), ("Cache-Control", "public, max-age=86400")], data).into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Error reading file").into_response(),
    }
}

#[derive(Deserialize)]
struct ImportRequest {
    // New format: frontend sends base64-encoded file content
    #[serde(rename = "fileData")]
    file_data: Option<String>,
    #[serde(rename = "fileName")]
    file_name: Option<String>,
    // Legacy format: plain text content
    content: Option<String>,
    filename: Option<String>,
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,
}

async fn import_document(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<ImportRequest>,
) -> impl IntoResponse {
    use base64::Engine;

    // Resolve content: prefer base64 fileData (handles all file types), fall back to content
    let file_name = req.file_name.clone()
        .or(req.filename.clone())
        .unwrap_or_else(|| format!("import_{}.md", chrono::Utc::now().timestamp_millis()));

    let content = if let Some(b64) = req.file_data.as_deref() {
        // Try base64 decode
        match base64::engine::general_purpose::STANDARD.decode(b64) {
            Ok(bytes) => {
                // Check if it's valid UTF-8 text; if not, try Office document extraction
                match String::from_utf8(bytes.clone()) {
                    Ok(s) => s,
                    Err(_e) => {
                        // Binary file — try .docx/.doc/.odt zip text extraction
                        let ext = file_name.rsplit('.').next().unwrap_or("").to_lowercase();
                        log::info!("[import] 二进制文件 {} (ext={})，尝试提取文本", file_name, ext);
                        // RTF 不是 ZIP 格式，需要专门的提取函数
                        let extracted = if ext == "rtf" {
                            crate::tauri_cmd::extract_text_from_rtf(&bytes)
                        } else {
                            crate::tauri_cmd::extract_text_from_office(&bytes, &ext)
                        };
                        if let Some(md) = extracted {
                            log::info!("[import] 提取成功，文本长度={}", md.len());
                            md
                        } else {
                            log::warn!("[import] 文本提取失败，返回不支持错误");
                            return json_err(
                                StatusCode::BAD_REQUEST,
                                format!("不支持导入二进制格式：{}（请先转换为 Markdown/纯文本）", file_name),
                            );
                        }
                    }
                }
            }
            Err(_) => {
                // Not valid base64 — treat as plain text
                b64.to_string()
            }
        }
    } else if let Some(text) = req.content.as_deref() {
        text.to_string()
    } else {
        return json_err(StatusCode::BAD_REQUEST, "Missing fileData or content".to_string());
    };

    let ws_id = req.workspace_id.clone().filter(|id| !id.is_empty())
        .unwrap_or_else(|| "default".to_string());

    let safe_name = file_name
        .replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    // Ensure .md extension for markdown storage
    let md_name = if !safe_name.to_lowercase().ends_with(".md") {
        format!("{}.md", safe_name.trim_end_matches(|c: char| c == '.' || c.is_whitespace()))
    } else {
        safe_name.clone()
    };

    let relative = format!("{}/{}", ws_id, md_name);

    match state.app.save_file(&relative, &content, None).await {
        Ok(hash) => raw_json(serde_json::json!({
            "ok": true,
            "path": relative,
            "contentSha256": hash,
            "filename": md_name,
        })),
        Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize)]
struct ExportRequest {
    // New format: frontend sends raw content + title + format
    content: Option<String>,
    format: Option<String>,
    title: Option<String>,
    // Legacy format: path-based
    path: Option<String>,
}

async fn export_document(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<ExportRequest>,
) -> impl IntoResponse {
    let format = req.format.as_deref().unwrap_or("md");
    let title = req.title.clone().unwrap_or_else(|| "document".to_string());
    let sanitized_title = title.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");

    let content = if let Some(c) = req.content.as_deref() {
        c.to_string()
    } else if let Some(p) = req.path.as_deref() {
        match state.app.read_file(p).await {
            Ok(entry) => entry.content.unwrap_or_default(),
            Err(e) => return json_err(StatusCode::NOT_FOUND, e.to_string()),
        }
    } else {
        return json_err(StatusCode::BAD_REQUEST, "Missing content or path".to_string());
    };

    // 统一 strip frontmatter（--- ... --- YAML 头）：
    // 导出文件的读者不需要知道「schema/title/created/status」这些写作元数据，
    // 用户明确要求"导出的文档不能有 frontmatter 块"，编辑/检索本端仍然保留原文件完整内容。
    let stripped = crate::frontmatter::split_frontmatter(&content).body.trim().to_string();
    let content_for_export = if stripped.is_empty() { content.clone() } else { stripped };

    let (mime, filename, body) = match format {
        "md" | "markdown" => (
            "text/markdown",
            format!("{}.md", sanitized_title),
            content_for_export,
        ),
        "txt" | "text" => (
            "text/plain; charset=utf-8",
            format!("{}.txt", sanitized_title),
            // TXT 走 Markdown → 纯文本：移除所有 Markdown 语法糖，
            // 保证导出的 .txt 不会残留 frontmatter / ``` / ## / ** 等语法。
            strip_markdown_for_txt(&content_for_export),
        ),
        "html" => (
            "text/html; charset=utf-8",
            format!("{}.html", sanitized_title),
            // HTML 导出交给前端本地生成（图片/样式/公式要内联 data URL，
            // Rust 端缺 CDN/渲染上下文。这里写一个最小"未生成"占位，
            // 前端收到 Content-Type=text/html 会走本地渲染兜底，
            // 并替换后端响应为真正的高品质 HTML 文档。
            format!("<!doctype html><html><head><meta charset=\"utf-8\"><title>{}</title></head><body></body></html>", escape_html_attr(&sanitized_title)),
        ),
        "json" => {
            let json = serde_json::json!({
                "title": title,
                "content": content_for_export,
            });
            (
                "application/json",
                format!("{}.json", sanitized_title),
                serde_json::to_string_pretty(&json).unwrap_or_default(),
            )
        }
        _ => return json_err(StatusCode::BAD_REQUEST, format!("Unsupported format: {}", format)),
    };

    // Return binary blob response so frontend can do resp.blob() directly
    use axum::http::{HeaderMap, StatusCode};
    use axum::body::Body;

    let mut headers = HeaderMap::new();
    headers.insert("Content-Type", mime.parse().unwrap_or_else(|_| "text/plain".parse().unwrap()));
    if let Ok(disposition) = format!("attachment; filename=\"{}\"", filename.replace('"', "_")).parse::<axum::http::HeaderValue>() {
        headers.insert("Content-Disposition", disposition);
    }
    (StatusCode::OK, headers, body.into_bytes().to_vec()).into_response()
}

/// 后端端纯文本(.txt)导出：轻量 Markdown 语法糖剥离，避免 frontmatter / 代码标记 / 标题符号漏进 .txt。
/// 保留实际语义文本；列表项以「- / N.」原样保留；代码块保留文字内容(不含 ``` 包裹行)。
fn strip_markdown_for_txt(md: &str) -> String {
    let text = md;
    // 1) fenced ```...```  / ```lang：删除包裹行，内容保留（去掉首行语言标记后代码主体可读）
    let mut in_fence = false;
    let mut stripped_lines: Vec<String> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            stripped_lines.push(line.to_string());
            continue;
        }
        let mut s = line.to_string();
        // 2) ATX 标题：# ## ### ## 前缀去掉
        if let Some(rest) = s.strip_prefix(|c: char| c == '#' || c == ' ') {
            // noop: we use regex style procedural below
            let _ = rest;
        }
        let bytes: &[u8] = s.as_bytes();
        let mut leading_hash = 0usize;
        while leading_hash < bytes.len() && bytes[leading_hash] == b'#' {
            leading_hash += 1;
        }
        if leading_hash > 0
            && leading_hash <= 6
            && (leading_hash == bytes.len()
                || bytes.get(leading_hash) == Some(&b' ')
                || bytes.get(leading_hash) == Some(&b'\t'))
        {
            s = s[leading_hash..].trim_start().to_string();
        }
        // 3) setext 下划线标题（上一行已非空 + 本行全 ==== 或 ----）：删除下划线行
        let is_setext_underline = {
            let t = s.trim();
            !t.is_empty()
                && ((t.chars().all(|c| c == '=') && t.len() >= 2)
                    || (t.chars().all(|c| c == '-') && t.len() >= 2))
        };
        if is_setext_underline {
            continue;
        }
        // 4) 引用块前缀 > 去掉
        if let Some(rest) = s.strip_prefix("> ") {
            s = rest.to_string();
        } else if let Some(rest) = s.strip_prefix('>') {
            s = rest.to_string();
        }
        // 5) 行内 emphasis：**粗** / *斜* / __粗__ / _斜_ / `code` / ~~删除线~~
        s = strip_inline_markers(&s, "**");
        s = strip_inline_markers(&s, "__");
        s = strip_inline_markers(&s, "~~");
        s = strip_inline_backticks(&s);
        // 单 * / _ 斜体：成对出现才删（中间至少 1 字符，避免纯破折号/列表受影响）
        s = strip_simple_pair(&s, '*');
        s = strip_simple_pair(&s, '_');
        // 6) 行内/引用图片：![alt](url) → alt；链接 [text](url) → text
        s = strip_images_and_links(&s);
        // 7) HTML 注释 <!-- ... --> 去掉
        s = strip_html_comments(&s);
        stripped_lines.push(s);
    }
    // 8) 合并过多连续空行（最多 1 条空行）
    let mut out: Vec<String> = Vec::new();
    let mut prev_blank = false;
    for line in stripped_lines {
        let blank = line.trim().is_empty();
        if blank && prev_blank {
            continue;
        }
        prev_blank = blank;
        out.push(line);
    }
    // 去首尾空行
    while out.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
        out.remove(0);
    }
    while out.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        out.pop();
    }
    out.join("\n")
}

fn strip_inline_markers(s: &str, marker: &str) -> String {
    let mut out = s.to_string();
    loop {
        let Some(open) = out.find(marker) else { break };
        let after_open = open + marker.len();
        let Some(close) = out[after_open..].find(marker) else { break };
        let close_abs = after_open + close;
        // 中间必须非空，避免把独立 marker 误当成开/闭
        if close_abs <= after_open {
            break;
        }
        out.replace_range(close_abs..close_abs + marker.len(), "");
        out.replace_range(open..open + marker.len(), "");
    }
    out
}

fn strip_inline_backticks(s: &str) -> String {
    let mut out = s.to_string();
    loop {
        let Some(open) = out.find('`') else { break };
        let after_open = open + 1;
        let Some(close) = out[after_open..].find('`') else { break };
        let close_abs = after_open + close;
        if close_abs <= after_open {
            break;
        }
        out.replace_range(close_abs..=close_abs, "");
        out.replace_range(open..=open, "");
    }
    out
}

fn strip_simple_pair(s: &str, ch: char) -> String {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut res: Vec<char> = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        let c = chars[i];
        if c == ch {
            // 尝试在 i 之后找到配对：前 ch 必须夹在"非空白/非ch"之间，且后 ch 之前有至少 1 非 ch 字符
            // 宽松策略：找到下一个"不是紧邻 ch 的独立边界"ch；匹配成功就跳过两个 ch，中间保留
            let mut j = i + 1;
            let mut any_inner = false;
            while j < n {
                if chars[j] == ch {
                    if any_inner {
                        // 匹配，跳过 i 的 ch 与 j 的 ch，中间原样写入
                        for k in (i + 1)..j {
                            res.push(chars[k]);
                        }
                        i = j + 1;
                        break;
                    }
                    // 连续 ch，当成普通字符
                    j += 1;
                    continue;
                }
                if !chars[j].is_whitespace() {
                    any_inner = true;
                }
                j += 1;
            }
            if j < n {
                // 已处理
                continue;
            } else {
                // 未匹配，保留当前 ch
                res.push(c);
                i += 1;
            }
        } else {
            res.push(c);
            i += 1;
        }
    }
    res.into_iter().collect()
}

fn strip_images_and_links(s: &str) -> String {
    // 先处理 ![alt](url) → alt，再处理 [text](url) → text
    // 使用 OnceLock 预编译避免循环里反复 new Regex (regex 1.x 手工 new 性能无碍但这样更干净)
    use std::sync::OnceLock;
    static IMG_RE: OnceLock<regex::Regex> = OnceLock::new();
    static LINK_RE: OnceLock<regex::Regex> = OnceLock::new();
    let img = IMG_RE.get_or_init(|| regex::Regex::new(r#"!\[([^\]]*)\]\(([^)]+)\)"#).unwrap());
    let link = LINK_RE.get_or_init(|| regex::Regex::new(r#"(^|[^!])\[([^\]]+)\]\(([^)]+)\)"#).unwrap());
    let step1 = img.replace_all(s, "$1").into_owned();
    link.replace_all(&step1, "${1}${2}").into_owned()
}

fn strip_html_comments(s: &str) -> String {
    let mut out = s.to_string();
    loop {
        let Some(op) = out.find("<!--") else { break };
        let Some(cl) = out[op..].find("-->") else { break };
        let cl_abs = op + cl + "-->".len();
        out.replace_range(op..cl_abs, "");
    }
    out
}

fn escape_html_attr(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ── 语义标签 ──────────────────────────────────────────

#[derive(Deserialize)]
struct SemanticTagsRequest {
    /// 单文档模式：直接对给定文本抽取标签（兼容旧契约）
    text: Option<String>,
    #[serde(rename = "maxTags")]
    max_tags: Option<u32>,
    #[serde(rename = "workspaceIds")]
    workspace_ids: Option<Vec<String>>,
    apply: Option<bool>,
}

async fn semantic_tags(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<SemanticTagsRequest>,
) -> impl IntoResponse {
    // 单文档模式：保持 {ok, tags} 契约不变
    if let Some(text) = req.text.as_deref() {
        if req.max_tags.is_none() && req.apply.is_none() {
            let tags = crate::utils::extract_semantic_tags(text);
            return raw_json(serde_json::json!({ "ok": true, "tags": tags }));
        }
    }

    // 全库模式：按语义权重为旧文档补标签，保留已有标签并移除「待分类」
    let max_tags = req.max_tags.unwrap_or(3).clamp(1, 5) as usize;
    let files = state.app.get_files().await;
    let selected: Vec<&crate::app::FileEntry> = match req.workspace_ids.as_ref() {
        Some(ids) if !ids.is_empty() => files
            .iter()
            .filter(|file| ids.iter().any(|id| id == &file.workspace_id))
            .collect(),
        _ => files.iter().collect(),
    };

    let mut inputs: Vec<crate::utils::SemanticTagFile> = Vec::with_capacity(selected.len());
    for entry in &selected {
        // 正文懒加载：图谱/标签分析都需要真实正文，缺失时回填一次
        let content = match entry.content.as_deref() {
            Some(c) => c.to_string(),
            None => match state.app.read_file_force(&entry.path).await {
                Ok(loaded) => loaded.content.unwrap_or_default(),
                Err(_) => String::new(),
            },
        };
        inputs.push(crate::utils::SemanticTagFile {
            path: entry.path.clone(),
            title: entry.title.clone(),
            plain: entry.plain.clone(),
            tags: state.app.token_dict.lookup_many(&entry.tags),
            content,
        });
    }

    let changes = crate::utils::suggest_semantic_tags(&inputs, max_tags);

    if req.apply == Some(true) {
        let mut applied = 0usize;
        for change in &changes {
            if state
                .app
                .save_file(&change.path, &change.content, None)
                .await
                .is_ok()
            {
                applied += 1;
            }
        }
        let _ = state.app.refresh_cache().await;
        return raw_json(serde_json::json!({
            "ok": true,
            "applied": applied,
            "changed": changes.len(),
            "total": selected.len(),
        }));
    }

    let preview: Vec<serde_json::Value> = changes
        .iter()
        .take(60)
        .map(|change| {
            serde_json::json!({
                "path": change.path,
                "title": change.title,
                "before": change.before,
                "after": change.after,
            })
        })
        .collect();

    raw_json(serde_json::json!({
        "ok": true,
        "total": selected.len(),
        "changed": changes.len(),
        "changes": preview,
    }))
}

// ── Markdown 规范化 ──────────────────────────────────

#[derive(Deserialize)]
struct NormalizeMdRequest {
    text: String,
}

async fn normalize_md(
    Json(req): Json<NormalizeMdRequest>,
) -> impl IntoResponse {
    let normalized = crate::frontmatter::normalize_markdown(&req.text);
    raw_json(serde_json::json!({
        "ok": true,
        "text": normalized,
    }))
}

// ── Agent 策略 ──────────────────────────────────────

#[derive(Deserialize)]
struct AgentPolicyQuery {
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,
}

async fn get_agent_policy(
    State(state): State<Arc<ServerState>>,
    Query(params): Query<AgentPolicyQuery>,
) -> impl IntoResponse {
    // 兼容 "ws_xxx/相对路径" 形式的文档引用：只取第一段作为工作区 id
    let ws_id_raw = params.workspace_id.unwrap_or_else(|| "default".to_string());
    let ws_id = ws_id_raw.split('/').next().unwrap_or("").to_string();
    let workspaces = state.app.get_workspaces().await;
    let ws = workspaces.iter().find(|w| w.id == ws_id);

    match ws {
        Some(workspace) => {
            // 规则文件是 <workspace>/.mytemple/AGENTS.md（YAML frontmatter），
            // 由 agent_policy::load_agent_policy 解析；不存在时返回内置默认策略。
            let policy = crate::agent_policy::load_agent_policy(std::path::Path::new(&workspace.root)).await;
            raw_json(serde_json::json!({
                "ok": true,
                "workspaceId": ws_id,
                "policy": policy,
            }))
        }
        None => json_err(StatusCode::NOT_FOUND, "Workspace not found"),
    }
}

#[derive(Deserialize)]
struct CreateAgentPolicyRequest {
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    confirmed: Option<bool>,
}

async fn create_agent_policy(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<CreateAgentPolicyRequest>,
) -> impl IntoResponse {
    if req.confirmed != Some(true) {
        return json_err(StatusCode::BAD_REQUEST, "Confirmation required");
    }

    let workspaces = state.app.get_workspaces().await;
    let ws = workspaces.iter().find(|w| w.id == req.workspace_id);

    match ws {
        Some(workspace) => {
            match crate::agent_policy::create_agent_policy_file(std::path::Path::new(&workspace.root)).await {
                Ok(policy) => raw_json(serde_json::json!({
                    "ok": true,
                    "workspaceId": req.workspace_id,
                    "policy": policy,
                })),
                Err(e) => json_err(StatusCode::BAD_REQUEST, e.to_string()),
            }
        }
        None => json_err(StatusCode::NOT_FOUND, "Workspace not found"),
    }
}

// ── 更新检查 ──────────────────────────────────────────

#[derive(Deserialize)]
struct CheckUpdateRequest {
    #[serde(rename = "currentVersion")]
    current_version: Option<String>,
}

async fn check_update(
    Json(req): Json<CheckUpdateRequest>,
) -> impl IntoResponse {
    // 默认使用本地 version.json 的版本号（与关于页显示一致），而非编译时的 CARGO_PKG_VERSION
    let current = req.current_version.unwrap_or_else(crate::ipc::read_local_version_string);

    // 拉取远程最新版本信息
    match fetch_remote_version().await {
        Ok(remote) => {
            let latest = remote
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let up_to_date = latest.is_empty()
                || cmp_versions(&latest, &current) != std::cmp::Ordering::Greater;

            let mut resp = remote.clone();
            resp["ok"] = serde_json::Value::Bool(true);
            resp["currentVersion"] = serde_json::Value::String(current.clone());
            resp["latestVersion"] = serde_json::Value::String(latest.clone());
            resp["upToDate"] = serde_json::Value::Bool(up_to_date);

            raw_json(resp)
        }
        Err(e) => {
            // 远程不可达，降级为 upToDate=true + warning
            eprintln!("[check_update] 远程不可达: {}", e);
            raw_json(serde_json::json!({
                "ok": true,
                "currentVersion": current,
                "latestVersion": current,
                "upToDate": true,
                "warning": format!("无法连接到更新服务器: {}", e),
                "downloadUrl": format!(
                    "https://mytemple.fshby.cc/downloads/MyTempleKnowledge_Setup_v{}.exe",
                    current
                ),
            }))
        }
    }
}

// ── 视频上传 ──────────────────────────────────────────

#[derive(Deserialize)]
struct UploadVideoRequest {
    filename: String,
    #[serde(rename = "base64")]
    base64_data: String,
    #[serde(rename = "workspaceId")]
    workspace_id: Option<String>,
}

async fn upload_video(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<UploadVideoRequest>,
) -> impl IntoResponse {
    use base64::Engine;

    // Decode base64 data
    let decoded = match base64::engine::general_purpose::STANDARD.decode(&req.base64_data) {
        Ok(bytes) => bytes,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("Invalid base64 data: {}", e)),
    };

    // Resolve workspace root if workspaceId provided
    let ws_root: Option<std::path::PathBuf> = if let Some(ws_id) = req.workspace_id.as_deref().filter(|id| !id.is_empty()) {
        let workspaces = state.app.get_workspaces().await;
        workspaces.iter().find(|w| w.id == ws_id).map(|w| std::path::PathBuf::from(&w.root))
    } else {
        None
    };

    // Safe filename - extract extension, sanitize stem
    let p = std::path::Path::new(&req.filename);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("mp4");

    let safe_stem: String = stem.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let safe_ext: String = ext.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect::<String>().to_lowercase();

    let final_ext = if safe_ext.is_empty() { "mp4".to_string() } else { safe_ext.clone() };
    let unique_name = format!("{}_{}.{}",
        safe_stem,
        chrono::Utc::now().timestamp_millis(),
        final_ext
    );

    // Resolve directory: workspace/source/recorde（用户要求视频集中在 source/recorde 子目录）
    // 若无 workspace 则 fallback 到全局 assets/videos
    let (video_dir, url_path) = if let Some(root) = ws_root {
        let dir = root.join("source").join("recorde");
        std::fs::create_dir_all(&dir).ok();
        (dir, format!("source/recorde/{}", unique_name))
    } else {
        let dir = state.app.data_root.join("assets").join("videos");
        std::fs::create_dir_all(&dir).ok();
        (dir, format!("source/assets/videos/{}", unique_name))
    };

    let video_path = video_dir.join(&unique_name);

    match std::fs::write(&video_path, &decoded) {
        Ok(()) => {
            // 可选 ffmpeg 压缩：检测系统 PATH 是否有 ffmpeg，有就自动压缩
            let mut final_size = decoded.len();
            if which_ffmpeg().is_some() {
                let compressed_path = video_path.with_file_name(format!(
                    "{}_compressed.{}",
                    safe_stem,
                    final_ext
                ));
                let output = std::process::Command::new("ffmpeg")
                    .args([
                        "-y",
                        "-i", video_path.to_str().unwrap_or(""),
                        "-c:v", "libx264",
                        "-crf", "24",
                        "-preset", "medium",
                        "-c:a", "aac",
                        "-b:a", "128k",
                        "-movflags", "+faststart",
                        compressed_path.to_str().unwrap_or(""),
                    ])
                    .output();
                if let Ok(out) = output {
                    if out.status.success() && compressed_path.exists() {
                        let compressed_size = std::fs::metadata(&compressed_path).map(|m| m.len()).unwrap_or(0) as usize;
                        if compressed_size > 0 && compressed_size < decoded.len() {
                            let _ = std::fs::rename(&compressed_path, &video_path);
                            final_size = compressed_size;
                        } else {
                            let _ = std::fs::remove_file(&compressed_path);
                        }
                    } else {
                        let _ = std::fs::remove_file(&compressed_path);
                    }
                }
            }
            raw_json(serde_json::json!({
                "ok": true,
                "url": url_path,
                "filename": unique_name,
                "size": final_size,
                "compressed": final_size < decoded.len(),
            }))
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to save video: {}", e)),
    }
}

fn which_ffmpeg() -> Option<String> {
    for name in ["ffmpeg", "ffmpeg.exe"] {
        if std::process::Command::new(name).arg("-version").output().is_ok() {
            return Some(name.to_string());
        }
    }
    None
}

// ── 工作区粘贴 ──────────────────────────────────────────

#[derive(Deserialize)]
struct PasteWorkspaceRequest {
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    action: String,  // "copy" or "cut"
    #[serde(rename = "sourcePaths")]
    source_paths: Vec<String>,
    #[serde(rename = "destPath")]
    dest_path: String,
}

async fn paste_workspace(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<PasteWorkspaceRequest>,
) -> impl IntoResponse {
    let mut results = Vec::new();
    
    for source in &req.source_paths {
        // Read the file
        match state.app.read_file(source).await {
            Ok(entry) => {
                // Determine target path
                let source_name = std::path::Path::new(source)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("untitled");
                let target = format!("{}/{}", req.dest_path, source_name);
                
                if req.action == "copy" {
                    match state.app.save_file(&target, &entry.content.clone().unwrap_or_default(), None).await {
                        Ok(_) => results.push(serde_json::json!({
                            "source": source,
                            "target": target,
                            "action": "copy",
                            "ok": true,
                        })),
                        Err(e) => results.push(serde_json::json!({
                            "source": source,
                            "ok": false,
                            "error": e.to_string(),
                        })),
                    }
                } else if req.action == "cut" {
                    match state.app.save_file(&target, &entry.content.clone().unwrap_or_default(), None).await {
                        Ok(_) => {
                            // Delete source after copy
                            let _ = state.app.delete_file(source).await;
                            results.push(serde_json::json!({
                                "source": source,
                                "target": target,
                                "action": "cut",
                                "ok": true,
                            }));
                        }
                        Err(e) => results.push(serde_json::json!({
                            "source": source,
                            "ok": false,
                            "error": e.to_string(),
                        })),
                    }
                } else {
                    results.push(serde_json::json!({
                        "source": source,
                        "ok": false,
                        "error": format!("Unknown action: {}", req.action),
                    }));
                }
            }
            Err(e) => {
                results.push(serde_json::json!({
                    "source": source,
                    "ok": false,
                    "error": e.to_string(),
                }));
            }
        }
    }
    
    raw_json(serde_json::json!({
        "ok": true,
        "results": results,
    }))
}

// ── 目录浏览 ──────────────────────────────────────────

#[derive(Deserialize)]
struct BrowseDirectoryRequest {
    path: Option<String>,
    action: Option<String>,
}

async fn browse_directory(
    State(state): State<Arc<ServerState>>,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    // Support both POST body JSON and GET query params
    let (path_opt, action) = if body.is_empty() {
        // GET: parse query string from the URL
        // Tauri passes query params via extract; we read from the handler manually
        // For GET requests we can't easily extract query params here, so we handle
        // action=roots via a separate GET handler registered below
        (None, None)
    } else {
        match serde_json::from_slice::<BrowseDirectoryRequest>(&body) {
            Ok(req) => (req.path, req.action),
            Err(_) => (None, None),
        }
    };

    let action = action.unwrap_or_else(|| "list".to_string());

    // Support action=roots: return common root directories + favorites
    if action == "roots" {
        let favorites = vec![
            serde_json::json!({ "label": "文档", "value": dirs_default().join("Documents").to_string_lossy() }),
            serde_json::json!({ "label": "桌面", "value": dirs_default().join("Desktop").to_string_lossy() }),
            serde_json::json!({ "label": "下载", "value": dirs_default().join("Downloads").to_string_lossy() }),
            serde_json::json!({ "label": "主目录", "value": dirs_default().to_string_lossy() }),
        ];
        let roots = list_windows_drives();
        return raw_json(serde_json::json!({
            "ok": true,
            "roots": roots,
            "favorites": favorites,
        }));
    }

    // action=list (default): list directory contents
    // 健壮的路径 fallback：空串 / 全空白 / None 都视为默认路径；
    // 若 data_root 本身不存在则进一步回退到用户主目录，避免 400 误报。
    let raw = path_opt.unwrap_or_default();
    let trimmed = raw.trim();
    let data_root_str = state.app.data_root.to_string_lossy().to_string();
    let browse_path = if trimmed.is_empty() {
        let dr = std::path::Path::new(&data_root_str);
        if dr.exists() && dr.is_dir() {
            data_root_str
        } else {
            let home = dirs_default();
            if home.exists() && home.is_dir() {
                home.to_string_lossy().to_string()
            } else {
                data_root_str
            }
        }
    } else {
        trimmed.to_string()
    };
    let path = std::path::Path::new(&browse_path);

    if !path.exists() || !path.is_dir() {
        return json_err(StatusCode::BAD_REQUEST, format!("Directory not found: {}", browse_path));
    }

    let mut items: Vec<serde_json::Value> = Vec::new();
    let mut dirs: Vec<String> = Vec::new();
    let mut parent: Option<String> = None;

    // Compute parent path
    if let Some(parent_path) = path.parent() {
        if !parent_path.as_os_str().is_empty() {
            parent = Some(parent_path.to_string_lossy().to_string());
        }
    }

    // Build breadcrumbs
    let mut breadcrumbs: Vec<serde_json::Value> = Vec::new();
    let mut breadcrumb_path = std::path::PathBuf::new();
    for component in path.components() {
        breadcrumb_path.push(component.as_os_str());
        let name = component.as_os_str().to_string_lossy().to_string();
        breadcrumbs.push(serde_json::json!({
            "name": name,
            "path": breadcrumb_path.to_string_lossy().to_string(),
        }));
    }

    match std::fs::read_dir(path) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                let entry_path = entry.path().to_string_lossy().to_string();
                if let Ok(metadata) = entry.metadata() {
                    if metadata.is_dir() {
                        dirs.push(entry_path.clone());
                        items.push(serde_json::json!({
                            "name": name,
                            "path": entry_path,
                            "type": "directory",
                        }));
                    }
                }
            }
            // Sort: directories first, then alphabetically
            items.sort_by(|a, b| {
                let a_dir = a.get("type").and_then(|t| t.as_str()) == Some("directory");
                let b_dir = b.get("type").and_then(|t| t.as_str()) == Some("directory");
                b_dir.cmp(&a_dir)
                    .then(a.get("name").and_then(|n| n.as_str()).cmp(&b.get("name").and_then(|n| n.as_str())))
            });
        }
        Err(e) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to read directory: {}", e)),
    }

    raw_json(serde_json::json!({
        "ok": true,
        "current": browse_path,
        "parent": parent,
        "breadcrumbs": breadcrumbs,
        "items": items,
        "dirs": dirs,
    }))
}

/// GET /api/browse-directory?action=roots
/// Returns common root directories + favorites for the file browser
async fn browse_directory_roots(
    State(_state): State<Arc<ServerState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let action = params.get("action").cloned().unwrap_or_default();
    if action == "roots" {
        let home = dirs_default();
        let favorites = vec![
            serde_json::json!({ "label": "文档", "value": home.join("Documents").to_string_lossy() }),
            serde_json::json!({ "label": "桌面", "value": home.join("Desktop").to_string_lossy() }),
            serde_json::json!({ "label": "下载", "value": home.join("Downloads").to_string_lossy() }),
            serde_json::json!({ "label": "主目录", "value": home.to_string_lossy() }),
        ];
        let roots = list_windows_drives();
        return raw_json(serde_json::json!({
            "ok": true,
            "roots": roots,
            "favorites": favorites,
        }));
    }
    raw_json(serde_json::json!({ "ok": true, "roots": [], "favorites": [] }))
}

/// Get user's home directory (cross-platform)
fn dirs_default() -> std::path::PathBuf {
    std::env::var("USERPROFILE")
        .map(std::path::PathBuf::from)
        .or_else(|_| std::env::var("HOME").map(std::path::PathBuf::from))
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
}

/// List Windows drive letters (C:\, D:\, etc.)
fn list_windows_drives() -> Vec<serde_json::Value> {
    let mut drives = Vec::new();
    for letter in b'C'..=b'Z' {
        let drive = format!("{}:\\", letter as char);
        let path = std::path::Path::new(&drive);
        if path.exists() {
            drives.push(serde_json::json!({
                "label": drive.clone(),
                "value": drive,
            }));
        }
    }
    if drives.is_empty() {
        // Non-Windows fallback: return root
        drives.push(serde_json::json!({
            "label": "/",
            "value": "/",
        }));
    }
    drives
}

// ── Agent 操作预览 ──────────────────────────────────

#[derive(Deserialize)]
struct AgentActionPreviewRequest {
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    action: String,
    #[serde(rename = "targetPath")]
    target_path: Option<String>,
}

async fn agent_action_preview(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AgentActionPreviewRequest>,
) -> impl IntoResponse {
    // Preview what an agent action would do without actually doing it
    let workspaces = state.app.get_workspaces().await;
    let ws = workspaces.iter().find(|w| w.id == req.workspace_id);
    
    // 载入工作区规则（.mytemple/AGENTS.md）并真正用它判定目标路径是否允许 ——
    // 此前只加载不使用（`_policy`），使「规则文件约束 AI 的读写范围」形同虚设。
    let policy = match ws {
        Some(workspace) => crate::agent_policy::load_agent_policy(std::path::Path::new(&workspace.root)).await,
        None => return json_err(StatusCode::NOT_FOUND, "Workspace not found"),
    };
    let target_path = req.target_path.clone().unwrap_or_default();
    let path_allowed = if target_path.is_empty() {
        None
    } else {
        Some(crate::agent_policy::policy_allows(&policy, &target_path))
    };
    
    // For now, return a generic preview based on the action
    let preview = match req.action.as_str() {
        "create" => serde_json::json!({
            "action": "create",
            "description": "Would create a new file or directory",
            "targetPath": req.target_path,
            "safe": path_allowed.unwrap_or(true),
        }),
        "delete" => serde_json::json!({
            "action": "delete",
            "description": "Would delete the specified file or directory",
            "targetPath": req.target_path,
            "safe": false,
            "warning": "Deletion is irreversible",
        }),
        "move" => serde_json::json!({
            "action": "move",
            "description": "Would move a file or directory to a new location",
            "targetPath": req.target_path,
            "safe": path_allowed.unwrap_or(true),
        }),
        _ => serde_json::json!({
            "action": req.action,
            "description": "Unknown action",
            "safe": false,
        }),
    };
    
    raw_json(serde_json::json!({
        "ok": true,
        "preview": preview,
        "policy": {
            "exists": policy.exists,
            "writeMode": policy.write_mode,
            "maxFilesPerAction": policy.max_files_per_action,
            "pathAllowed": path_allowed,
        },
    }))
}

// ── Agent 操作应用 ──────────────────────────────────

#[derive(Deserialize)]
struct AgentActionApplyRequest {
    #[serde(rename = "workspaceId")]
    workspace_id: String,
    action: String,
    #[serde(rename = "targetPath")]
    target_path: Option<String>,
    #[serde(rename = "confirmed")]
    confirmed: bool,
}

async fn agent_action_apply(
    State(state): State<Arc<ServerState>>,
    Json(req): Json<AgentActionApplyRequest>,
) -> impl IntoResponse {
    if !req.confirmed {
        return json_err(StatusCode::BAD_REQUEST, "Action not confirmed");
    }

    let workspaces = state.app.get_workspaces().await;
    let ws = match workspaces.iter().find(|w| w.id == req.workspace_id) {
        Some(w) => w,
        None => return json_err(StatusCode::NOT_FOUND, "Workspace not found"),
    };

    // 本端点即「AI 代理操作」入口，写入/删除前先过工作区规则
    // （.mytemple/AGENTS.md）。规则文件不存在时 guard 一律放行，
    // 未创建规则的用户行为与既有版本完全一致。
    let policy = crate::agent_policy::load_agent_policy(std::path::Path::new(&ws.root)).await;
    let target = req.target_path.clone().unwrap_or_default();
    let guard = crate::agent_policy::guard_ai_write(&policy, &target);
    if !guard.allowed {
        return json_err(
            StatusCode::FORBIDDEN,
            format!(
                "工作区规则不允许该操作：{}",
                guard.reason.clone().unwrap_or_else(|| "未通过校验".to_string())
            ),
        );
    }
    // 删除不可逆：规则文件存在时额外要求命中 allowedPaths
    if req.action == "delete"
        && policy.exists
        && !crate::agent_policy::policy_allows(&policy, &target)
    {
        return json_err(StatusCode::FORBIDDEN, "工作区规则不允许删除该路径");
    }

    // Apply the action (simplified implementation)
    let outcome: Result<serde_json::Value, (StatusCode, String)> = match req.action.as_str() {
        "delete" => {
            if let Some(path) = &req.target_path {
                match state.app.delete_file(path).await {
                    Ok(_) => Ok(serde_json::json!({
                        "ok": true,
                        "action": "delete",
                        "path": path,
                    })),
                    Err(e) => Err((StatusCode::BAD_REQUEST, e.to_string())),
                }
            } else {
                Err((StatusCode::BAD_REQUEST, "targetPath required for delete".to_string()))
            }
        }
        "create" => {
            if let Some(path) = &req.target_path {
                match state.app.save_file(path, "", None).await {
                    Ok(_) => Ok(serde_json::json!({
                        "ok": true,
                        "action": "create",
                        "path": path,
                    })),
                    Err(e) => Err((StatusCode::BAD_REQUEST, e.to_string())),
                }
            } else {
                Err((StatusCode::BAD_REQUEST, "targetPath required for create".to_string()))
            }
        }
        _ => Err((StatusCode::BAD_REQUEST, format!("Unknown action: {}", req.action))),
    };

    match outcome {
        Ok(v) => {
            // 规则文件存在时留痕：AI 代理的每一次写入/删除都可追溯
            if policy.exists {
                let record = serde_json::json!({
                    "action": format!("agent.{}", req.action),
                    "actor": "ai",
                    "path": target,
                    "workspaceId": req.workspace_id,
                    "writeMode": policy.write_mode,
                    "policyPath": policy.path.to_string_lossy(),
                    "outsideAllowedPaths": guard.outside_allowed_paths,
                });
                if let Err(e) =
                    crate::agent_policy::append_audit_record(&state.app.data_root, &record).await
                {
                    log::warn!("[audit] 写入代理操作记录失败: {}", e);
                }
            }
            raw_json(v)
        }
        Err((code, msg)) => json_err(code, msg),
    }
}

// ── 授权管理 Handler ──────────────────────────────────────

/// 授权文件名
const LICENSE_FILENAME: &str = ".license";

/// 获取授权文件路径（data_root/.license）
fn license_file_path(data_root: &std::path::Path) -> std::path::PathBuf {
    data_root.join(LICENSE_FILENAME)
}

/// 读取已保存的授权码（若存在）
fn read_saved_license(data_root: &std::path::Path) -> Option<String> {
    let path = license_file_path(data_root);
    std::fs::read_to_string(&path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// GET /api/license/status
/// 返回授权状态概要（机器码、时间戳、时钟篡改检测）
async fn license_status(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::license_status(&state).await)
}

/// GET /api/license/check
async fn license_check(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::license_check(&state).await)
}

/// POST /api/license/activate
async fn license_activate(
    State(state): State<Arc<ServerState>>,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ActivateRequest {
        license_key: String,
    }
    let req: ActivateRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "请求格式错误"),
    };
    crate::ipc::to_response(crate::ipc::license_activate(&state, req.license_key).await)
}

/// POST /api/license/deactivate
async fn license_deactivate(
    State(state): State<Arc<ServerState>>,
) -> impl IntoResponse {
    crate::ipc::ok_response(crate::ipc::license_deactivate(&state).await)
}

// ── 原生对话框 HTTP endpoints ──
// 这些 handler 是 External URL 模式下替代 Tauri IPC 的。
// 在 HTTP handler 内通过全局 APP_HANDLE OnceLock 获取 AppHandle，
// 调用 tauri_plugin_dialog 弹原生文件对话框。

#[derive(Deserialize)]
struct SaveAsRequest {
    #[serde(rename = "defaultName")]
    default_name: String,
    extensions: Vec<String>,
    #[serde(rename = "dataBase64")]
    data_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveAsResponse {
    path: Option<String>,
}

/// POST /api/export/save-as
/// 接收 base64 编码的文件数据，弹系统原生另存为对话框让用户选择保存位置。
/// 成功返回绝对路径；用户取消返回 { path: null }。
async fn export_save_as_http(
    State(_state): State<Arc<ServerState>>,
    Json(req): Json<SaveAsRequest>,
) -> impl IntoResponse {
    use tauri_plugin_dialog::DialogExt;
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h,
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };

    let extensions_list: Vec<&str> = req.extensions.iter().map(|s| s.as_str()).collect();
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();

    app_handle.dialog().file()
        .add_filter("Documents", &extensions_list)
        .set_file_name(&req.default_name)
        .save_file(move |p| { let _ = tx.send(p.map(|x| x.to_string())); });

    let picked = match rx.await {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "对话框 channel 关闭"),
    };

    let Some(path) = picked else {
        return (StatusCode::OK, Json(ApiResponse::success(SaveAsResponse { path: None }))).into_response();
    };

    // base64 decode
    use base64::Engine;
    let bytes = match base64::engine::general_purpose::STANDARD.decode(&req.data_base64) {
        Ok(b) => b,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("base64 解码失败: {}", e)),
    };

    // 原子写入：先写 .tmp 再 rename，避免写一半用户杀进程留下坏文件
    let tmp_path = format!("{}.tmp", path);
    if let Some(parent) = std::path::Path::new(&path).parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("创建目录失败: {}", e));
        }
    }
    if let Err(e) = std::fs::write(&tmp_path, &bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入失败: {}", e));
    }
    if let Err(e) = std::fs::rename(&tmp_path, &path) {
        let _ = std::fs::remove_file(&tmp_path);
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("重命名失败: {}", e));
    }

    json_ok(SaveAsResponse { path: Some(path) })
}

// ── 批量导出图片资源 ──

#[derive(Deserialize)]
struct ImageData {
    name: String,
    #[serde(rename = "dataBase64")]
    data_base64: String,
}

#[derive(Deserialize)]
struct SaveImagesRequest {
    images: Vec<ImageData>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveImagesResponse {
    path: Option<String>,
    saved: u32,
}

/// POST /api/export/save-images
/// 弹出文件夹选择对话框，将所有图片批量保存到用户选择的文件夹。
async fn save_images_http(
    State(_state): State<Arc<ServerState>>,
    Json(req): Json<SaveImagesRequest>,
) -> impl IntoResponse {
    use tauri_plugin_dialog::DialogExt;
    use base64::Engine;

    if req.images.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "图片列表为空");
    }

    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h,
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };

    // 弹出选择文件夹对话框
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    app_handle.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|x| x.to_string()));
    });

    let folder = match rx.await {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "对话框 channel 关闭"),
    };

    let Some(folder) = folder else {
        // 用户取消
        return (StatusCode::OK, Json(ApiResponse::success(SaveImagesResponse { path: None, saved: 0 }))).into_response();
    };

    // 批量写入图片
    let mut saved: u32 = 0;
    for img in &req.images {
        let bytes = match base64::engine::general_purpose::STANDARD.decode(&img.data_base64) {
            Ok(b) => b,
            Err(e) => {
                log::warn!("[save_images] base64 解码失败 name={}: {}", img.name, e);
                continue;
            }
        };
        // 文件名安全处理
        let safe_name = img.name.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
        let file_path = std::path::Path::new(&folder).join(&safe_name);
        if let Err(e) = std::fs::write(&file_path, &bytes) {
            log::warn!("[save_images] 写入失败 {}: {}", file_path.display(), e);
            continue;
        }
        saved += 1;
    }

    json_ok(SaveImagesResponse { path: Some(folder), saved })
}

#[derive(Deserialize)]
struct OpenFileRequest {
    path: String,
}

/// POST /api/export/open-file
/// 用系统默认程序打开已导出的文件。
async fn export_open_file_http(
    Json(req): Json<OpenFileRequest>,
) -> impl IntoResponse {
    // 复用 cmd_open_exported_file 的实现
    match crate::tauri_cmd::cmd_open_exported_file(req.path).await {
        Ok(()) => json_ok(serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct RevealFolderRequest {
    path: String,
}

/// POST /api/export/reveal-folder
/// 在资源管理器中定位到已导出的文件。
async fn export_reveal_in_folder_http(
    Json(req): Json<RevealFolderRequest>,
) -> impl IntoResponse {
    match crate::tauri_cmd::cmd_reveal_exported_file_in_folder(req.path).await {
        Ok(()) => json_ok(serde_json::json!({ "ok": true })),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// POST /api/screenshot/trigger
/// HTTP 模式下触发原生截图（xcap GDI，零弹窗），返回 { dataUrl, width, height }。
/// 前端通过 fetch 调用此端点，替代 Tauri IPC 的 api_trigger_screenshot 命令。
async fn screenshot_trigger() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h,
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };

    // 截图是阻塞操作（minimize + sleep 180ms + xcap capture），用 spawn_blocking 避免阻塞 axum runtime
    let app_clone = app_handle.clone();
    match tokio::task::spawn_blocking(move || {
        crate::global_capture::capture_screenshot_data(&app_clone)
    }).await {
        Ok(Ok(data)) => json_ok(data),
        Ok(Err(e)) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("截图任务失败: {}", e)),
    }
}

/// POST /api/screenshot/ready
/// HTTP 降级方案：截图窗口前端加载完成时通知后端（当 Tauri IPC 未注入外部 URL 页面时使用）
async fn screenshot_ready_http() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    // 调用与 IPC 相同的 ready 处理
    crate::global_capture::on_screenshot_window_ready(&app_handle);
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/screenshot/close
/// 截图窗口关闭信号
async fn screenshot_close_http() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    crate::global_capture::close_screenshot_window(&app_handle);
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/recorder/ready
/// 录屏窗口前端就绪信号：录屏窗口唯一的显示出口（与截图窗口同构）。
/// 后端在收到此信号前保持窗口隐藏，避免 reload 期间的白底 / 空壳被用户看到。
async fn recorder_ready_http() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    crate::global_capture::on_recorder_window_ready(&app_handle);
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/recorder/close
/// 录屏窗口关闭信号（独立于截图：关闭 recorder 窗口 + 停止原生录屏 + 释放录屏锁）
/// 关键修复：recorder.html 之前错误调用 /api/screenshot/close（只关截图窗口，录屏窗口残留
/// always_on_top 挡住鼠标）。此端点调用 close_recorder_window 真正关闭录屏窗口。
async fn recorder_close_http() -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    crate::global_capture::close_recorder_window(&app_handle);
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/recorder/result
/// 录屏结果保存（IPC 降级方案）。前端优先走 Tauri IPC recorder_result，IPC 不可用时降级走此端点。
/// 先关闭窗口再后台保存（不阻塞 HTTP 响应）。
#[derive(Deserialize)]
struct RecorderResultRequest {
    image: String,
    action: String,
    #[serde(default)]
    filename: String,
    // 兼容 camelCase 的 savePath（前端 IPC 用 camelCase，HTTP 兜底用 snake_case）
    #[serde(default, alias = "savePath")]
    save_path: Option<String>,
}

async fn recorder_result_http(Json(req): Json<RecorderResultRequest>) -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    // 与 IPC 路径同构：无预置目录的保存必须弹原生「另存为」，
    // 且绝不在弹框前 close/hide 发起请求的 recorder WebView。
    if req.action == "save" && req.save_path.as_deref().map_or(true, |s| s.trim().is_empty()) {
        log::info!("[recorder] recorder_result_http 走 recorder_save_via_picker (HTTP)");
        return match crate::global_capture::recorder_save_via_picker(&app_handle, &req.image, &req.filename).await {
            Ok(_) => raw_json(serde_json::json!({ "ok": true })),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
        };
    }
    let app_clone = app_handle.clone();
    tokio::task::spawn_blocking(move || {
        let _ = crate::global_capture::handle_recorder_result(
            &app_clone,
            req.image,
            req.action,
            req.filename,
            req.save_path,
        );
    });
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/screenshot/result
/// 截图结果保存/复制（IPC 降级方案）。
/// 前端优先走 Tauri IPC screenshot_result，IPC 不可用时降级走此 HTTP 端点。
#[derive(Deserialize)]
struct ScreenshotResultRequest {
    image: String,
    action: String,
    // 前端 HTTP 兜底发 camelCase 的 saveDir；同时兼容 snake_case，避免字段名不匹配
    // 导致自定义目录被静默丢弃、退回 Pictures 默认目录。
    #[serde(default, alias = "saveDir")]
    save_dir: Option<String>,
}

async fn screenshot_result_http(Json(req): Json<ScreenshotResultRequest>) -> impl IntoResponse {
    let app_handle = match crate::APP_HANDLE.get() {
        Some(h) => h.clone(),
        None => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "AppHandle 未初始化"),
    };
    // ⚠️ 路径 B 修复（v2.3.29）：截图窗是 External HTTP 页面，IPC 一旦不可用，
    // 前端就走这条 HTTP 兜底。旧实现直接 close + 退回 Pictures，根本不弹另存为对话框，
    // 与 IPC 路径行为不一致 —— 真机「画面消失但没有保存界面」的根因之一。
    // 现在两条路径都汇入 save_via_picker，行为完全一致。
    if req.action == "save" && req.save_dir.as_deref().map_or(true, |s| s.trim().is_empty()) {
        log::info!("[screenshot] screenshot_result_http 走 save_via_picker (HTTP 兜底)");
        return match crate::global_capture::save_via_picker(&app_handle, &req.image).await {
            Ok(_) => raw_json(serde_json::json!({ "ok": true })),
            Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
        };
    }
    // ✓ 复制 / 预置目录：先关窗，再后台保存（不阻塞 HTTP 响应）
    crate::global_capture::close_screenshot_window(&app_handle);
    let app_clone = app_handle.clone();
    tokio::task::spawn_blocking(move || {
        let _ = crate::global_capture::handle_screenshot_result(&app_clone, req.image, req.action, req.save_dir);
    });
    raw_json(serde_json::json!({ "ok": true }))
}

/// GET /api/screenshot/bg
/// 直接返回截图 PNG 二进制（Content-Type: image/png）
/// 前端用 fetch → blob → URL.createObjectURL 加载，不依赖任何 IPC
async fn screenshot_bg_http() -> impl IntoResponse {
    match crate::global_capture::get_pending_screenshot_bytes() {
        Some(bytes) => {
            use axum::body::Body;
            use axum::http::header;
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, "image/png".parse().unwrap());
            headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            (axum::http::StatusCode::OK, headers, Body::from(bytes)).into_response()
        }
        None => json_err(StatusCode::NOT_FOUND, "截图数据不存在"),
    }
}

/// GET /api/recorder/bg
/// 直接返回录屏背景帧 PNG 二进制（Content-Type: image/png），只读不消费。
/// 供 recorder.html init 时判断当前是否处于真实触发流程（trigger_record 已写入背景帧）：
/// 预创建窗口的页面自检会拿到 404，此时前端必须静默待命、不得发送 ready。
async fn recorder_bg_http() -> impl IntoResponse {
    match crate::global_capture::get_pending_record_bg_bytes() {
        Some(bytes) => {
            use axum::body::Body;
            use axum::http::header;
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, "image/png".parse().unwrap());
            headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            (axum::http::StatusCode::OK, headers, Body::from(bytes)).into_response()
        }
        None => json_err(StatusCode::NOT_FOUND, "录屏背景帧不存在"),
    }
}

/// GET /api/screenshot/version
/// 返回当前截图版本号，前端轮询检测是否有新截图（窗口复用模式）
async fn screenshot_version_http() -> impl IntoResponse {
    let version = crate::global_capture::get_screenshot_version();
    raw_json(serde_json::json!({ "version": version }))
}

/// POST /api/screenshot/heartbeat
/// 前端心跳：窗口可见时每 2 秒发送一次，后端监控线程检测是否卡死
async fn screenshot_heartbeat_http() -> impl IntoResponse {
    crate::global_capture::heartbeat_screenshot();
    raw_json(serde_json::json!({ "ok": true }))
}

/// POST /api/screenshot/ocr
/// 接收 base64 PNG 图片，调用 Windows.Media.Ocr 识别文字。
#[derive(Deserialize)]
struct OcrRequest {
    image: String,
}

async fn screenshot_ocr(Json(req): Json<OcrRequest>) -> impl IntoResponse {
    use base64::Engine;

    let bytes = match base64::engine::general_purpose::STANDARD.decode(&req.image) {
        Ok(b) => b,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, format!("base64 解码失败: {}", e)),
    };

    let temp_path = std::env::temp_dir().join(format!("mt_ocr_{}.png", uuid::Uuid::new_v4()));
    if let Err(e) = std::fs::write(&temp_path, &bytes) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("写入临时文件失败: {}", e));
    }

    let ps_script = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($Op, $ResultType) {
    $method = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $method.Invoke($null, @($Op))
    $task.Wait(30000) | Out-Null
    $task.Result
}
try {
    $stream = [System.IO.File]::OpenRead('__IMAGE_PATH__')
    $winStream = $stream.AsRandomAccessStream()
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]::CreateAsync($winStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
    if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromLanguage('zh-Hans-CN') }
    if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]::TryCreateFromLanguage('en-US') }
    if (-not $engine) { Write-Error 'OCR engine unavailable'; exit 1 }
    $result = Await ($engine.RecognizeAsync($decoder)) ([Windows.Media.Ocr.OcrResult])
    $stream.Dispose()
    [Console]::Out.Write($result.Text)
} catch {
    Write-Error $_.Exception.Message
    exit 1
}
"#
    .replace("__IMAGE_PATH__", &temp_path.display().to_string());

    // CREATE_NO_WINDOW (0x08000000)：防止 OCR 时弹出黑色 PowerShell 控制台窗口
    #[cfg(target_os = "windows")]
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &ps_script]);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = cmd.output();

    let _ = std::fs::remove_file(&temp_path);

    match output {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            json_ok(serde_json::json!({ "text": text }))
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let stdout = String::from_utf8_lossy(&out.stdout);
            log::warn!("[OCR] PowerShell 失败: stderr={} stdout={}", stderr, stdout);
            json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("OCR 识别失败，请确认已安装 OCR 语言包"))
        }
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, format!("启动 PowerShell 失败: {}", e)),
    }
}

/// 安全检查端点
async fn security_check(State(s): State<std::sync::Arc<crate::server::ServerState>>) -> impl IntoResponse {
    let status = crate::security::runtime_security_check(&s.app.data_root);
    json_ok(status)
}
