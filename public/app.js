import { createMarkdownEditor } from "/editor-core.js?v=20261121-0c3ab9c5";
import { mathCacheKey, katexCacheGet, katexCachePut, fillMathElement, mathNearViewport, mathDeferredObserver, flushDeferredMath, setMathElementKey, ensureMathCacheCapacity, unloadMathElement } from "./modules/math-perf.js?v=20261121-0c3ab9c5";
import { decodeMathEntities } from "./modules/math-entities.js?v=20261121-0c3ab9c5";
import { getPaperBackgroundUrl } from "./modules/paper-texture.js";
import { escapeHtml, displayName, displayRelativePath, splitPathRef, joinPathRef, parentPathRef, compactName, splitWorkspaceRef, plainText, headingId } from "./modules/path-utils.js";
import { extractOutline, addCnEnSpaces } from "./modules/editor-utils.js";
import { stripFrontmatter, escapeRegex, splitIntoLogicalBlocks, estimateBlockLines, splitMarkdownIntoSlides, normalizeAssetUrlsToRelative } from "./modules/export-utils.js";
import { highlightCode } from "./modules/preview-utils.js";
import { openDrawEditor } from "./modules/draw-editor.js";
import { createScreenshotEditor } from "./modules/screenshot-editor.js";
import { initCloudSync } from "./modules/cloud-sync.js";
import { normalizeColorsByTheme, withThemeColor, withoutTheme } from "./modules/color-themes.js";
import { WORKSPACE_ACCENTS, accentForWorkspace, setWorkspaceAccent, applyWorkspaceAccent } from "./modules/workspace-accent.js";
import {
  shareReady,
  shareTtlDays,
  setShareTtlDays,
  shareExpiryText,
  collectShareAssets,
  writeShare,
  readMyShares,
  revokeShare,
  shareLink,
  findLiveShare,
  shareErrMsg,
} from "./modules/share-cloud.js";

// ── 全局错误处理器：捕获模块顶层抛出的未处理异常，输出到 console 便于诊断 ──
window.addEventListener("error", (e) => {
  console.error("[全局错误]", e.message, " @ ", e.filename + ":" + e.lineno + ":" + e.colno);
});
window.addEventListener("unhandledrejection", (e) => {
  console.error("[未捕获Promise]", e.reason?.message || e.reason);
});

/*
 * 文档处理原则：企业级编辑器标准，对文档异常零容忍。
 * 任何涉及文档读取、写入、切换、渲染的异常都必须：
 *   1. 记录到 console.error（含上下文：文档路径、操作阶段、错误详情）；
 *   2. 向用户明确提示（toast），不得静默吞掉；
 *   3. 保证状态与显示一致——失败时回滚到上一个一致状态，不得残留半成品；
 *   4. 绝不因降级而覆盖、丢弃或错乱用户文档内容。
 * 例外：仅纯展示型可选增强（拼写高亮、纸纹纹理等）失败时允许静默降级。
 * 文档数据安全相关的 catch 一律使用 logDocError()，禁止空的 catch (_) {}。
 */

const text = {
  emptyResult: "\u6ca1\u6709\u5339\u914d\u7ed3\u679c",
  retryKeyword: "\u6362\u4e00\u4e2a\u5173\u952e\u8bcd\u8bd5\u8bd5",
  noGraph: "\u6682\u65e0\u53ef\u7ed8\u5236\u7684 Markdown \u6587\u6863",
  docsUnit: "\u7bc7 Markdown",
  newFolder: "\u65b0\u5efa\u6587\u4ef6\u5939",
  newDoc: "\u65b0\u5efa Markdown",
  deleteConfirm: "\u786e\u5b9a\u5220\u9664\u5f53\u524d\u9879\u5417\uff1f",
};

const LARGE_PREVIEW_BYTES = 100 * 1024;
const LARGE_PREVIEW_DELAY = 700;
const CHUNKED_RENDER_BYTES = 500 * 1024;
const CHUNK_RENDER_SLICE_BYTES = 150 * 1024;
const GRAPH_WORKER_URL = "/graph-worker.js?v=20261121-0c3ab9c5";
const MARKDOWN_WORKER_URL = "/markdown-worker.js?v=20261121-0c3ab9c5&assets=/vendor/";
// Markdown 渲染缓存版本戳：解析器或 CSS 规则升级时递增，确保旧缓存不被复用。
// 2026-08-29 v1.8.102：安装包 resources 包含 public/ 前端静态文件、端口回滚；修正其他电脑安装后 404 白屏。
const MARKDOWN_RENDER_VERSION = "20260829-v18102-install-static-bundle-port-scan";
const AI_HISTORY_KEY = "mytemple.ai.history.v1";
const AI_TRANSFORM_LABELS = { summary: "摘要", keypoints: "要点", terms: "术语解释", polish: "润色", continue: "续写", rewrite: "代写", translate: "翻译", hint: "编辑提示", code: "代码补全", comment: "生成注释" };

const state = {
  tree: [],
  flatFiles: [],
  // 懒构建索引：首次被访问时从 flatFiles 派生，避免 bootstrap 阶段不必要 Map 构建
  // 使用方式：state.flatFilesByPath.get(path) 替代 state.flatFiles.find(f => f.path === path)
  _flatFilesByPath: null,
  get flatFilesByPath() {
    if (!this._flatFilesByPath || this._flatFilesByPath._len !== this.flatFiles.length) {
      const m = new Map(this.flatFiles.map((f) => [f.path, f]));
      (m)._len = this.flatFiles.length;
      this._flatFilesByPath = m;
    }
    return this._flatFilesByPath;
  },
  // 对 flatFiles 的 title → file[] 做反向索引（wikilink 解析 wikiTitle.md 精准命中）
  _flatFilesByTitleLower: null,
  get flatFilesByTitleLower() {
    if (!this._flatFilesByTitleLower || this._flatFilesByTitleLower._len !== this.flatFiles.length) {
      const m = new Map();
      for (const f of this.flatFiles) {
        const k = (f.title || "").toLowerCase();
        if (!k) continue;
        const arr = m.get(k);
        if (arr) arr.push(f); else m.set(k, [f]);
      }
      (m)._len = this.flatFiles.length;
      this._flatFilesByTitleLower = m;
    }
    return this._flatFilesByTitleLower;
  },
  currentPath: "",
  currentContent: "",
  currentDocCreated: 0,
  currentEncoding: "utf-8",
  currentIsMarkdown: true,
  // 当前文档是否按「网页」渲染（.html/.htm/.xhtml）。
  // 与 currentIsMarkdown 互斥：html 走独立沙箱 iframe，不参与 Markdown 渲染管线。
  currentIsHtml: false,
  mode: "view",
  graph: { nodes: [], edges: [] },
  graphSource: null,
  graphLayouts: new Map(),
  graphLayoutPromises: new Map(),
  graphLayoutSeq: 0,
  graphWorker: null,
  graphWorkerFailed: false,
  graphWorkerFailedUntil: 0, // Graph Worker 失败后的重试冷却截止时间，过期后允许重建
  graphWorkerSeq: 0,
  graphWorkerPending: new Map(),
  graphWorkerIdleTimer: 0,
  graphReady: false,
  currentVersion: "",
  graphView: {
    visibleNodes: [],
    visibleEdges: [],
    scale: 1,
    tx: 0,
    ty: 0,
    hoveredId: "",
    query: "",
    scope: "global",
    depth: 2,
    showTags: true,
    showKeywords: true,
    showOrphans: false,
    showMissing: true,
    dynamic: localStorage.getItem("graphDynamic") !== "0",
    frame: 0,
    relaxFrame: 0,
    simulationFrame: 0,
    simulationTimer: 0,
    simulationLastTime: 0,
    lastInteraction: 0,
    simulationCache: null,
    motionTime: 0,
    chainUntil: 0,
    reboundUntil: 0,
    reboundAnimation: 0,
    pageActive: true,
    fitted: false,
    physics: {
      repulsion: parseFloat(localStorage.getItem("graphRepulsion")) || 1.25,
      attraction: parseFloat(localStorage.getItem("graphAttraction")) || 1.0,
      breathing: parseFloat(localStorage.getItem("graphBreathing")) || 1.0,
      restore: parseFloat(localStorage.getItem("graphRestore")) || 1.0,
    },
    // 渐进涌现机制：节点多时分批添加到 visibleNodes，每批 emergeBatchSize 个，
    // 每批后触发 chainUntil 让物理模拟把新节点从中心涌现到合适位置，减少一次性加载卡顿。
    emergeQueue: [],          // 待涌现的节点数组
    emergeBatchSize: 80,      // 每批涌现节点数
    emergeTimer: 0,           // setTimeout id
    emergeActive: false,      // 是否正在涌现中
  },
  selectedNode: "",
  selectedFolder: "",
  multiSelected: new Set(),
  sidebarCollapsed: false,
  folderExplicit: false,
  activeWorkspaceId: "",
  openSeq: 0,
  searchSeq: 0,
  searchOffset: 0,
  searchTotal: 0,
  searchLimit: 50,
  searchHistory: [],
  searchLastQuery: "",
  saveSeq: 0,
  createMode: "doc",
  createSubmitting: false,
  expandedFolders: new Set(),
  expandedWorkspaceRoots: new Set(),
  graphDrag: null,
  undo: { stack: [], index: -1, applying: false, lastRecordedAt: 0 },
  deleteTarget: "",
  dragItem: null,
  clipboardItem: null,
  clipboardItems: [],
  workspaces: [],
  defaultWorkspaceId: "default",
  sidebarResize: null,
  syncPreviewScroll: { frame: 0, ratio: 0 },
  lastSavedContent: "",
  toastTimer: 0,
  recentDocs: [],
  secondaryCursors: [],
  immersive: false,
  lightweight: false,
  lowGpuMode: false,
  licenseValidatedAt: 0,
  previewVisible: true,
  editorHidden: false,
  previewBeforeImmersive: true,
  outlineBeforeImmersive: true,
  previewTimer: 0,
  previewLastContent: "",
  previewRenderSeq: 0,
  readerRenderSeq: 0, // 阅读模式渲染序号，防止连续打开文档时过期渲染覆盖最新内容（含搜索打开场景）
  previewPending: null,
  previewAnchors: [],
  editorOutlineVisible: localStorage.getItem("editorOutlineVisible") !== "0",
  lowGpuMode: localStorage.getItem("lowGpuMode") !== "false", // 默认开启低显存
  editorOutlineTimer: 0,
  editorOutlineSeq: 0,
  currentContentBytes: 0,
  largeDocument: false,
  previewAutoHidden: false,
  markdownWorker: null,
  markdownWorkerSeq: 0,
  markdownWorkerPending: new Map(),
  markdownWorkerFailedUntil: 0, // Worker 失败后的重试冷却截止时间，过期后允许重建，避免永久不可恢复
  markdownWorkerFailed: false,
  markdownWorkerIdleTimer: 0,
  markdownCache: new Map(),
  markdownCacheBytes: 0,
  taskSaveQueue: Promise.resolve(),
  autoSave: {
    idleTimer: 0,
    idleCallback: 0,
    maxTimer: 0,
    inFlight: false,
    pending: false,
    composing: false,
  },
  semanticTagPreview: null,
  ai: {
    open: false,
    settings: null,
    status: null,
    messages: [],
    preview: null,
    selection: null,
    transform: null,
    configDirty: false,
    statusTimer: 0,
    chatProvider: "ollama",
  },
  aiInline: {
    visible: false,
    history: [],
    historyIndex: -1,
    inflight: false,
  },
  showSpellcheck: JSON.parse(localStorage.getItem('mt_showSpellcheck') ?? 'true'),
  // 屏幕捕获快捷键开关（默认开启，localStorage 持久化，跨升级保留）
  enableCaptureShortcut: localStorage.getItem('mt_enableCaptureShortcut') !== 'false',
  enableRecordShortcut:  localStorage.getItem('mt_enableRecordShortcut')  !== 'false',
  // 录屏/截图过程中全局 flag，阻断应用内其他 ESC 快捷键
  captureActive: false,
};

// ── 原生录屏（xcap DXGI，零弹窗）状态 ──
let _nativeRec = null; // { active, canvas, ctx, img, recorder, chunks, region, dpr, rafId }

/** 原生录屏：初始化 offscreen Canvas + MediaRecorder */
function _startNativeRecord(region, dpr) {
  if (_nativeRec?.active) return;

  // 目标输出尺寸（CSS 坐标 × DPR = 物理像素）
  const sw = Math.max(1, Math.round(region.w * dpr));
  const sh = Math.max(1, Math.round(region.h * dpr));

  const canvas = document.createElement("canvas");
  canvas.width = Math.min(3840, sw);
  canvas.height = Math.min(2160, sh);
  // captureStream 需要 canvas 处于「视口内 + 可见」才会持续产帧：
  // 未入 DOM / 完全离屏（left:-99999px）/ opacity:0 都会被判定为不可见而停帧 → 录像静止。
  // 因此入 DOM、留在视口内，用 1px + opacity:0.01（非 0）保证参与合成，肉眼不可见。
  canvas.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1;";
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const img = new Image();
  img.crossOrigin = "anonymous";

  const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
    ? "video/webm;codecs=vp8"
    : (MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "");
  if (!mimeType) { showToast("MediaRecorder 无可支持编码"); return false; }

  const destStream = canvas.captureStream(30);
  const recorder = new MediaRecorder(destStream, { mimeType, videoBitsPerSecond: 4_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

  recorder.start(100);

  _nativeRec = {
    active: true,
    canvas, ctx, img, recorder, chunks,
    region, dpr,
    srcW: sw, srcH: sh, // 输出尺寸
    srcX: Math.round(region.x * dpr),
    srcY: Math.round(region.y * dpr),
  };

  // 画一帧黑底占位
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  showToast(`原生录屏已启动 ${region.w}×${region.h}，按 ESC 停止`);
  return true;
}

/** 原生录屏：停止 + 保存文件 */
async function _stopNativeRecord(cancel) {
  const rec = _nativeRec;
  _nativeRec = null;
  if (!rec) return;

  try {
    // 通知 Rust 停止原生录屏
    if (window.__TAURI__?.core?.invoke) {
      try { await window.__TAURI__.core.invoke("api_stop_native_record"); } catch (_) {}
    }
  } catch (_) {}

  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
  await new Promise(r => setTimeout(r, 200)); // 等最后的 dataavailable

  // 清理
  rec.canvas.remove();

  if (cancel || rec.chunks.length === 0) {
    showToast("录屏已取消");
    return;
  }

  const mimeType = rec.recorder.mimeType;
  const blob = new Blob(rec.chunks, { type: mimeType });
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  await saveBlobWithDialog(blob, `recording_${ts}.webm`);
}

const els = {
  appShell: document.querySelector(".app-shell"),
  tree: document.querySelector("#tree"),
  docCount: document.querySelector("#docCount"),
  searchInput: document.querySelector("#searchInput"),
  searchResults: document.querySelector("#searchResults"),
  searchHistoryDropdown: document.querySelector("#searchHistoryDropdown"),
  docPath: document.querySelector("#docPath"),
  docTitle: document.querySelector("#docTitle"),
  readerPanel: document.querySelector("#readerPanel"),
  editorPanel: document.querySelector("#editorPanel"),
  editorBody: document.querySelector(".editor-body"),
  outlineSplitter: document.querySelector("#outlineSplitter"),
  previewSplitter: document.querySelector("#previewSplitter"),
  graphPanel: document.querySelector("#graphPanel"),
  markdownView: document.querySelector("#markdownView"),
  readerOutline: document.querySelector("#readerOutline"),
  editor: document.querySelector("#editor"),
  preview: document.querySelector("#preview"),
  modeToggleBtn: document.querySelector("#modeToggleBtn"),
  graphBtn: document.querySelector("#graphBtn"),
  exportPdfBtn: document.querySelector("#exportPdfBtn"),
  copyWechatBtn: document.querySelector("#copyWechatBtn"),
  deleteBtn: document.querySelector("#deleteBtn"),
  saveBtn: document.querySelector("#saveBtn"),
  focusModeBtn: document.querySelector("#focusModeBtn"),
  lowGpuToggle: document.querySelector("#lowGpuToggle"),
  previewToggleBtn: document.querySelector("#previewToggleBtn"),
  fitGraphBtn: document.querySelector("#fitGraphBtn"),
  graphStats: document.querySelector("#graphStats"),
  graphSearchInput: document.querySelector("#graphSearchInput"),
  graphScope: document.querySelector("#graphScope"),
  graphDepth: document.querySelector("#graphDepth"),
  graphShowTags: document.querySelector("#graphShowTags"),
  graphShowKeywords: document.querySelector("#graphShowKeywords"),
  graphShowOrphans: document.querySelector("#graphShowOrphans"),
  graphShowMissing: document.querySelector("#graphShowMissing"),
  graphZoomOutBtn: document.querySelector("#graphZoomOutBtn"),
  graphZoomInBtn: document.querySelector("#graphZoomInBtn"),
  graphDynamic: document.querySelector("#graphDynamic"),
  graphTooltip: document.querySelector("#graphTooltip"),
  formatBtn: document.querySelector("#formatBtn"),
  canvas: document.querySelector("#graphCanvas"),
  newFolderBtn: document.querySelector("#newFolderBtn"),
  newDocBtn: document.querySelector("#newDocBtn"),
  workspaceBtn: document.querySelector("#workspaceBtn"),
  workspaceSummary: document.querySelector("#workspaceSummary"),
  workspaceModal: document.querySelector("#workspaceModal"),
  workspaceForm: document.querySelector("#workspaceForm"),
  workspacePath: document.querySelector("#workspacePath"),
  workspaceName: document.querySelector("#workspaceName"),
  workspaceList: document.querySelector("#workspaceList"),
  cancelWorkspaceBtn: document.querySelector("#cancelWorkspaceBtn"),
  createModal: document.querySelector("#createModal"),
  createForm: document.querySelector("#createForm"),
  createTitle: document.querySelector("#createTitle"),
  createSummary: document.querySelector("#createSummary"),
  createWorkspaceRow: document.querySelector("#createWorkspaceRow"),
  createWorkspaceChoices: document.querySelector("#createWorkspaceChoices"),
  createName: document.querySelector("#createName"),
  cancelCreateBtn: document.querySelector("#cancelCreateBtn"),
  deleteModal: document.querySelector("#deleteModal"),
  deleteTarget: document.querySelector("#deleteTarget"),
  cancelDeleteBtn: document.querySelector("#cancelDeleteBtn"),
  confirmDeleteBtn: document.querySelector("#confirmDeleteBtn"),
  editorToolbar: document.querySelector("#editorToolbar"),
  editorOutline: document.querySelector("#editorOutline"),
  outlineToggleBtn: document.querySelector("#outlineToggleBtn"),
  headingSelect: document.querySelector("#headingSelect"),
  editorHideBtn: document.querySelector("#editorHideBtn"),
  textColor: document.querySelector("#textColor"),
  bgColor: document.querySelector("#bgColor"),
  fontSize: document.querySelector("#fontSize"),
  sidebarResizer: document.querySelector("#sidebarResizer"),
  sidebarHideBtn: document.querySelector("#sidebarHideBtn"),
  sidebarShowBtn: document.querySelector("#sidebarShowBtn"),
  sidebarPeekZone: document.querySelector("#sidebarPeekZone"),
  wsAccentPicker: document.querySelector("#wsAccentPicker"),
  wsAccentLabel: document.querySelector("#wsAccentLabel"),
  settingsBtn: document.querySelector("#settingsBtn"),
  settingsModal: document.querySelector("#settingsModal"),
  closeSettingsBtn: document.querySelector("#closeSettingsBtn"),
  licenseModal: document.querySelector("#licenseModal"),
  goToLicenseBtn: document.querySelector("#goToLicenseBtn"),
  machineCodeDisplay: document.querySelector("#machineCodeDisplay"),
  copyMachineCodeBtn: document.querySelector("#copyMachineCodeBtn"),
  licenseKeyInput: document.querySelector("#licenseKeyInput"),
  activateLicenseBtn: document.querySelector("#activateLicenseBtn"),
  licenseStatus: document.querySelector("#licenseStatus"),
  licenseUnactivated: document.querySelector("#licenseUnactivated"),
  licenseActivated: document.querySelector("#licenseActivated"),
  activatedMachineCode: document.querySelector("#activatedMachineCode"),
  licenseExpiry: document.querySelector("#licenseExpiry"),
  licenseExpiryRow: document.querySelector("#licenseExpiryRow"),
  licenseWarning: document.querySelector("#licenseWarning"),
  deactivateLicenseBtn: document.querySelector("#deactivateLicenseBtn"),
  aboutVersion: document.querySelector("#aboutVersion"),
  aboutDate: document.querySelector("#aboutDate"),
  aboutReleaseNotes: document.querySelector("#aboutReleaseNotes"),
  checkUpdateBtn: document.querySelector("#checkUpdateBtn"),
  kmReviewDays: document.querySelector("#kmReviewDays"),
  kmEnableReminder: document.querySelector("#kmEnableReminder"),
  kmRefreshBtn: document.querySelector("#kmRefreshBtn"),
  kmStatus: document.querySelector("#kmStatus"),
  kmStats: document.querySelector("#kmStats"),
  kmHealthScore: document.querySelector("#kmHealthScore"),
  kmMissingTagsCount: document.querySelector("#kmMissingTagsCount"),
  kmMissingTagsList: document.querySelector("#kmMissingTagsList"),
  kmMissingLinksCount: document.querySelector("#kmMissingLinksCount"),
  kmMissingLinksList: document.querySelector("#kmMissingLinksList"),
  kmStaleCount: document.querySelector("#kmStaleCount"),
  kmStaleList: document.querySelector("#kmStaleList"),
  themeChoices: document.querySelector("#themeChoices"),
  bgImageInput: document.querySelector("#bgImageInput"),
  imageTextMode: document.querySelector("#imageTextMode"),
  pickImageColorBtn: document.querySelector("#pickImageColorBtn"),
  glowAccentRow: document.querySelector("#glowAccentRow"),
  glowAccentColor: document.querySelector("#glowAccentColor"),
  resetGlowAccentBtn: document.querySelector("#resetGlowAccentBtn"),
  graphRepulsion: document.querySelector("#graphRepulsion"),
  graphRepulsionValue: document.querySelector("#graphRepulsionValue"),
  graphAttraction: document.querySelector("#graphAttraction"),
  graphAttractionValue: document.querySelector("#graphAttractionValue"),
  graphBreathing: document.querySelector("#graphBreathing"),
  graphBreathingValue: document.querySelector("#graphBreathingValue"),
  graphRestore: document.querySelector("#graphRestore"),
  graphRestoreValue: document.querySelector("#graphRestoreValue"),
  resetGraphPhysicsBtn: document.querySelector("#resetGraphPhysicsBtn"),
  globalFontSize: document.querySelector("#globalFontSize"),
  globalFontSizeValue: document.querySelector("#globalFontSizeValue"),
  docFontSize: document.querySelector("#docFontSize"),
  docFontSizeValue: document.querySelector("#docFontSizeValue"),
  windowZoom: document.querySelector("#windowZoom"),
  windowZoomValue: document.querySelector("#windowZoomValue"),
  globalFontFamily: document.querySelector("#globalFontFamily"),
  mdColorHeading: document.querySelector("#mdColorHeading"),
  mdColorLink: document.querySelector("#mdColorLink"),
  mdColorCode: document.querySelector("#mdColorCode"),
  mdColorQuote: document.querySelector("#mdColorQuote"),
  mdColorTable: document.querySelector("#mdColorTable"),
  mdColorTag: document.querySelector("#mdColorTag"),
  hlColorKeyword: document.querySelector("#hlColorKeyword"),
  hlColorString: document.querySelector("#hlColorString"),
  hlColorComment: document.querySelector("#hlColorComment"),
  hlColorNumber: document.querySelector("#hlColorNumber"),
  hlColorTitle: document.querySelector("#hlColorTitle"),
  hlColorType: document.querySelector("#hlColorType"),
  hlColorBuiltin: document.querySelector("#hlColorBuiltin"),
  hlColorVariable: document.querySelector("#hlColorVariable"),
  hlColorAttr: document.querySelector("#hlColorAttr"),
  hlColorTag: document.querySelector("#hlColorTag"),
  hlColorOperator: document.querySelector("#hlColorOperator"),
  hlColorMeta: document.querySelector("#hlColorMeta"),
  resetCodeHighlightBtn: document.querySelector("#resetCodeHighlightBtn"),
  resetMdColorBtn: document.querySelector("#resetMdColorBtn"),
  shareLinkModal: document.querySelector("#shareLinkModal"),
  shareDocLabel: document.querySelector("#shareDocLabel"),
  shareTtlSelect: document.querySelector("#shareTtlSelect"),
  shareResult: document.querySelector("#shareResult"),
  shareUrlInput: document.querySelector("#shareUrlInput"),
  shareCopyBtn: document.querySelector("#shareCopyBtn"),
  shareStatus: document.querySelector("#shareStatus"),
  shareList: document.querySelector("#shareList"),
  shareRevokeBtn: document.querySelector("#shareRevokeBtn"),
  shareGenBtn: document.querySelector("#shareGenBtn"),
  shareCloseBtn: document.querySelector("#shareCloseBtn"),
  defaultWorkspaceChoices: document.querySelector("#defaultWorkspaceChoices"),
  screenshotSaveChoices: document.querySelector("#screenshotSaveChoices"),
  pdfShowDate: document.querySelector("#pdfShowDate"),
  pdfShowAuthor: document.querySelector("#pdfShowAuthor"),
  pdfAuthorText: document.querySelector("#pdfAuthorText"),
  pdfShowFooter: document.querySelector("#pdfShowFooter"),
  pdfFooterText: document.querySelector("#pdfFooterText"),
  pdfWatermarkText: document.querySelector("#pdfWatermarkText"),
  pdfSettingsStatus: document.querySelector("#pdfSettingsStatus"),
  browseFolderBtn: document.querySelector("#browseFolderBtn"),
  fileBrowser: document.querySelector("#fileBrowser"),
  browserFullPath: document.querySelector("#browserFullPath"),
  browserFavorites: document.querySelector("#browserFavorites"),
  browserRoots: document.querySelector("#browserRoots"),
  browserRootsGroup: document.querySelector("#browserRootsGroup"),
  browserSearchHint: document.querySelector("#browserSearchHint"),
  browserBreadcrumbs: document.querySelector("#browserBreadcrumbs"),
  browserUpBtn: document.querySelector("#browserUpBtn"),
  browserGrid: document.querySelector("#browserGrid"),
  browserEmpty: document.querySelector("#browserEmpty"),
  browserCurrent: document.querySelector("#browserCurrent"),
  browserSelectBtn: document.querySelector("#browserSelectBtn"),
  normalizeMdBtn: document.querySelector("#normalizeMdBtn"),
  normalizeProgress: document.querySelector("#normalizeProgress"),
  normalizeStatus: document.querySelector("#normalizeStatus"),
  normalizeMdModal: document.querySelector("#normalizeMdModal"),
  normalizeWorkspaceList: document.querySelector("#normalizeWorkspaceList"),
  normalizeExtensionChoices: document.querySelector("#normalizeExtensionChoices"),
  cancelNormalizeMdBtn: document.querySelector("#cancelNormalizeMdBtn"),
  confirmNormalizeMdBtn: document.querySelector("#confirmNormalizeMdBtn"),
  normalizeStatus: document.querySelector("#normalizeStatus"),
  semanticTagsBtn: document.querySelector("#semanticTagsBtn"),
  semanticTagsStatus: document.querySelector("#semanticTagsStatus"),
  semanticTagsModal: document.querySelector("#semanticTagsModal"),
  semanticTagsMax: document.querySelector("#semanticTagsMax"),
  semanticTagsPreview: document.querySelector("#semanticTagsPreview"),
  cancelSemanticTagsBtn: document.querySelector("#cancelSemanticTagsBtn"),
  applySemanticTagsBtn: document.querySelector("#applySemanticTagsBtn"),
  toast: document.querySelector("#toast"),
  printRoot: document.querySelector("#printRoot"),
  recentDocs: document.querySelector("#recentDocs"),
  aiBtn: document.querySelector("#aiBtn"),
  aiDrawer: document.querySelector("#aiDrawer"),
  aiCloseBtn: document.querySelector("#aiCloseBtn"),
  aiStatusBadge: document.querySelector("#aiStatusBadge"),
  aiScope: document.querySelector("#aiScope"),
  aiClearBtn: document.querySelector("#aiClearBtn"),
  aiRewriteBtn: document.querySelector("#aiRewriteBtn"),
  aiMessages: document.querySelector("#aiMessages"),
  aiForm: document.querySelector("#aiForm"),
  aiQuestion: document.querySelector("#aiQuestion"),
  aiSendBtn: document.querySelector("#aiSendBtn"),
  aiBaseUrl: document.querySelector("#aiBaseUrl"),
  aiEmbeddingModel: document.querySelector("#aiEmbeddingModel"),
  aiChatModel: document.querySelector("#aiChatModel"),
  aiProviderChoices: document.querySelector("#aiProviderChoices"),
  aiDeepseekApiKey: document.querySelector("#aiDeepseekApiKey"),
  aiDeepseekBaseUrl: document.querySelector("#aiDeepseekBaseUrl"),
  aiDeepseekChatModel: document.querySelector("#aiDeepseekChatModel"),
  aiPptBtn: document.querySelector("#aiPptBtn"),
  aiModelChoices: document.querySelector("#aiModelChoices"),
  aiTestBtn: document.querySelector("#aiTestBtn"),
  aiSaveBtn: document.querySelector("#aiSaveBtn"),
  aiReindexBtn: document.querySelector("#aiReindexBtn"),
  aiDisableEmbeddingBtn: document.querySelector("#aiDisableEmbeddingBtn"),
  editorAiDialog: document.querySelector("#editorAiDialog"),
  editorAiDialogInput: document.querySelector("#editorAiDialogInput"),
  editorAiDialogSubmit: document.querySelector("#editorAiDialogSubmit"),
  aiEditHintToggle: document.querySelector("#aiEditHintToggle"),
  aiEditHintDelay: document.querySelector("#aiEditHintDelay"),
  aiSettingsStatus: document.querySelector("#aiSettingsStatus"),
  aiIndexMode: document.querySelector("#aiIndexMode"),
  aiIndexCount: document.querySelector("#aiIndexCount"),
  aiIndexStorage: document.querySelector("#aiIndexStorage"),
  aiIndexProgressBar: document.querySelector("#aiIndexProgressBar"),
  aiIndexProgressText: document.querySelector("#aiIndexProgressText"),
  aiSelectionMenu: document.querySelector("#aiSelectionMenu"),
  aiTransformModal: document.querySelector("#aiTransformModal"),
  aiTransformTitle: document.querySelector("#aiTransformTitle"),
  aiTransformSource: document.querySelector("#aiTransformSource"),
  aiTransformResult: document.querySelector("#aiTransformResult"),
  aiTransformInstruction: document.querySelector("#aiTransformInstruction"),
  aiTransformTargetLang: document.querySelector("#aiTransformTargetLang"),
  aiTransformTargetLangWrap: document.querySelector("#aiTransformTargetLangWrap"),
  aiTransformDocName: document.querySelector("#aiTransformDocName"),
  aiTransformCloseBtn: document.querySelector("#aiTransformCloseBtn"),
  aiTransformCancelBtn: document.querySelector("#aiTransformCancelBtn"),
  aiTransformGenerateBtn: document.querySelector("#aiTransformGenerateBtn"),
  aiTransformInsertBtn: document.querySelector("#aiTransformInsertBtn"),
  aiTransformCreateBtn: document.querySelector("#aiTransformCreateBtn"),
  standardizeFrontmatterBtn: document.querySelector("#standardizeFrontmatterBtn"),
  createAgentPolicyBtn: document.querySelector("#createAgentPolicyBtn"),
  agentPolicyStatus: document.querySelector("#agentPolicyStatus"),
  frontmatterModal: document.querySelector("#frontmatterModal"),
  frontmatterBefore: document.querySelector("#frontmatterBefore"),
  frontmatterAfter: document.querySelector("#frontmatterAfter"),
  cancelFrontmatterBtn: document.querySelector("#cancelFrontmatterBtn"),
  applyFrontmatterBtn: document.querySelector("#applyFrontmatterBtn"),
  editorSearchPopup: document.querySelector("#editorSearchPopup"),
  editorSearchInput: document.querySelector("#editorSearchInput"),
  editorSearchResults: document.querySelector("#editorSearchResults"),
  editorSearchCount: document.querySelector("#editorSearchCount"),
  editorSearchClose: document.querySelector("#editorSearchClose"),
  editorSearchReplace: document.querySelector("#editorSearchReplace"),
  editorSearchReplaceAll: document.querySelector("#editorSearchReplaceAll"),
  statusDocNameText: document.querySelector("#statusDocNameText"),
  statusWordCountText: document.querySelector("#statusWordCountText"),
  statusCursorText: document.querySelector("#statusCursorText"),
  statusLastSaveText: document.querySelector("#statusLastSaveText"),
  statusCreatedText: document.querySelector("#statusCreatedText"),
  statusSystemTimeText: document.querySelector("#statusSystemTimeText"),
  statusPomodoro: document.querySelector("#statusPomodoro"),
  statusPomodoroText: document.querySelector("#statusPomodoroText"),
  importModal: document.querySelector("#importModal"),
  importDropZone: document.querySelector("#importDropZone"),
  importFileInput: document.querySelector("#importFileInput"),
  importFileList: document.querySelector("#importFileList"),
  closeImportBtn: document.querySelector("#closeImportBtn"),
  cancelImportBtn: document.querySelector("#cancelImportBtn"),
  browseImportBtn: document.querySelector("#browseImportBtn"),
  sysPickImportBtn: document.querySelector("#sysPickImportBtn"),
  confirmImportBtn: document.querySelector("#confirmImportBtn"),
  insertVideoBtn: document.querySelector("#insertVideoBtn"),
  videoFileInput: document.querySelector("#videoFileInput"),
};

els.editor = createMarkdownEditor(els.editor);
// 沉浸式渲染（所见即所得）：把已有的纯函数 renderMarkdown 作为渲染器注入编辑器核心。
// 编辑器默认不启用该渲染，仅当进入沉浸模式时才热开启，退出即关闭，其它功能不受影响。
try {
  els.editor.injectRenderer?.((source) => renderMarkdown(String(source ?? "")));
  // 渲染结果为 HTML 字符串，KaTeX 公式 / Mermaid 图表 / 代码高亮必须在真实 DOM
  // 挂载后异步完成 —— 复用与预览完全相同的后处理链路，避免两套渲染逻辑分叉。
  els.editor.injectWidgetMountHook?.((container) => {
    try { renderChartsInPreview(container); } catch (_) {}
    try { renderMathInPreview(container); } catch (_) {}
    try { processJsonCodeBlocks(container); } catch (_) {}
    try { highlightCodeBlocks(container); } catch (_) {}
  });
} catch (_) {}

// 沉浸渲染结果里的外链点击桥。editor-core.js（编辑器核心）不认识宿主的路由与
// Tauri IPC，只暴露一个约定好的全局函数，把「怎么打开外链」交给宿主决定。
// 策略与预览栏一致：http/https/mailto/tel 一律交给系统默认浏览器，
// 避免 WebView 内部跳转导致当前页签离开应用。
window.__mtOpenExternal = async function (url) {
  const href = String(url || "").trim();
  if (!/^(https?:|mailto:|tel:)/i.test(href)) return;
  try {
    await api.post("/api/open-url", { url: href });
  } catch (_) {
    // 失败回退：新标签打开，避免当前页签被替换离开应用
    window.open(href, "_blank", "noopener,noreferrer");
  }
};


if (els.graphDynamic) els.graphDynamic.checked = state.graphView.dynamic;

let _placeholderIdleTimer = null;

function _cancelPlaceholderTimer() {
  if (_placeholderIdleTimer) {
    clearTimeout(_placeholderIdleTimer);
    _placeholderIdleTimer = null;
  }
}

function _isCursorLineBlank() {
  const value = els.editor.value || "";
  const cursorPos = els.editor.selectionStart ?? 0;
  const lineStart = value.lastIndexOf("\n", cursorPos - 1) + 1;
  const lineEndIdx = value.indexOf("\n", cursorPos);
  const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
  const lineText = value.substring(lineStart, lineEnd);
  return lineText.trim().length === 0;
}

function _showPlaceholder() {
  const placeholder = document.getElementById("editorPlaceholder");
  if (!placeholder) return;
  if (state.mode !== "edit" || !state.currentPath) return;
  if (!_isCursorLineBlank()) return;
  const view = els.editor.view;
  if (!view) return;
  const cursorPos = els.editor.selectionStart ?? 0;
  const editorEl = document.getElementById("editor");
  if (!editorEl) return;
  const editorRect = editorEl.getBoundingClientRect();
  try {
    const coords = view.coordsAtPos(cursorPos);
    if (coords) {
      placeholder.style.top = `${coords.top - editorRect.top + 2}px`;
      placeholder.style.left = `${coords.left - editorRect.left + 8}px`;
      placeholder.style.right = "8px";
      placeholder.style.display = "block";
    } else {
      placeholder.style.display = "block";
    }
  } catch (e) {
    placeholder.style.display = "block";
  }
  requestAnimationFrame(() => {
    placeholder.classList.add("visible");
  });
}

function updateEditorPlaceholder() {
  const placeholder = document.getElementById("editorPlaceholder");
  if (!placeholder) return;
  const cursorLineBlank = _isCursorLineBlank();
  const shouldShow = state.mode === "edit" && cursorLineBlank && !!state.currentPath;
  _cancelPlaceholderTimer();
  if (!shouldShow) {
    placeholder.classList.remove("visible");
    placeholder.style.display = "none";
    return;
  }
  if (placeholder.classList.contains("visible")) {
    placeholder.classList.remove("visible");
    placeholder.style.display = "none";
  }
  _placeholderIdleTimer = setTimeout(() => {
    _showPlaceholder();
  }, 5000);
}

els.editor.addEventListener("input", () => {
  updateEditorPlaceholder();
  updateStatusWordCount();
});

els.editor.addEventListener("keyup", (e) => {
  if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"].includes(e.key)) {
    updateEditorPlaceholder();
    updateStatusCursor();
  }
});

els.editor.addEventListener("click", () => {
  updateEditorPlaceholder();
  updateStatusCursor();
});

const _editorPlaceholderEl = document.createElement("div");
_editorPlaceholderEl.id = "editorPlaceholder";
_editorPlaceholderEl.className = "cm-placeholder";
_editorPlaceholderEl.innerHTML = '试试 <span class="kbd">Ctrl U</span> 用AI智能检索，<span class="kbd">Ctrl I</span> 与AI一起编辑文档';
_editorPlaceholderEl.style.position = "absolute";
_editorPlaceholderEl.style.pointerEvents = "none";
_editorPlaceholderEl.style.zIndex = "5";
_editorPlaceholderEl.style.whiteSpace = "pre-wrap";
_editorPlaceholderEl.style.display = "none";
document.getElementById("editor")?.appendChild(_editorPlaceholderEl);

// ==========================================================
// Tauri IPC <-> HTTP shunt (fetchOrInvoke 分流器)
// Tauri env prefers IPC for 4~25x latency reduction.
// Non-Tauri / non-mapped paths fall back to fetch.
// ==========================================================

function parseQuery(qs) {
  const out = {};
  if (!qs) return out;
  const s = qs.charAt(0) === "?" ? qs.slice(1) : qs;
  s.split("&").forEach(part => {
    if (!part) return;
    const eq = part.indexOf("=");
    const k = eq === -1 ? part : part.slice(0, eq);
    const v = eq === -1 ? "" : decodeURIComponent(part.slice(eq + 1));
    out[k] = v;
  });
  return out;
}

const IPC_ROUTE_MAP = (() => {
  const M = { GET: Object.create(null), POST: Object.create(null) };
  function add(method, p, cmd, argF) { M[method][p] = { cmd, argF }; }
  add("GET",  "/api/health",                "api_health",               () => ({}));
  // days 在 query 里是字符串；Tauri IPC 按 JSON 反序列化 Option<u32>，字符串会报类型错误，
  // 故此处显式转数字（NaN 会被 JSON.stringify 写成 null → 后端取 None → 默认 30）。
  add("GET",  "/api/knowledge/health",      "api_knowledge_health",     q => ({ days: q.days ? Number(q.days) : undefined }));
  add("GET",  "/api/version",               "api_get_version",          q => ({ refresh: q.refresh }));
  add("GET",  "/api/system-paths",          "api_get_system_paths",     () => ({}));
  add("GET",  "/api/workspaces",            "api_get_workspaces",       () => ({}));
  add("POST", "/api/workspaces/add",        "api_add_workspace",        p => ({ path: String(p.path||""), name: p.name }));
  add("POST", "/api/workspaces/remove",     "api_remove_workspace",     p => ({ id: String(p.id) }));
  add("POST", "/api/workspaces/rename",     "api_rename_workspace",     p => ({ id: String(p.id), name: String(p.name) }));
  add("POST", "/api/workspaces/set-default","api_set_default_workspace",p => ({ id: String(p.id) }));
  add("POST", "/api/workspaces/show",       "api_show_workspace",       p => ({ id: String(p.id), visible: p.visible === undefined ? undefined : Boolean(p.visible) }));
  add("POST", "/api/workspaces/set-md-only","api_set_md_only",          p => ({ id: String(p.id), md_only: p.mdOnly === undefined ? undefined : Boolean(p.mdOnly) }));
  add("GET",  "/api/tree",                  "api_get_tree",             q => ({ refresh: q.refresh === "1" ? "1" : "" }));
  add("POST", "/api/refresh-cache",         "api_refresh_cache",        () => ({}));
  add("GET",  "/api/files",                 "api_list_files",           () => ({}));
  add("POST", "/api/file/read",             "api_read_file",            p => ({ path: String(p.path) }));
  add("POST", "/api/file/save",             "api_save_file",            p => ({ path: String(p.path), content: String(p.content), origin: p.origin }));
  add("POST", "/api/file/delete",           "api_delete_file",          p => ({ path: String(p.path) }));
  add("GET",  "/api/doc",                   "api_get_doc",              q => ({ path: String(q.path||""), force: q.force }));
  add("GET",  "/api/doc-check",             "api_check_doc",            q => ({ path: String(q.path||"") }));
  // origin 缺省时 JSON.stringify 会丢掉该键 → 后端 Option<String> 取 None（人类编辑路径不受影响）。
  // 仅当 origin === "ai"（AI 生成内容后写盘）才触发工作区规则（.mytemple/AGENTS.md）校验。
  add("POST", "/api/save",                  "api_save_doc",             p => ({ path: String(p.path), content: String(p.content), baseHash: p.baseHash, origin: p.origin, encoding: p.encoding }));
  add("POST", "/api/delete",                "api_delete_docs",          p => ({ path: p.path }));
  add("POST", "/api/create-folder",         "api_create_folder",        p => ({ parent: String(p.parent), name: String(p.name) }));
  add("POST", "/api/create-doc",            "api_create_document",      p => ({ parent: String(p.parent), name: String(p.name) }));
  add("GET",  "/api/search",                "api_search",               q => ({ q: String(q.q||"") }));
  add("GET",  "/api/graph",                 "api_get_graph",            () => ({}));
  add("POST", "/api/move",                  "api_move_entry",           p => ({ source: String(p.source), targetFolder: String(p.targetFolder||"") }));
  add("POST", "/api/copy",                  "api_copy_entry",           p => ({ source: String(p.source), targetFolder: String(p.targetFolder||"") }));
  add("POST", "/api/rename",                "api_rename_entry",         p => ({ path: String(p.path), newName: String(p.newName) }));
  add("GET",  "/api/frontmatter",           "api_get_frontmatter",      q => ({ path: String(q.path||"") }));
  add("POST", "/api/frontmatter/preview",   "api_preview_frontmatter",  p => ({ path: String(p.path), metadata: p.metadata }));
  add("POST", "/api/frontmatter/apply",     "api_apply_frontmatter",    p => ({ path: String(p.path), metadata: p.metadata, baseHash: String(p.baseHash||""), confirmed: p.confirmed === undefined ? undefined : Boolean(p.confirmed) }));
  add("POST", "/api/open-folder",           "api_open_folder",          p => ({ path: String(p.path) }));
  add("POST", "/api/open-url",              "api_open_url",             p => ({ url: String(p.url) }));
  add("POST", "/api/browse-folder",         "api_browse_folder",        () => ({}));
  // 渲染自愈：强制 WebView2 重新合成一帧（修复合成层丢失白屏，详见 lib.rs nudge_webview_composition）
  add("POST", "/api/window/nudge",          "api_window_nudge",         () => ({}));
  // 低显存模式：切 WebView2 MemoryUsageTargetLevel（LOW/NORMAL），削减解码图/光栅/GPU 缓存
  add("POST", "/api/memory/target",         "api_memory_target",        p => ({ low: Boolean(p.low) }));
  add("GET",  "/api/license/status",        "api_license_status",       () => ({}));
  add("GET",  "/api/license/check",         "api_license_check",        () => ({}));
  add("POST", "/api/license/activate",      "api_license_activate",     p => ({ licenseKey: String(p.licenseKey || p.license_key || "") }));
  add("POST", "/api/license/deactivate",    "api_license_deactivate",   () => ({}));
  return M;
})();

async function fetchOrInvoke(method, urlPath, payload) {
  const qIdx = urlPath.indexOf("?");
  const barePath = qIdx === -1 ? urlPath : urlPath.slice(0, qIdx);
  const query = qIdx === -1 ? {} : parseQuery(urlPath.slice(qIdx + 1));
  const route = IPC_ROUTE_MAP[method] && IPC_ROUTE_MAP[method][barePath];

  // 关键判断：只有在 asset:// 协议（Tauri 原生模式）下才尝试走 IPC。
  // External URL（http://127.0.0.1 / localhost）模式下，即使 withGlobalTauri=true，
  // WebView 可能因 Tauri 安全沙箱限制无法调用 IPC 命令，强制走 HTTP 更可靠。
  const isAssetProto = window.location.protocol === "asset:";
  const hasInvoke = isAssetProto && !!(window.__TAURI__ && (window.__TAURI__.core && window.__TAURI__.core.invoke || window.__TAURI__.invoke));

  if (route && hasInvoke) {
    const args = route.argF(method === "GET" ? query : (payload || {}));
    try {
      return await tauriInvoke(route.cmd, args);
    } catch (err) {
      const msg = typeof err === "string" ? err : (err && err.message ? err.message : String(err));
      const code = err && typeof err === "object" ? (err.code || null) : null;
      if (code === "LICENSE_REQUIRED" || (msg && msg.indexOf("LICENSE_REQUIRED") !== -1)) {
        window.dispatchEvent(new CustomEvent("license-required", { detail: { code: code || "LICENSE_REQUIRED", error: msg } }));
      } else if (code === "LICENSE_TEMPORARY") {
        console.warn("License temporarily unavailable:", msg);
      }
      throw new Error(msg);
    }
  }
  let finalUrl = urlPath;
  const init = { cache: "no-store" };
  if (method === "GET") {
    finalUrl = finalUrl + (qIdx === -1 ? "?" : "&") + "_license=" + Date.now();
  } else {
    init.method = "POST";
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(payload !== undefined ? payload : {});
  }
  const response = await fetch(finalUrl, init);
  if (!response.ok) {
    const body = await response.text();
    let detail = {};
    try { detail = JSON.parse(body); } catch (_e) {}
    if (response.status === 403 && detail.code === "LICENSE_REQUIRED") {
      window.dispatchEvent(new CustomEvent("license-required", { detail }));
    } else if (response.status === 503 && detail.code === "LICENSE_TEMPORARY") {
      console.warn("License temporarily unavailable:", detail.error);
    }
    throw new Error(detail.error || body);
  }
  return response.json();
}

const api = {
  async get(path) { return fetchOrInvoke("GET", path); },
  async post(path, payload) { return fetchOrInvoke("POST", path, payload); },
};

function applyPaperTexture() {
  const existing = document.getElementById("paper-texture-style");
  if (existing?.dataset.ready === "1") return;
  const url = getPaperBackgroundUrl();
  if (!url) return;
  const ruleId = "paper-texture-style";
  let styleEl = document.getElementById(ruleId);
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = ruleId;
    document.head.appendChild(styleEl);
  }
  // --paper-panel 历史上用于面板底纹，但全项目已无任何规则消费它（grep 仅此处赋值）。
  // 之前每次进入护眼主题都要生成一张 512² 无缝纹理并把 base64 写进 <style> 文本
  // （约 300KB 字符串 + 一次 512² 画布生成）——纯属白费，这里不再生成。
  const panelVal = "none";
  // 纸张背景已由「视口级大图拉伸」改为「无缝小 tile 平铺」（见 modules/paper-texture.js）。
  // CSS size 取与原图 1:1 的像素尺寸，保证颗粒粗细与旧版观感一致（默认不缩放）。
  // 探测开关 ?size= 时退回旧语义：大图填满视口且不重复。
  let tileMode = true;
  try { tileMode = !new URLSearchParams(window.location.search).get("size"); } catch (_) {}
  const PAPER_TILE_CSS_SIZE = 512;
  styleEl.textContent = `
  body[data-theme="eye"] {
    --paper-bg: url("${url}");
    --paper-panel: ${panelVal};
    --paper-bg-size: ${tileMode ? `${PAPER_TILE_CSS_SIZE}px ${PAPER_TILE_CSS_SIZE}px` : "100% 100%"};
    --paper-bg-repeat: ${tileMode ? "repeat" : "no-repeat"};
    background-color: #f3f1e7;
    background-image:
      var(--paper-bg),
      radial-gradient(ellipse 55% 85% at 10% 0%, rgba(136, 169, 86, 0.12), transparent 60%),
      radial-gradient(ellipse 60% 85% at 92% 12%, rgba(223, 233, 203, 0.22), transparent 65%),
      radial-gradient(ellipse 70% 60% at 15% 90%, rgba(215, 224, 186, 0.14), transparent 60%),
      linear-gradient(90deg, rgba(229, 223, 201, 0.65) 0%, rgba(236, 231, 214, 0.42) 40%, rgba(241, 237, 226, 0.22) 72%, transparent 100%);
    background-size: var(--paper-bg-size), cover, cover, cover, cover;
    background-repeat: var(--paper-bg-repeat), no-repeat, no-repeat, no-repeat, no-repeat;
    background-attachment: fixed, fixed, fixed, fixed, fixed;
  }
  body[data-theme="eye"]::after {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 9999;
    background:
      radial-gradient(ellipse 80% 60% at 50% 50%, transparent 68%, rgba(45, 55, 41, 0.04) 100%);
  }
  body[data-theme="eye"] .app-shell,
  body[data-theme="eye"] .sidebar,
  body[data-theme="eye"] .topbar,
  body[data-theme="eye"] .editor-body,
  body[data-theme="eye"] .reader-panel,
  body[data-theme="eye"] .graph-panel,
  body[data-theme="eye"] #editor,
  body[data-theme="eye"] #preview {
    background-color: transparent !important;
    background-image: none !important;
    background-size: auto !important;
    background-repeat: auto !important;
    background-attachment: auto !important;
    border-right: none !important;
    box-shadow: none !important;
  }
  body[data-theme="eye"] .editor-toolbar,
  body[data-theme="eye"] .graph-tools {
    background-color: transparent !important;
    background-image: none !important;
  }
  body[data-theme="eye"] ::-webkit-scrollbar-thumb {
    background: rgba(120, 141, 87, 0.20);
  }
  body[data-theme="eye"] ::-webkit-scrollbar-track {
    background: transparent;
  }
`;
  styleEl.dataset.ready = "1";
}

/**
 * Toast 通知（支持字符串 / 对象两种签名，向前兼容）。
 *   showToast("hello")                                 —— 旧调用：1.8s 文本 toast（保持不破坏）
 *   showToast({ message, title, duration, actions, canClose, kind, path })
 *     - message:   string，主消息
 *     - title:     string，可选粗体标题（默认"提示"，path 存在时默认"已保存"）
 *     - path:      string，可选完整绝对路径（以可复制的等宽小字块显示）
 *     - duration:  number, ms。默认：有 actions = 10000；否则 = 2400。
 *     - kind:      "ok" | "warn" | "error"，边框色（可选）
 *     - canClose:  bool，默认 true（显示右上角 ×）
 *     - actions:   [{label, onClick, primary, dismissAfter?:true|ms, disabled?}]，最多建议 2~3 个
 *                  onClick 返回 true 则不自动关闭；dismissAfter=true 点击后即关闭。
 */
window.showToast = showToast;
function showToast(arg) {
  clearTimeout(state.toastTimer);
  state.toastTimer = null;

  // 兼容旧签名：单字符串
  let opts = arg;
  if (typeof arg === "string") {
    opts = { message: arg, duration: 1800, canClose: false };
  }
  opts = opts || {};
  const {
    message = "",
    title = (opts.path ? "已保存" : "提示"),
    path = "",
    duration = (Array.isArray(opts.actions) && opts.actions.length ? 10000 : 2400),
    kind = (opts.path ? "ok" : ""),
    canClose = true,
    actions = [],
  } = opts;

  const toast = els.toast;
  toast.className = "toast";
  if (kind && ["ok", "warn", "error"].includes(kind)) {
    toast.classList.add(`kind-${kind}`);
  }

  const safeText = (s) => (s == null ? "" : String(s));
  const esc = (s) => safeText(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  let html = "";
  html += '<div class="toast-head">';
  html += '<div style="flex:1;min-width:0;">';
  if (title) html += `<div class="toast-title">${esc(title)}</div>`;
  if (message) html += `<div class="toast-message">${esc(message)}</div>`;
  if (path) html += `<div class="toast-path" title="点击复制" data-copy="${esc(path)}">${esc(path)}</div>`;
  html += '</div>';
  if (canClose) html += `<button type="button" class="toast-close" aria-label="关闭" data-toast-close="1">×</button>`;
  html += '</div>';

  if (Array.isArray(actions) && actions.length) {
    html += '<div class="toast-actions">';
    actions.forEach((act, idx) => {
      if (!act || typeof act.label !== "string") return;
      const cls = ["toast-action", act.primary ? "primary" : ""].filter(Boolean).join(" ");
      const dis = act.disabled ? " disabled" : "";
      html += `<button type="button" class="${cls}"${dis} data-toast-action="${idx}">${esc(act.label)}</button>`;
    });
    html += '</div>';
  }

  toast.innerHTML = html;
  toast.classList.remove("hidden");

  // 事件绑定（闭包捕获 actions）
  const close = () => {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
    toast.classList.add("hidden");
    toast.innerHTML = "";
    toast.className = "toast hidden";
  };
  state._toastClose = close;

  const handleClick = (e) => {
    const tgt = e.target;
    if (!(tgt instanceof Element)) return;
    // 路径块：点击复制
    if (tgt.matches("[data-copy]")) {
      const v = tgt.getAttribute("data-copy") || "";
      try {
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(v).catch(() => {});
        } else {
          const ta = document.createElement("textarea");
          ta.value = v; ta.style.position = "fixed"; ta.style.left = "-9999px";
          document.body.appendChild(ta); ta.select();
          try { document.execCommand("copy"); } catch (_) {}
          document.body.removeChild(ta);
        }
        const old = tgt.textContent;
        tgt.textContent = "✓ 已复制路径";
        setTimeout(() => { try { tgt.textContent = old; } catch (_) {} }, 1200);
      } catch (_) {}
      return;
    }
    // 关闭按钮
    if (tgt.matches("[data-toast-close]")) { close(); return; }
    // action 按钮
    const actAttr = tgt.getAttribute("data-toast-action");
    if (actAttr != null) {
      const idx = Number(actAttr);
      const act = (Array.isArray(actions) ? actions[idx] : null);
      if (!act || act.disabled) return;
      let keepOpen = false;
      try {
        if (typeof act.onClick === "function") {
          const r = act.onClick();
          if (r === true) keepOpen = true;
        }
      } catch (err) { console.error("[toast action]", err); }
      const dismiss = act.dismissAfter;
      if (!keepOpen) {
        if (typeof dismiss === "number") {
          state.toastTimer = setTimeout(close, Math.max(0, dismiss));
        } else {
          close();
        }
      }
      return;
    }
  };
  toast.removeEventListener("click", state._toastHandler || (() => {}));
  state._toastHandler = handleClick;
  toast.addEventListener("click", handleClick);

  if (duration > 0) {
    state.toastTimer = setTimeout(close, duration);
  }
}

/** 方便统一调用：另存为成功后 1 个 path toast（打开文件 / 在文件夹中查看） */
function showSavedAsToast({ path, formatName = "文档", extraActions = [] }) {
  if (!path) return;
  // External URL 模式（http://127.0.0.1 / localhost）通过后端 HTTP endpoint 执行原生操作；
  // asset:// 模式（Tauri 原生）直接 IPC。
  const isAssetProto = window.location.protocol === "asset:";
  const actions = [
    {
      label: "打开文件", primary: true, dismissAfter: true,
      async onClick() {
        try {
          if (isAssetProto && window.__TAURI__?.core?.invoke) {
            await window.__TAURI__.core.invoke("cmd_open_exported_file", { path });
          } else if (isAssetProto && window.__TAURI__?.invoke) {
            await window.__TAURI__.invoke("cmd_open_exported_file", { path });
          } else {
            // External URL 模式 → HTTP endpoint（后端 shell::open 系统默认程序）
            const r = await fetch("/api/export/open-file", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ path }),
            });
            if (!r.ok) throw new Error((await r.json()).error || "打开失败");
          }
        } catch (err) {
          showToast({ title: "打开失败", message: String(err?.message || err), kind: "error", duration: 4000 });
        }
      },
    },
    {
      label: "在文件夹中查看", dismissAfter: true,
      async onClick() {
        try {
          if (isAssetProto && window.__TAURI__?.core?.invoke) {
            await window.__TAURI__.core.invoke("cmd_reveal_exported_file_in_folder", { path });
          } else if (isAssetProto && window.__TAURI__?.invoke) {
            await window.__TAURI__.invoke("cmd_reveal_exported_file_in_folder", { path });
          } else {
            // External URL 模式 → HTTP endpoint（后端 explorer /select,path）
            const r = await fetch("/api/export/reveal-folder", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ path }),
            });
            if (!r.ok) throw new Error((await r.json()).error || "定位失败");
          }
        } catch (err) {
          showToast({ title: "定位失败", message: String(err?.message || err), kind: "error", duration: 4000 });
        }
      },
    },
    ...(extraActions || []),
  ];
  showToast({
    title: `${formatName} 已保存`,
    message: "您随时可以从下方路径再次访问该文件。",
    path,
    duration: 15000,
    kind: "ok",
    actions,
  });
}

function loadSettings() {
  const savedFontSize = localStorage.getItem("docFontSize");
  const savedContentFontSize = localStorage.getItem("docContentFontSize");
  const theme = ["light","dark","eye","glow","image"].includes(localStorage.getItem("docTheme")) ? localStorage.getItem("docTheme") : "dark";
  // 自定义高亮颜色按主题分组存储（旧扁平结构读取时迁移到当前主题名下，
  // 并回写 localStorage 让迁移持久化）。注意：codeHighlightColors 此前
  // loadSettings 未读回 → 重启后自定义代码高亮色丢失（既有 bug）。
  let markdownColorsRaw = {};
  let codeHighlightColorsRaw = {};
  try { markdownColorsRaw = JSON.parse(localStorage.getItem("markdownColors") || "{}"); } catch (_) {}
  try { codeHighlightColorsRaw = JSON.parse(localStorage.getItem("codeHighlightColors") || "{}"); } catch (_) {}
  const markdownColors = normalizeColorsByTheme(markdownColorsRaw, theme);
  const codeHighlightColors = normalizeColorsByTheme(codeHighlightColorsRaw, theme);
  if (Object.keys(markdownColorsRaw).length && JSON.stringify(markdownColors) !== JSON.stringify(markdownColorsRaw)) {
    localStorage.setItem("markdownColors", JSON.stringify(markdownColors));
  }
  if (Object.keys(codeHighlightColorsRaw).length && JSON.stringify(codeHighlightColors) !== JSON.stringify(codeHighlightColorsRaw)) {
    localStorage.setItem("codeHighlightColors", JSON.stringify(codeHighlightColors));
  }
  return {
    // 默认暗色主题；用户调整后保存于 docTheme，重启自动恢复用户习惯。
    theme,
    bg: localStorage.getItem("docBgImage") || "",
    fontSize: Number(savedFontSize || computeOptimalFontSize()),
    contentFontSize: Number(savedContentFontSize || computeOptimalContentFontSize()),
    fontFamily: localStorage.getItem("docFontFamily") || els.globalFontFamily.value,
    markdownColors: normalizeColorsByTheme(markdownColorsRaw, theme),
    codeHighlightColors: normalizeColorsByTheme(codeHighlightColorsRaw, theme),
  };
}

function computeOptimalZoom() {
  const w = window.innerWidth;
  if (w < 1000) return 85;
  if (w < 1280) return 90;
  if (w < 1600) return 100;
  if (w < 1920) return 105;
  return 110;
}

function computeOptimalFontSize() {
  const w = window.innerWidth;
  if (w < 1000) return 14;
  if (w < 1280) return 15;
  return 16;
}

function computeOptimalContentFontSize() {
  const w = window.innerWidth;
  if (w < 1000) return 15;
  if (w < 1280) return 16;
  return 16;
}

function applyWindowZoom(zoom) {
  const z = clamp(Number(zoom) || 100, 80, 120);
  const scale = z / 100;
  document.documentElement.style.setProperty("--app-scale", scale);
  const settings = loadSettings();
  document.documentElement.style.setProperty("--app-font-size", `${Math.round(settings.fontSize * scale)}px`);
  document.documentElement.style.setProperty("--doc-font-size", `${Math.round(settings.contentFontSize * scale)}px`);
  if (els.windowZoom) els.windowZoom.value = z;
  if (els.windowZoomValue) els.windowZoomValue.textContent = `${z}%`;
}

function adjustEditorFontSize(delta) {
  const settings = loadSettings();
  if (delta === 0) {
    settings.contentFontSize = computeOptimalContentFontSize();
  } else {
    settings.contentFontSize = clamp(settings.contentFontSize + delta, 10, 32);
  }
  localStorage.setItem("docContentFontSize", String(settings.contentFontSize));
  const scale = (Number(localStorage.getItem("windowZoom")) || computeOptimalZoom()) / 100;
  const scopedPx = Math.round(settings.contentFontSize * scale);
  document.documentElement.style.setProperty("--doc-font-size", `${scopedPx}px`);
  // 编辑模式字号必须显式同步到 #editor 及 CodeMirror 子元素，
  // 仅靠 CSS 变量或单元素内联样式无法覆盖 .cm-line / gutters / cursor-overlay 等多节点。
  applyEditorFontSizeToDom(settings.contentFontSize, scopedPx);
  showToast(`编辑器字体 ${settings.contentFontSize}px`);
}

/**
 * 将编辑器字号同步到所有影响显示的 DOM 节点。
 * 同步设置变量与显式样式，保证：
 * 1) CodeMirror 重绘（cm-content/cm-line/cm-gutters/cm-activeLine）
 * 2) 普通 textarea 兼容（如果未来 #editor 退化）
 * 3) 光标覆盖层 #cursor-overlay 与编辑器行高/字号保持一致
 * 4) 行高、字间距、字体渲染选项随字号同步，避免编辑模式文字模糊/拥挤
 */
function applyEditorFontSizeToDom(basePx, scaledPx = basePx) {
  const root = document.documentElement;
  root.style.setProperty("--editor-font-size", `${basePx}px`);
  root.style.setProperty("--editor-font-size-scaled", `${scaledPx}px`);
  const editorHost = els.editor?.host || document.querySelector("#editor");
  if (editorHost) {
    // 字号按未缩放值（编辑器局部跟随 --doc-font-size 可能被全局zoom重复叠加）；
    // 这里统一使用 basePx，与用户"Ctrl+/-调整到多少就显示多少"的直觉一致。
    editorHost.style.setProperty("font-size", `${basePx}px`, "important");
    editorHost.style.setProperty("--editor-font-size-local", `${basePx}px`);
    editorHost.style.fontSize = `${basePx}px`;
    const scroller = editorHost.querySelector(".cm-scroller");
    const content = editorHost.querySelector(".cm-content");
    const gutters = editorHost.querySelector(".cm-gutters");
    const lines = editorHost.querySelectorAll(".cm-line");
    const layer = editorHost.querySelector(".cm-selectionLayer, .cm-cursorLayer, .cm-activeLineLayer");
    const targets = [content, scroller, gutters, layer].filter(Boolean);
    targets.forEach((el) => {
      el.style.setProperty("font-size", `${basePx}px`, "important");
    });
    lines.forEach((ln) => {
      ln.style.setProperty("font-size", `${basePx}px`, "important");
    });
    const overlay = document.querySelector("#cursor-overlay");
    if (overlay) overlay.style.fontSize = `${basePx}px`;
    // 强制 CodeMirror 重新测量视图尺寸，避免行高/滚动条错位
    if (typeof els.editor?.requestMeasure === "function") {
      try { els.editor.requestMeasure(); } catch (_) { /* ignore */ }
    }
    if (typeof editorHost.focus === "function") {
      // 触发一次滚动测量以刷新滚动条范围
      try { editorHost.dispatchEvent(new UIEvent("resize", { bubbles: false })); } catch (_) {}
    }
  }
}

function restoreWindowZoom() {
  const saved = localStorage.getItem("windowZoom");
  if (saved) {
    applyWindowZoom(Number(saved));
  } else {
    applyWindowZoom(computeOptimalZoom());
  }
}

function applySettings(settings = loadSettings()) {
  document.body.dataset.theme = settings.theme;
  const themeColorMap = { dark: "#252827", eye: "#f3f1e7", glow: "#f3f1e7", image: "#1a1a2e" };
  const themeBgMap = { dark: "#252827", eye: "#f3f1e7", glow: "#f3f1e7", image: "#1a1a2e" };
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.content = themeColorMap[settings.theme] || "#fafafa";
  }
  if (settings.theme === "eye") {
    applyPaperTexture();
  }
  // 图片主题文字明暗：根据背景图深浅切换文字配色，保证可读性。
  const imageTextMode = localStorage.getItem("imageTextMode") === "light" ? "light" : "dark";
  document.body.dataset.imageText = settings.theme === "image" ? imageTextMode : "";
  if (els.imageTextMode) els.imageTextMode.value = imageTextMode;
  // 图片主题取色结果持久化：重启后恢复用户从背景图取色的强调色；离开图片主题时移除内联覆盖，回归主题默认配色。
  if (settings.theme === "image") {
    const savedAccent = localStorage.getItem("imageAccentColor");
    if (savedAccent) document.documentElement.style.setProperty("--accent", savedAccent);
  } else if (settings.theme === "glow") {
    // 柔光主题支持自定义强调色，持久化恢复
    const savedGlowAccent = localStorage.getItem("glowAccentColor");
    if (savedGlowAccent) {
      document.documentElement.style.setProperty("--accent", savedGlowAccent);
      document.documentElement.style.setProperty("--accent-strong", savedGlowAccent);
      if (els.glowAccentColor) els.glowAccentColor.value = "#88a956";savedGlowAccent;
    } else if (els.glowAccentColor) {
      els.glowAccentColor.value = "#b08560";
    }
  } else {
    document.documentElement.style.removeProperty("--accent");
    document.documentElement.style.removeProperty("--accent-strong");
  }
  // 柔光强调色控件仅在柔光主题下显示
  if (els.glowAccentRow) {
    els.glowAccentRow.style.display = settings.theme === "glow" ? "flex" : "none";
  }
  const currentScale = parseFloat(document.documentElement.style.getPropertyValue("--app-scale")) || 1;
  document.documentElement.style.setProperty("--app-font-size", `${Math.round(settings.fontSize * currentScale)}px`);
  const scaledContentPx = Math.round(settings.contentFontSize * currentScale);
  document.documentElement.style.setProperty("--doc-font-size", `${scaledContentPx}px`);
  // 重启 / 重设设置后，编辑器实际字号要与持久化 contentFontSize 一致
  applyEditorFontSizeToDom(settings.contentFontSize, scaledContentPx);
  document.documentElement.style.setProperty("--app-font-family", settings.fontFamily);
  const markdownColorVars = {
    heading: "--md-heading",
    link: "--md-link",
    code: "--md-inline-code",
    quote: "--md-emphasis",
    table: "--md-table-accent",
    tag: "--md-tag",
  };
  // 自定义颜色按主题记忆：只应用当前主题那一套；该主题未自定义时移除内联
  // 覆盖，回落主题默认色（切换主题后天然跟随主题兼容，不再全局一套）。
  const mdThemeColors = settings.markdownColors?.[settings.theme] || {};
  Object.entries(markdownColorVars).forEach(([key, variable]) => {
    const value = mdThemeColors[key];
    if (/^#[0-9a-f]{6}$/i.test(String(value || ""))) document.documentElement.style.setProperty(variable, value);
    else document.documentElement.style.removeProperty(variable);
  });
  // 代码语法高亮颜色（hljs / code tokens 共用 --syn-* 变量）
  const codeHighlightVars = {
    keyword: "--syn-keyword",
    string: "--syn-string",
    comment: "--syn-comment",
    number: "--syn-number",
    title: "--syn-title",
    type: "--syn-type",
    builtin: "--syn-builtin",
    variable: "--syn-variable",
    attr: "--syn-attr",
    tag: "--syn-tag",
    operator: "--syn-operator",
    meta: "--syn-meta",
  };
  const synThemeColors = settings.codeHighlightColors?.[settings.theme] || {};
  Object.entries(codeHighlightVars).forEach(([key, variable]) => {
    const value = synThemeColors[key];
    if (/^#[0-9a-f]{6}$/i.test(String(value || ""))) document.documentElement.style.setProperty(variable, value);
    else document.documentElement.style.removeProperty(variable);
  });
  if (settings.bg) document.documentElement.style.setProperty("--custom-bg", `url("${settings.bg}")`);
  else document.documentElement.style.removeProperty("--custom-bg");
  els.globalFontSize.value = settings.fontSize;
  els.globalFontSizeValue.textContent = `${settings.fontSize}px`;
  els.docFontSize.value = settings.contentFontSize;
  els.docFontSizeValue.textContent = `${settings.contentFontSize}px`;
  els.globalFontFamily.value = settings.fontFamily;
  const colorInputs = {
    heading: els.mdColorHeading,
    link: els.mdColorLink,
    code: els.mdColorCode,
    quote: els.mdColorQuote,
    table: els.mdColorTable,
    tag: els.mdColorTag,
  };
  Object.entries(colorInputs).forEach(([key, input]) => {
    if (input) input.value = mdThemeColors[key] || getComputedStyle(document.documentElement).getPropertyValue(markdownColorVars[key]).trim() || input.value;
  });
  // 代码语法颜色输入框回填
  const hlColorInputs = {
    keyword: els.hlColorKeyword,
    string: els.hlColorString,
    comment: els.hlColorComment,
    number: els.hlColorNumber,
    title: els.hlColorTitle,
    type: els.hlColorType,
    builtin: els.hlColorBuiltin,
    variable: els.hlColorVariable,
    attr: els.hlColorAttr,
    tag: els.hlColorTag,
    operator: els.hlColorOperator,
    meta: els.hlColorMeta,
  };
  Object.entries(hlColorInputs).forEach(([key, input]) => {
    if (input) {
      const saved = synThemeColors[key];
      const computed = getComputedStyle(document.documentElement).getPropertyValue(codeHighlightVars[key]).trim();
      input.value = saved || computed || input.value;
    }
  });
  [...els.themeChoices.querySelectorAll("[data-theme]")].forEach((button) => {
    button.classList.toggle("active", button.dataset.theme === settings.theme);
  });
  if (state.mode === "graph") requestAnimationFrame(scheduleGraphDraw);
}

function loadRecentDocs() {
  try {
    const saved = localStorage.getItem("recentDocs");
    if (saved) {
      state.recentDocs = JSON.parse(saved);
    }
  } catch (e) {
    state.recentDocs = [];
  }
}

function saveRecentDocs() {
  try {
    localStorage.setItem("recentDocs", JSON.stringify(state.recentDocs));
  } catch (e) {
    // ignore
  }
}

function addRecentDoc(docPath) {
  if (!docPath) return;
  const existingIndex = state.recentDocs.findIndex((item) => item.path === docPath);
  if (existingIndex >= 0) {
    state.recentDocs.splice(existingIndex, 1);
  }
  const file = state.flatFilesByPath.get(docPath);
  state.recentDocs.unshift({
    path: docPath,
    name: displayName(file) || docPath.split("/").pop(),
    timestamp: Date.now(),
  });
  const maxRecent = 6;
  if (state.recentDocs.length > maxRecent) {
    state.recentDocs = state.recentDocs.slice(0, maxRecent);
  }
  saveRecentDocs();
  renderRecentDocs();
}

function removeRecentDoc(docPath) {
  state.recentDocs = state.recentDocs.filter((item) => item.path !== docPath);
  saveRecentDocs();
  renderRecentDocs();
}

// × 掉顶部最近文档后，编辑栏跟随刷新到当前最近打开的文档；
// 若没有最近打开的文档，显示备用预览文档（使用方法简介）。
async function refreshEditorAfterRecentClose(closedPath) {
  if (state.recentDocs.length === 0) {
    showBackupPreviewDoc();
    return;
  }
  const topDoc = state.recentDocs[0];
  // 当前编辑的文档仍是最近一篇：保持不变，仅刷新最近栏高亮。
  if (state.currentPath === topDoc.path) {
    syncTreeSelectionState();
    return;
  }
  // 关闭的正是当前编辑文档，或当前文档已不在最近列表：切换到新的最近一篇。
  const currentStillRecent = state.recentDocs.some((item) => item.path === state.currentPath);
  if (state.currentPath === closedPath || !currentStillRecent) {
    await openDoc(topDoc.path);
  }
}

function renderRecentDocs() {
  if (!els.recentDocs) return;
  if (state.recentDocs.length === 0) {
    els.recentDocs.innerHTML = '<span class="recent-docs-empty">暂无最近打开文档</span>';
    return;
  }
  els.recentDocs.innerHTML = state.recentDocs.map((doc, index) => `
    <div class="recent-item ${state.currentPath === doc.path ? "active" : ""}" data-path="${escapeHtml(doc.path)}" title="${escapeHtml(doc.path)}">
      <span class="recent-icon">${index === 0 ? "★" : "○"}</span>
      <span class="recent-name">${escapeHtml(compactName(doc.name, 24))}</span>
      <span class="recent-close" data-remove="${escapeHtml(doc.path)}">×</span>
    </div>
  `).join("");

  els.recentDocs.querySelectorAll(".recent-item").forEach((item) => {
    item.addEventListener("click", (e) => {
      if (e.target.closest(".recent-close")) return;
      const path = item.dataset.path;
      if (path) openDoc(path);
    });
  });

  els.recentDocs.querySelectorAll(".recent-close").forEach((closeBtn) => {
    closeBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const path = closeBtn.dataset.remove;
      if (!path) return;
      removeRecentDoc(path);
      await refreshEditorAfterRecentClose(path);
    });
  });
}

function displayPath(value = "") {
  const ref = splitPathRef(value);
  const workspace = state.workspaces.find((item) => item.id === ref.workspaceId);
  return `${workspace?.name || ref.workspaceId}${ref.relative ? `/${ref.relative}` : ""}`;
}



const SPELLCHECK_DICT = [
  ["做为", "作为"], ["已后", "以后"], ["以经", "已经"], ["既使", "即使"],
  ["既然...就", "竟然"], ["那怕", "哪怕"], ["那末", "那么"], ["因为...所以", null],
  ["必需", "必须"], ["度过", "渡过"], ["反应", "反映"], ["分开", "分隔"],
  ["浮浅", "肤浅"], ["供养", "供应"], ["厉害", "利害"], ["年轻", "年青"],
  ["启用", "起用"], ["人口", "人员"], ["擅长", "善长"], ["实足", "十足"],
  ["停留", "滞留"], ["违反", "违犯"], ["雄伟", "宏伟"], ["整顿", "整饬"],
  ["截至", "截止"], ["置疑", "质疑"], ["制定", "制订"], ["衷心", "忠心"],
  ["终身", "终生"], ["看重", "看中"], ["作客", "做客"], ["就序", "就绪"],
  ["座落", "坐落"], ["部份", "部分"], ["融汇", "融会"], ["年青", "年轻"],
  ["照像", "照相"], ["必竟", "毕竟"], ["连系", "联系"], ["记念", "纪念"],
  ["希奇", "稀奇"], ["想像", "想象"], ["坐位", "座位"], ["流览", "浏览"],
  ["循私", "徇私"], ["急待", "亟待"], ["妥贴", "妥帖"], ["题纲", "提纲"],
  ["消毁", "销毁"], ["偏面", "片面"], ["气慨", "气概"], ["赋予", "付与"],
  ["担搁", "耽搁"], ["疯茫", "锋芒"], ["杀一警百", "杀一儆百"],
];

function scanSpellErrors(text) {
  let count = 0;
  SPELLCHECK_DICT.forEach(([wrong]) => {
    if (!wrong) return;
    try {
      const re = new RegExp(wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), "g");
      const m = text.match(re);
      if (m) count += m.length;
    } catch (_) {}
  });
  return count;
}

function applySpellCheckHighlight(html, source) {
  if (!state.showSpellcheck) return html;
  let result = html;
  SPELLCHECK_DICT.forEach(([wrong]) => {
    if (!wrong) return;
    try {
      const safe = wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(new RegExp(`(?<!<[^>]*)${safe}(?![^<]*>)`, "g"),
        `<span class="spell-error" title="疑似错字：${wrong}">${wrong}</span>`);
    } catch (_) {}
  });
  return result;
}



function formatDocument(source) {
  const normalizedSource = source.replace(/\r\n/g, "\n");
  let formatFixed = 0;
  let spellErrors = 0;

  let frontmatterEnd = 0;
  if (normalizedSource.startsWith("---\n")) {
    const idx = normalizedSource.indexOf("\n---\n", 4);
    if (idx !== -1) frontmatterEnd = idx + 5;
  }

  // ── 阶段 1：扫描所有 Markdown 标题，判断层级是否真正"混乱" ──────
  // 判定"混乱"的唯一标准：存在标题跳级超过 +1（例如 # 之后直接出现 ###，缺失 ## 过渡）
  // 对于已经自然递进的规范文档，不做任何标题层级修正，保留用户的手工结构。
  const lines = normalizedSource.split("\n");
  const mdHeadingLevels = [];
  let scanInCode = false;
  for (const line of lines) {
    if (line.startsWith("```")) { scanInCode = !scanInCode; continue; }
    if (scanInCode) continue;
    const m = line.match(/^#{1,6}\s+.+$/);
    if (m) mdHeadingLevels.push(m[0].indexOf(" ")); // "# 标题" → indexOf(" ") == 1 == 级别
  }
  let headingChaotic = false;
  let prevLevel = 0;
  for (const lv of mdHeadingLevels) {
    if (lv > prevLevel + 1) { headingChaotic = true; break; }
    prevLevel = lv;
  }

  // ── 阶段 2：执行规范化；仅在 headingChaotic 为 true 时才修正标题层级 ──
  const result = [];
  let inCode = false;
  let lastHeadingLevel = 0;
  let blankCount = 0;
  let headingLevelCorrected = 0;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (line.startsWith("```")) {
      inCode = !inCode;
      result.push(line);
      blankCount = 0;
      continue;
    }

    if (inCode) {
      result.push(line);
      blankCount = 0;
      continue;
    }

    // 清理行尾空白
    const trimmed = line.replace(/[ \u3000]+$/g, "");
    if (trimmed !== line) {
      formatFixed += (line.length - trimmed.length);
      line = trimmed;
    }

    // 压缩连续空行（最多保留 2 行）
    if (line === "") {
      blankCount++;
      if (blankCount > 2) {
        formatFixed++;
        continue;
      }
      result.push(line);
      continue;
    }
    blankCount = 0;

    // Markdown 标题：仅检测到层级混乱时才做跳级修正
    const headingMatch = line.match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const indent = headingMatch[1];
      const rawLevel = headingMatch[2].length;
      const title = headingMatch[3];
      let correctedLevel = rawLevel;
      if (headingChaotic && rawLevel > lastHeadingLevel + 1) {
        correctedLevel = lastHeadingLevel + 1;
        headingLevelCorrected++;
      }
      if (rawLevel < lastHeadingLevel) {
        correctedLevel = rawLevel;
      }
      lastHeadingLevel = (headingChaotic ? correctedLevel : rawLevel);
      if (rawLevel !== correctedLevel) {
        formatFixed++;
      }
      result.push(`${indent}${"#".repeat(correctedLevel)} ${title}`);
      continue;
    }

    // 中文数字/点式编号标题：保留原文，仅更新 lastHeadingLevel 用于后续参照（同样只在 chaotic 时生效）
    const cnHeading = line.match(/^([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
    if (cnHeading) {
      if (headingChaotic) lastHeadingLevel = 2;
      result.push(line);
      continue;
    }

    const dottedHeading = line.match(/^(\d+(?:\.\d+)+)[、.．]\s*(.+)$/);
    if (dottedHeading) {
      const dotCount = (dottedHeading[1].match(/\./g) || []).length;
      const level = Math.min(6, 3 + dotCount);
      if (headingChaotic) lastHeadingLevel = level;
      result.push(`${dottedHeading[1]}、${dottedHeading[2]}`);
      continue;
    }

    const numHeading = line.match(/^(\s*)(\((?:\d{1,3})\)|(\d{1,3})([、.．)]))\s*(.+)$/);
    if (numHeading && !/^\s*\d+[.)]\s+\[[ xX]\](?:\s|$)/.test(line)) {
      const indent = numHeading[1].length;
      const indentLevel = Math.floor(indent / 4);
      const level = Math.min(6, Math.max(3, 3 + indentLevel));
      let correctedLevel = level;
      if (headingChaotic && level > lastHeadingLevel + 1) {
        correctedLevel = lastHeadingLevel + 1;
        headingLevelCorrected++;
        formatFixed++;
      }
      if (headingChaotic) lastHeadingLevel = correctedLevel;
      result.push(`${numHeading[1]}${numHeading[2]}${numHeading[5]}`);
      continue;
    }

    // 中英文之间自动补空格（柔和优化）
    const afterSpace = addCnEnSpaces(line);
    if (afterSpace !== line) {
      formatFixed += Math.max(1, Math.abs(afterSpace.length - line.length));
      line = afterSpace;
    }

    result.push(line);
  }

  const output = result.join("\n");

  if (state.showSpellcheck) {
    spellErrors = scanSpellErrors(output);
  }

  return {
    content: output,
    formatFixed,
    spellErrors,
    headingChaotic,
    headingLevelCorrected,
  };
}

function renderOutline(source) {
  const outline = extractOutline(source);
  renderOutlineItems(outline);
}

function renderOutlineItems(outline) {
  els.readerPanel.classList.toggle("has-outline", outline.length > 0);
  els.readerOutline.classList.toggle("hidden", outline.length === 0);
  if (!outline.length) {
    els.readerOutline.innerHTML = "";
    return;
  }
  const headingButton = (item, extraClass = "") => `<button class="level-${item.level} ${extraClass}" data-heading="${escapeHtml(item.id)}" data-level="${item.level}" data-title="${escapeHtml(item.title)}" title="${escapeHtml(item.title)}">${escapeHtml(compactName(item.title, 22))}</button>`;
  const rows = [];
  for (let index = 0; index < outline.length; index += 1) {
    const item = outline[index];
    if (item.level !== 2) {
      rows.push(headingButton(item));
      continue;
    }
    const children = [];
    let cursor = index + 1;
    while (cursor < outline.length && outline[cursor].level > 2) {
      children.push(outline[cursor]);
      cursor += 1;
    }
    if (!children.length) {
      rows.push(headingButton(item));
      continue;
    }
    const groupId = `outline-group-${index}`;
    rows.push(`<section class="outline-group is-collapsed">
      <div class="outline-group-head">
        ${headingButton(item, "outline-parent")}
        <button type="button" class="outline-toggle" data-outline-toggle="${groupId}" aria-controls="${groupId}" aria-expanded="false" title="展开三级目录"><span aria-hidden="true">&#8250;</span></button>
      </div>
      <div id="${groupId}" class="outline-children">${children.map((child) => headingButton(child)).join("")}</div>
    </section>`);
    index = cursor - 1;
  }
  els.readerOutline.innerHTML = `<p class="reader-outline-title">\u672c\u6587\u76ee\u5f55</p>${rows.join("")}`;
}

function scheduleEditorOutlineUpdate(content = els.editor.value) {
  if (!state.editorOutlineVisible || state.mode !== "edit") return;
  clearTimeout(state.editorOutlineTimer);
  const value = String(content || "");
  const wait = value.length > 100000 ? 450 : value.length > 20000 ? 180 : 80;
  state.editorOutlineTimer = setTimeout(() => {
    renderEditorOutline(value);
  }, wait);
}

function renderEditorOutline(content) {
  if (!els.editorOutline) return;
  const outline = extractOutline(content);
  if (!outline.length) {
    els.editorOutline.innerHTML = '<p class="editor-outline-empty">暂无标题</p>';
    return;
  }
  // 计算每个标题在文档中的出现次数（用于同名标题区分）
  const titleCountMap = new Map();
  const titleOccurrenceMap = new Map();
  for (const item of outline) {
    const key = item.title.toLowerCase();
    titleCountMap.set(key, (titleCountMap.get(key) || 0) + 1);
  }
  const itemButton = (item) => {
    const key = item.title.toLowerCase();
    const occurrence = titleOccurrenceMap.get(key) || 0;
    titleOccurrenceMap.set(key, occurrence + 1);
    const indent = Math.max(0, item.level - 1) * 14;
    const hasDuplicate = titleCountMap.get(key) > 1;
    const dupLabel = hasDuplicate ? ` (${occurrence + 1}/${titleCountMap.get(key)})` : "";
    return `<button class="editor-outline-item level-${item.level}" data-heading-text="${escapeHtml(item.title)}" data-heading-line="${Number.isFinite(item.line) ? item.line : -1}" data-heading-occurrence="${occurrence}" style="margin-left:${indent}px" title="${escapeHtml(item.title)}${escapeHtml(dupLabel)}">${escapeHtml(compactName(item.title, 15))}${escapeHtml(dupLabel)}</button>`;
  };
  // level <= 2 的标题作为可折叠分组父级，其后紧跟的 level > 2 子标题收进折叠区。
  const rows = [];
  for (let index = 0; index < outline.length; index += 1) {
    const item = outline[index];
    if (item.level > 2) continue;
    const children = [];
    let cursor = index + 1;
    while (cursor < outline.length && outline[cursor].level > 2) {
      children.push(outline[cursor]);
      cursor += 1;
    }
    if (!children.length) {
      rows.push(itemButton(item));
      continue;
    }
    const groupId = `editor-outline-group-${index}`;
    rows.push(`<section class="editor-outline-group">
      <div class="editor-outline-group-head">
        ${itemButton(item)}
        <button type="button" class="editor-outline-toggle" data-editor-outline-toggle="${groupId}" aria-controls="${groupId}" aria-expanded="false" title="展开子标题"><span aria-hidden="true">&#8250;</span></button>
      </div>
      <div id="${groupId}" class="editor-outline-children is-collapsed">${children.map((child) => itemButton(child)).join("")}</div>
    </section>`);
    index = cursor - 1;
  }
  els.editorOutline.innerHTML = `<p class="editor-outline-title">目录大纲</p>${rows.join("")}`;
}

function setEditorOutlineVisible(visible, { persist = true } = {}) {
  state.editorOutlineVisible = Boolean(visible);
  if (persist) localStorage.setItem("editorOutlineVisible", state.editorOutlineVisible ? "1" : "0");
  // 切换栏可见性会触发 grid 重排，可能引起 CodeMirror 滚动/选区错位。
  // 先记录当前编辑器视口，待布局稳定后恢复，做到平滑切换不改变编辑位置。
  const keepViewport = state.mode === "edit" && !state.editorHidden;
  const savedScroll = keepViewport ? els.editor.scrollTop : null;
  const savedSel = keepViewport ? [els.editor.selectionStart, els.editor.selectionEnd] : null;
  els.editorBody.classList.toggle("outline-hidden", !state.editorOutlineVisible);
  els.editorOutline.classList.toggle("hidden", !state.editorOutlineVisible);
  if (els.outlineToggleBtn) {
    els.outlineToggleBtn.setAttribute("aria-pressed", String(state.editorOutlineVisible));
    els.outlineToggleBtn.textContent = state.editorOutlineVisible ? "隐藏大纲" : "大纲";
  }
  if (state.editorOutlineVisible && state.mode === "edit") {
    scheduleEditorOutlineUpdate();
  }
  // 切换大纲可见性后必须重算 editor-body 的 grid 列宽，
  // 否则内联 gridTemplateColumns 会保留旧宽度，导致编辑/预览栏留白或未均分。
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
      if (state.mode === "edit") {
        els.editor.view?.requestMeasure?.();
        if (savedScroll !== null) {
          try { els.editor.scrollTop = savedScroll; } catch (_) {}
          if (savedSel) { try { els.editor.setSelectionRange(savedSel[0], savedSel[1]); } catch (_) {} }
        }
        syncPreviewToEditor();
      }
    });
  });
}

function findHeadingLineInEditor(headingText, occurrence = 0) {
  if (!headingText) return -1;
  const target = plainText(headingText).toLowerCase();
  const doc = els.editor.view?.state?.doc;
  if (doc) {
    const totalLines = doc.lines;
    let matchCount = 0;
    for (let index = 0; index < totalLines; index += 1) {
      const line = doc.line(index + 1);
      const text = line.text;
      const match = text.match(/^(\s*)(#{1,6})\s+(.+)$/);
      if (match && plainText(match[3]).toLowerCase() === target) {
        if (matchCount === occurrence) return index;
        matchCount += 1;
      }
      const autoMatch = text.match(/^(\s*)([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
      if (autoMatch && plainText(autoMatch[2]).toLowerCase() === target) {
        if (matchCount === occurrence) return index;
        matchCount += 1;
      }
    }
    return -1;
  }
  const value = els.editor.value;
  const lines = value.split("\n");
  let matchCount = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (match && plainText(match[3]).toLowerCase() === target) {
      if (matchCount === occurrence) return index;
      matchCount += 1;
    }
    const autoMatch = lines[index].match(/^(\s*)([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
    if (autoMatch && plainText(autoMatch[2]).toLowerCase() === target) {
      if (matchCount === occurrence) return index;
      matchCount += 1;
    }
  }
  return -1;
}

function scrollEditorToHeading(headingText, occurrence = 0) {
  const lineIndex = findHeadingLineInEditor(headingText, occurrence);
  if (lineIndex < 0) return;
  els.editor.scrollToLine?.(lineIndex + 1);
  els.editor.focus?.();
}

// 隐藏编辑器后点击大纲标题，预览栏需要直接跳转到对应标题位置。
function scrollPreviewToSourceLine(lineIndex) {
  if (!Number.isFinite(lineIndex) || lineIndex < 0) return;
  if (!els.preview || state.mode !== "edit") return;
  const anchors = state.previewAnchors || [];
  let target = null;
  for (const anchor of anchors) {
    if (anchor.line <= lineIndex) target = anchor;
    else break;
  }
  if (!target && anchors.length) target = anchors[0];
  if (!target) {
    const explicit = els.preview.querySelector(`[data-source-line="${lineIndex}"]`);
    if (explicit) target = { element: explicit, line: lineIndex };
  }
  if (!target) return;
  const previewMax = Math.max(0, els.preview.scrollHeight - els.preview.clientHeight);
  if (previewMax <= 0) { els.preview.scrollTop = 0; return; }
  const top = Math.max(0, target.element.offsetTop - els.preview.clientHeight * 0.12);
  els.preview.scrollTop = Math.round(Math.min(top, previewMax));
  state.syncPreviewScroll.ratio = clamp(els.preview.scrollTop / previewMax, 0, 1);
}

function scrollPreviewToHeading(headingText, occurrence = 0) {
  const lineIndex = findHeadingLineInEditor(headingText, occurrence);
  if (lineIndex < 0) return;
  scrollPreviewToSourceLine(lineIndex);
}

// 没有 recentDocs 时显示的备用预览文档（简短介绍使用方法，200 字内）。
const BACKUP_PREVIEW_DOC = `# 欢迎使用 MyTemple Knowledge

本地优先的 Markdown 知识库，文档保存在普通文件夹中，不被绑架。

**快速开始**

- 左侧目录：点击文件树中的 Markdown 文档即可阅读。
- 顶部「最近」栏：快速跳回最近打开的文档，点击 × 可移除条目。
- 顶部「修改」按钮进入编辑模式，支持大纲、编辑器、实时预览三栏。
- 编辑工具栏：隐藏/显示大纲、编辑器、预览，或进入沉浸模式专注写作。
- 快捷键：Ctrl+U AI 智能检索，Ctrl+I AI 编辑，Ctrl+F 关键字检索，Ctrl+Shift+I 导入文档，Ctrl+Q 显示/隐藏工作区目录，Alt+Q 显示/隐藏大纲目录，Ctrl+W 显示/隐藏预览。

打开任意文档即可开始记录。`;

function showBackupPreviewDoc() {
  state.currentPath = "";
  state.currentContent = BACKUP_PREVIEW_DOC;
  state.currentVersion = "";
  state.currentDocCreated = 0;
  state.currentEncoding = "utf-8";
  state.currentIsMarkdown = true;
  state.currentIsHtml = false;
  state.lastSavedContent = BACKUP_PREVIEW_DOC;
  state.selectedNode = "";
  state.selectedFolder = "";
  state.folderExplicit = false;
  updateLargeDocumentState(BACKUP_PREVIEW_DOC, true);
  els.docPath.textContent = "docs";
  els.docPath.title = "";
  els.docTitle.textContent = "欢迎使用 MyTemple Knowledge";
  els.docTitle.title = "欢迎使用";
  els.markdownView.classList.remove("empty-state");
  try { els.editor.value = BACKUP_PREVIEW_DOC; } catch (e) { console.error("set backup editor value failed", e); }
  resetUndo(BACKUP_PREVIEW_DOC);
  lastInputLength = BACKUP_PREVIEW_DOC.length;
  lastInputValue = BACKUP_PREVIEW_DOC;
  setSaveStatus("\u4fdd\u5b58", false);
  if (state.mode === "view") {
    void renderReaderContent(BACKUP_PREVIEW_DOC).catch((e) => console.error("render backup reader failed", e));
  } else if (state.mode === "edit") {
    if (state.previewVisible) renderCurrentPreviewNow(BACKUP_PREVIEW_DOC);
    if (state.editorOutlineVisible) renderEditorOutline(BACKUP_PREVIEW_DOC);
  }
  els.preview.scrollTop = 0;
  state.syncPreviewScroll.ratio = 0;
  syncTreeSelectionState();
  updateEditorPlaceholder();
  renderRecentDocs();
  refreshStatusBar?.();
}

// 删除或关闭文档后统一清理：顶部栏标题/路径、编辑栏、预览栏、最近打开、视图状态。
// 删除后优先切到最近打开的下一篇文档，否则展示备用预览欢迎页。
async function handleDocsClosed(closedPaths = []) {
  if (!Array.isArray(closedPaths)) closedPaths = [closedPaths].filter(Boolean);
  const pathSet = new Set(closedPaths.filter(Boolean));
  let currentWasRemoved = state.currentPath && pathSet.has(state.currentPath);
  pathSet.forEach((p) => removeRecentDoc(p));
  pathSet.forEach((p) => {
    if (state.selectedFolder === p || p.startsWith(`${state.selectedFolder}/`)) state.selectedFolder = "";
    state.multiSelected.delete(p);
  });
  if (state.currentPath && pathSet.has(state.currentPath)) {
    state.currentPath = "";
  }
  // 如果当前编辑文档被删除，尝试切换到下一篇最近打开的文档。
  // openDoc 返回布尔值：成功则结束清理流程；失败（含被新 openDoc 覆盖）时回退到清空显示，
  // 避免旧文档内容残留在编辑器/预览中导致状态与显示不一致。
  if (currentWasRemoved && state.recentDocs.length > 0) {
    const nextDoc = state.recentDocs.find((item) => !pathSet.has(item.path));
    if (nextDoc?.path) {
      const ok = await openDoc(nextDoc.path);
      if (ok) return;
    }
  }
  // 没有最近文档可切换：清除全部显示，展示备用预览页。
  state.currentContent = "";
  state.selectedNode = "";
  state.folderExplicit = false;
  state.graphReady = false;
  state.currentDocCreated = 0;
  state.currentVersion = "";
  state.currentEncoding = "utf-8";
  state.currentIsMarkdown = false;
  state.currentIsHtml = false;
  state.lastSavedContent = "";
  state.previewLastContent = "";
  els.docPath.textContent = "docs";
  els.docPath.title = "";
  els.docTitle.textContent = "选择一篇 Markdown 文档";
  els.docTitle.title = "";
  els.markdownView.classList.add("empty-state");
  els.markdownView.innerHTML = "<h2>打开左侧目录中的文档</h2><p>支持文件夹分类、全文检索、文档切换、编辑保存和关联图谱浏览。</p>";
  renderOutline("");
  try { els.editor.value = ""; }
  catch (e) { logDocError("关闭文档时清空编辑器", e); }
  try { els.preview.replaceChildren(); }
  catch (e) { logDocError("关闭文档时清空预览", e); }
  els.preview.scrollTop = 0;
  state.syncPreviewScroll.ratio = 0;
  resetUndo("");
  lastInputLength = 0;
  lastInputValue = "";
  updateLargeDocumentState("", true);
  updateStatusDocName("");
  updateStatusCreated(0);
  setSaveStatus("保存", false);
  syncTreeSelectionState();
  renderRecentDocs();
  updateEditorPlaceholder();
  refreshStatusBar?.();
}



const PRINT_DOWNLOAD_URL = "https://mytemple.fshby.cc/";
const PRINT_BRAND_NAME = "MyTemple Knowledge";
const PRINT_BRAND_SLOGAN = "个人知识沉淀 · 本地 Markdown 知识库 · 让写作、阅读与管理都更安心";

function buildDocumentPrintHtml() {
  const title = els.docTitle?.textContent || state.currentDoc?.title || "MyTemple 文档";
  const rawContent = String(state.currentContent || els.editor.value || "");
  const content = stripFrontmatter(rawContent);
  const body = normalizeAssetUrlsToRelative(cachedRenderMarkdown(content));
  const pdfSettings = readPdfExportSettings();
  const showDate = pdfSettings.showDate;
  const showAuthor = pdfSettings.showAuthor;
  const showFooter = pdfSettings.showFooter;
  const updated = state.currentDoc?.updated || state.currentDoc?.modified;
  const dateLabel = showDate && updated ? new Date(updated).toLocaleString() : "";
  const authorLabel = escapeHtml(pdfSettings.authorText || "郑堃逢");
  const exportNote = showAuthor ? `<p class="print-author">由 ${PRINT_BRAND_NAME} 导出 · ${authorLabel}</p>` : "";
  const footerLabel = escapeHtml(pdfSettings.footerText || `${PRINT_BRAND_NAME} · 本地 Markdown 知识库`);
  const footer = showFooter ? `<footer class="print-footer"><span>${footerLabel}</span></footer>` : "";
  const watermark = buildExportWatermark(pdfSettings.watermarkText);
  // 默认品牌推荐条（即使用户把 showFooter 关了也保留。用户明确说"导出PDF默认带官网下载链接和简单推荐语"）。
  // 它放在 print-footer 之后，是文末一块单独的虚线卡片，不使用 fixed，不会覆盖正文。
  const brandRecommend = `
    <section class="print-brand-recommend" aria-label="${PRINT_BRAND_NAME} 推荐">
      <div class="print-brand-logo" aria-hidden="true">M</div>
      <div class="print-brand-body">
        <strong>本文档由「${PRINT_BRAND_NAME}」导出 · 欢迎体验官网最新版</strong>
        <div>${escapeHtml(PRINT_BRAND_SLOGAN)}</div>
        <div>官网下载地址：<a href="${PRINT_DOWNLOAD_URL}" target="_blank" rel="noreferrer noopener">${PRINT_DOWNLOAD_URL}</a></div>
      </div>
    </section>`;
  return `<article class="print-article">
    ${watermark}
    <header class="print-header">
      <h1 class="print-title">${escapeHtml(title)}</h1>
      ${dateLabel ? `<p class="print-meta">${escapeHtml(dateLabel)}</p>` : ""}
      ${exportNote}
    </header>
    <div class="print-body">${body}</div>
    ${footer}
    ${brandRecommend}
  </article>`;
}

/**
 * 将 Mermaid <svg> 与本地 <img> 转 data URL；KaTeX 样式由 PRINT_STYLES 内联。
 * 导出 iframe 无需外网即可完整显示公式、图表与本地图片。
 */
async function materializePrintArtifacts(container) {
  if (!container) return;

  // 1) Mermaid 图表渲染：把 .mermaid-source 源码 → mermaid.render → <svg> 写回 .mermaid-container
  const mermaidBlocks = container.querySelectorAll(".chart-block.mermaid-block");
  if (mermaidBlocks.length) {
    try {
      const mermaid = await loadMermaidAsync();
      if (mermaid) {
        if (!_mermaidInitialized) {
          try { mermaid.initialize({ startOnLoad: false, theme: "default", securityLevel: "loose" }); } catch(_) {}
          _mermaidInitialized = true;
        }
        const seq = (_chartRenderSeqs.get(container) || 0) + 1;
        _chartRenderSeqs.set(container, seq);
        const isCurrent = () => _chartRenderSeqs.get(container) === seq;
        for (let i = 0; i < mermaidBlocks.length; i++) {
          const block = mermaidBlocks[i];
          const sourcePre = block.querySelector(".mermaid-source");
          const containerDiv = block.querySelector(".mermaid-container");
          if (!sourcePre || !containerDiv) continue;
          const rawDef = sourcePre.textContent || "";
          const id = `print-mermaid-${++_mermaidRenderUid}`;
          try {
            const { svg } = await renderMermaidSerialized(mermaid, id, rawDef);
            if (isCurrent()) {
              containerDiv.innerHTML = svg;
              // 修复 SVG 缩放：移除固定 width/height，让 CSS 控制
              const svgEl = containerDiv.querySelector("svg");
              if (svgEl) {
                markRawViewBox(svgEl);
                fixMermaidViewBox(svgEl);
                svgEl.removeAttribute("width");
                svgEl.removeAttribute("height");
                // 与预览路径一致：以自然尺寸为上限，不把图表拉伸到页宽。
                const naturalW = naturalSvgWidth(svgEl);
                svgEl.style.width = "100%";
                if (naturalW > 0) svgEl.style.maxWidth = `${Math.round(naturalW)}px`;
                svgEl.style.height = "auto";
                svgEl.style.display = "block";
                svgEl.style.margin = "0 auto";
              }
            }
          } catch (err) {
            // 渲染失败：保留源码（等宽 pre 显示），不阻断整个 PDF 导出
            console.warn("PDF Mermaid 图表渲染降级为源码显示", err);
            if (isCurrent()) {
              sourcePre.style.display = "block";
              sourcePre.style.whiteSpace = "pre-wrap";
              sourcePre.style.fontSize = "12px";
              containerDiv.innerHTML = "";
            }
          }
        }
      }
    } catch (err) {
      console.warn("PDF Mermaid 加载失败，降级显示源码", err);
      mermaidBlocks.forEach((b) => {
        const pre = b.querySelector(".mermaid-source");
        if (pre) { pre.style.display = "block"; pre.style.whiteSpace = "pre-wrap"; }
      });
    }
  }

  // 1.5) Excalidraw 图表：没有 Excalidraw 运行期时降级显示源码文本，
  //      不会让导出 PDF 留一块空白（避免"导出后缺图"）。
  const excalidrawBlocks = container.querySelectorAll(".chart-block.excalidraw-block");
  excalidrawBlocks.forEach((block) => {
    const containerDiv = block.querySelector(".excalidraw-container");
    if (!containerDiv) return;
    if (containerDiv.children.length === 0 && !containerDiv.textContent.trim()) {
      const sourcePre = block.querySelector(".excalidraw-source");
      if (sourcePre) {
        sourcePre.style.display = "block";
        sourcePre.style.whiteSpace = "pre-wrap";
        sourcePre.style.fontSize = "12px";
      }
    }
  });

  // 2) KaTeX 数学公式渲染：对 .math-block / .math-inline (data-math) 使用 katex.render。
  const mathEls = container.querySelectorAll(".math-block[data-math], .math-inline[data-math]");
  if (mathEls.length) {
    try {
      const katex = await loadKatexAsync();
      if (katex) {
        mathEls.forEach((el) => {
          const math = decodeMathEntities(el.getAttribute("data-math") || "");
          const isBlock = el.classList.contains("math-block");
          try {
            katex.render(math, el, {
              throwOnError: false,
              displayMode: isBlock,
              // 隐藏 MathML 不参与绘制；语义由 aria-label 补回。
              output: "html",
              strict: false,
              errorColor: "#ef4444",
            });
            const kx = el.querySelector(".katex");
            if (kx) { kx.setAttribute("role", "math"); kx.setAttribute("aria-label", math); }
          } catch (err) {
            // KaTeX 语法错误：显示红色源代码
            el.textContent = math;
            el.style.color = "#ef4444";
            el.style.fontFamily = "monospace";
          }
        });
      }
    } catch (err) {
      console.warn("PDF KaTeX 加载失败，降级显示源码", err);
      mathEls.forEach((el) => {
        const math = decodeMathEntities(el.getAttribute("data-math") || "");
        el.textContent = (el.classList.contains("math-block") ? "$$" : "$") + math + (el.classList.contains("math-block") ? "$$" : "$");
        el.style.color = "#94a3b8";
        el.style.fontFamily = "monospace";
      });
    }
  }

  // 3) 将所有 <svg>（Mermaid产物/用户手写SVG/图表块）转换为独立 <img src="data:image/svg+xml;utf8,...">
  //    以兼容 Edge/Chromium 打印时丢失 SVG stroke/fill / 外部 class 样式的情况。
  const svgNodes = [...container.querySelectorAll("svg")];
  for (const svg of svgNodes) {
    try {
      if (!svg.parentElement) continue;
      // 加上 xmlns + width/height，保证 data URI 解码后不会是 0×0
      svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      const vb = svg.getAttribute("viewBox") || "";
      if (!svg.hasAttribute("width")) {
        const m = vb.match(/\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/);
        if (m) { svg.setAttribute("width", m[1]); svg.setAttribute("height", m[2]); }
      }
      // 注入"样式兜底"：如果 <svg> 内大量 <path>/<line>/<rect> 等只有 class 没有 fill/stroke，
      // 我们从主页面计算好实际 style（fill, stroke, stroke-width, opacity）写到 inline，
      // 避免打印 iframe 缺 css 导致整个图表是黑线空心大色块。
      const styled = svg.querySelectorAll("path, line, rect, circle, ellipse, polygon, polyline, text, tspan, g");
      styled.forEach((node) => {
        try {
          const cs = window.getComputedStyle(node);
          const pick = (inline, computedKey, cssKey) => {
            if (!node.getAttribute(inline) || node.getAttribute(inline) === "none") {
              const v = cs.getPropertyValue(computedKey);
              if (v && v !== "" && v !== "none" && v !== "rgba(0, 0, 0, 0)") node.setAttribute(cssKey, v);
            }
          };
          pick("fill", "fill", "fill");
          pick("stroke", "stroke", "stroke");
          pick("stroke-width", "stroke-width", "stroke-width");
          pick("opacity", "opacity", "opacity");
          pick("color", "color", "color");
        } catch (_) {}
      });
      const raw = new XMLSerializer().serializeToString(svg);
      // encodeURIComponent 对大多数浏览器足够；但 '#' 需要转为 %23 避免被当作 URI fragment
      const encoded = encodeURIComponent(raw).replace(/#/g, "%23");
      const dataUrl = `data:image/svg+xml;charset=utf-8,${encoded}`;
      const img = document.createElement("img");
      const w = svg.getAttribute("width") || "100%";
      const h = svg.getAttribute("height") || "auto";
      img.setAttribute("src", dataUrl);
      img.setAttribute("alt", "chart");
      img.style.maxWidth = "100%";
      img.style.height = h === "auto" ? "auto" : (String(h).endsWith("%") ? h : `${h}px`);
      img.style.width = String(w).endsWith("%") ? w : `${w}px`;
      img.style.display = "block";
      img.style.margin = "0 auto";
      img.style.pageBreakInside = "avoid";
      svg.replaceWith(img);
    } catch (e) {
      // 单个 svg 失败不要中断整体导出
      console.warn("PDF SVG 内联失败，保留原始 svg", e);
    }
  }

  // 4) 图片 data URL 化（重复 inlinePrintImages 逻辑，但这里只处理 container 内节点，避免重新 fetch）
  const imgs = [...container.querySelectorAll("img")];
  await Promise.all(imgs.map(async (img) => {
    const src = img.getAttribute("src") || "";
    if (!src || src.startsWith("data:") || /^https?:/i.test(src)) {
      img.removeAttribute("loading");
      return;
    }
    img.removeAttribute("loading");
    try {
      const r = await fetch(src, { credentials: "include" });
      if (!r.ok) return;
      const blob = await r.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const rd = new FileReader();
        rd.onload = () => resolve(rd.result);
        rd.onerror = reject;
        rd.readAsDataURL(blob);
      });
      img.setAttribute("src", dataUrl);
    } catch (_) { /* keep original */ }
  }));
}

// 导出时加载官方 KaTeX 样式（字体内联），失败则用自带子集兜底。
async function ensurePrintKatexCss() {
  if (currentPrintKatexCss) return;
  try {
    const { loadPrintKatexCss } = await import("./modules/print-katex.js");
    currentPrintKatexCss = await loadPrintKatexCss();
  } catch (_err) { /* 兜底 */ }
}

/** PDF 主 HTML：渲染图表/公式 + 内联图片，返回纯字符串。 */
async function buildDocumentPrintHtmlRendered() {
  const html = buildDocumentPrintHtml();
  await ensurePrintKatexCss();
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-99999px;top:-99999px;width:900px;height:auto;background:#fff;visibility:visible;pointer-events:none;z-index:-1;";
  host.innerHTML = html;
  document.body.appendChild(host);
  try {
    await materializePrintArtifacts(host);
    // 等待下一帧再取 innerHTML，保证浏览器把 inline style/size 真正算出来
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 120));
    return host.innerHTML;
  } finally {
    host.remove();
  }
}

async function inlinePrintImages(html) {
  const wrapper = document.createElement("div");
  wrapper.innerHTML = html;
  const images = [...wrapper.querySelectorAll("img")];
  await Promise.all(images.map(async (img) => {
    const src = img.getAttribute("src") || "";
    if (!src || src.startsWith("data:") || /^https?:/i.test(src)) {
      img.removeAttribute("loading");
      return;
    }
    img.removeAttribute("loading");
    try {
      const response = await fetch(src, { credentials: "include" });
      if (!response.ok) return;
      const blob = await response.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      img.setAttribute("src", dataUrl);
    } catch (_) { /* keep original */ }
  }));
  return wrapper.innerHTML;
}

// 自定义对话框：替代原生 confirm/prompt/alert。
// 浏览器原生对话框会显示来源站点（如 127.0.0.1:4173），造成地址与端口外泄，
// 自定义对话框不暴露来源信息，兼顾安全防护与一致体验。
function buildCustomDialog({ title, message, input, confirmText = "确定", cancelText = "取消", danger = false }) {
  const overlay = document.createElement("div");
  overlay.className = "modal";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `<div class="modal-dialog custom-dialog">
    <div class="modal-head"><h2>${escapeHtml(title)}</h2></div>
    <p class="custom-dialog-message">${escapeHtml(message).replaceAll("\n", "<br />")}</p>
    ${input ? `<input class="custom-dialog-input" type="text" />` : ""}
    <div class="modal-actions">
      <button type="button" class="custom-dialog-cancel">${escapeHtml(cancelText)}</button>
      <button type="button" class="primary custom-dialog-confirm ${danger ? "danger" : ""}">${escapeHtml(confirmText)}</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  return overlay;
}

function customConfirm(message, options = {}) {
  return new Promise((resolve) => {
    const { title = "确认操作", confirmText = "确定", cancelText = "取消", danger = false } = options;
    const overlay = buildCustomDialog({ title, message, confirmText, cancelText, danger });
    const onKey = (e) => {
      if (e.key === "Escape") done(false);
      else if (e.key === "Enter") done(true);
    };
    const done = (result) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(result);
    };
    overlay.querySelector(".custom-dialog-cancel").addEventListener("click", () => done(false));
    overlay.querySelector(".custom-dialog-confirm").addEventListener("click", () => done(true));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => overlay.querySelector(".custom-dialog-confirm")?.focus());
  });
}

function customPrompt(message, defaultValue = "", options = {}) {
  return new Promise((resolve) => {
    const { title = "请输入", confirmText = "确定", cancelText = "取消" } = options;
    const overlay = buildCustomDialog({ title, message, input: true, confirmText, cancelText });
    const inputEl = overlay.querySelector(".custom-dialog-input");
    if (inputEl) inputEl.value = String(defaultValue || "");
    const onKey = (e) => {
      if (e.key === "Escape") done(null);
      else if (e.key === "Enter") done(inputEl?.value ?? "");
    };
    const done = (result) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(result);
    };
    overlay.querySelector(".custom-dialog-cancel").addEventListener("click", () => done(null));
    overlay.querySelector(".custom-dialog-confirm").addEventListener("click", () => done(inputEl?.value ?? ""));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => { inputEl?.focus(); inputEl?.select(); });
  });
}

function customAlert(message, options = {}) {
  return new Promise((resolve) => {
    const { title = "提示", confirmText = "知道了" } = options;
    const overlay = document.createElement("div");
    overlay.className = "modal";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.innerHTML = `<div class="modal-dialog custom-dialog">
      <div class="modal-head"><h2>${escapeHtml(title)}</h2></div>
      <p class="custom-dialog-message">${escapeHtml(message).replaceAll("\n", "<br />")}</p>
      <div class="modal-actions">
        <button type="button" class="primary custom-dialog-confirm">${escapeHtml(confirmText)}</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const onKey = (e) => {
      if (e.key === "Escape" || e.key === "Enter") done();
    };
    const done = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(true);
    };
    overlay.querySelector(".custom-dialog-confirm").addEventListener("click", done);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(); });
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => overlay.querySelector(".custom-dialog-confirm")?.focus());
  });
}

// 官方完整样式由 print-katex 模块导出时填入；手写子集兜底。
let currentPrintKatexCss = null;
const KATEX_PRINT_CSS = `
.katex-display{display:block;margin:1em 0;text-align:center;white-space:nowrap;overflow-x:auto;overflow-y:hidden}
.katex{font:italic 1.21em "KaTeX_Main","Times New Roman",Times,serif;line-height:1.2;text-indent:0}
.katex *{-ms-high-contrast-adjust:none!important}
.katex .katex-version:after{content:"0.16.9"}
.katex .katex-mathml{position:absolute;overflow:clip;height:1px;width:1px;padding:0;border:0}
.katex .base{position:relative;display:inline-block;box-sizing:content-box;white-space:nowrap;width:min-content}
.katex .strut{display:inline-block}
.katex .mord,.katex .mbin,.katex .mrel,.katex .mopen,.katex .mclose,.katex .mpunct,.katex .minner,.katex .mop{position:relative;display:inline-flex;align-items:baseline}
.katex .mfrac>span>span>span{padding:0}
.katex .mfrac .frac-line{display:inline-block;width:100%;border-bottom-style:solid;border-bottom-width:1px}
.katex .mfrac .frac-line:before{content:"";display:block}
.katex .mfrac .frac-line:after{content:"";display:block}
.katex .mspace{display:inline-block}
.katex .llap,.katex .rlap{width:0;position:relative}
.katex .llap>span,.katex .rlap>span{position:absolute}
.katex .llap>span{right:0}
.katex .rlap>span{left:0}
.katex .katex-html{display:inline-block}
.katex .katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);padding:0;border:0;height:1px;width:1px;overflow:hidden}
.katex .op-symbol{position:relative}
.katex .op-symbol.small-op{font-family:"KaTeX_Size1";font-weight:400}
.katex .op-symbol.large-op{font-family:"KaTeX_Size2";font-weight:400}
.katex .op-limits{display:flex;flex-direction:column;align-items:center}.mtable{display:inline-table;text-align:center;vertical-align:middle;box-sizing:border-box;border-collapse:collapse;margin:0.25em 0}
.mtable .mtd{display:table-cell;text-align:center;vertical-align:middle;padding:0.25em 0.4em}
.mtable .mtd:empty{min-width:1ex}
.katex-display .mfrac,.katex .mfrac{text-align:center}
.katex .mfrac>span>span{display:flex;flex-direction:column;align-items:center}
.katex .mfrac .num{order:1}
.katex .mfrac .den{order:2}
.katex .rule{display:inline-block;border:0 solid currentColor;position:relative}
.katex .overline .overline-line{display:inline-block;width:100%;border-bottom-style:solid;border-bottom-width:1px;margin-bottom:3px}
.katex .underline .underline-line{display:inline-block;width:100%;border-top-style:solid;border-top-width:1px;margin-top:2px}
.katex .sqrt>span{display:inline-flex;align-items:center}
.katex .sqrt .sqrt-sign{font-family:"KaTeX_Main";line-height:1}
.katex .sqrt .sqrt-line{display:inline-block;width:100%;border-top-style:solid;border-top-width:1px;margin-left:3px}
.katex .sizing{display:inline-block}
.katex .sizing.reset-size1.size1,.katex .fontsize-ensurer.reset-size1.size1{font-size:1em}
.katex .sizing.reset-size2.size2,.katex .fontsize-ensurer.reset-size2.size2{font-size:1.4em}
.katex .sizing.reset-size3.size3,.katex .fontsize-ensurer.reset-size3.size3{font-size:1.6em}
.katex .sizing.reset-size4.size4,.katex .fontsize-ensurer.reset-size4.size4{font-size:1.8em}
.katex .sizing.reset-size5.size5,.katex .fontsize-ensurer.reset-size5.size5{font-size:2em}
.katex .sizing.reset-size6.size6,.katex .fontsize-ensurer.reset-size6.size6{font-size:2.4em}
.katex .sizing.reset-size7.size7,.katex .fontsize-ensurer.reset-size7.size7{font-size:2.88em}
.katex .sizing.reset-size8.size8,.katex .fontsize-ensurer.reset-size8.size8{font-size:3.46em}
.katex .sizing.reset-size9.size9,.katex .fontsize-ensurer.reset-size9.size9{font-size:4.14em}
.katex .sizing.reset-size10.size10,.katex .fontsize-ensurer.reset-size10.size10{font-size:4.97em}
.katex .stretchy{display:inline-block;white-space:nowrap;width:100%}
.katex .stretchy::before,.katex .stretchy::after{content:""}
.katex .vlist{display:inline-block}.katex .vlist>span{display:inline-flex;flex-direction:column;align-items:center}
.katex .vlist .vlist-s{align-self:baseline}
.katex .vlist .vlist-t{align-self:baseline;display:inline-table}
.katex .vlist .vlist-r{display:table-row}
.katex .vlist .vlist-b{display:table-cell}
.katex .vlist .vlist-a{display:table-cell;height:0;vertical-align:bottom}
.katex .accent-body{position:relative}
.katex .accent-body>span{position:absolute;left:0;width:100%}
.katex .accent-body>span>span{display:block}
.katex .math{font-family:"KaTeX_Main";font-style:italic}
.katex .mathit{font-family:"KaTeX_Math";font-style:italic}
.katex .mathbf{font-family:"KaTeX_Main";font-weight:700}
.katex .mathrm{font-family:"KaTeX_Main";font-style:normal}
.katex .mathsf{font-family:"KaTeX_SansSerif"}
.katex .mathbb{font-family:"KaTeX_AMS"}
.katex .mathcal{font-family:"KaTeX_Caligraphic"}
.katex .mathfrak{font-family:"KaTeX_Frak"}
.katex .mathtt{font-family:"KaTeX_Typewriter"}
.katex .mathbfit{font-family:"KaTeX_Main-BoldItalic"}
.katex .colortext::before,.katex .boldsymbol::before{content:attr(data-content)}
.katex .mord .rule{display:none}
@supports (display:inline-flex){
  .katex .vlist>span>span>span{display:inline-table}
  .katex .vlist>span>span>span>span{display:table-cell}
  .katex .vlist .vlist-a{height:auto}
}
.katex svg{fill:none;stroke-linecap:square}
.katex .delimsizing{display:inline-block}
.katex .delimsizing.size1{font-family:"KaTeX_Size1"}
.katex .delimsizing.size2{font-family:"KaTeX_Size2"}
.katex .delimsizing.size3{font-family:"KaTeX_Size3"}
.katex .delimsizing.size4{font-family:"KaTeX_Size4"}
`;

// 打印样式：注入到打印 iframe，使导出的 PDF 不依赖主页面样式，
// 同时 iframe 来源为 about:blank，浏览器页眉页脚不会显示本机地址与端口。
const PRINT_STYLES = `html,body{margin:0;padding:0;background:#fff;}
.print-article{background:#ffffff;color:#1f2937;font-family:"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;font-size:14px;line-height:1.75;padding:32px 40px 64px 40px;max-width:860px;margin:0 auto;position:relative;}
.print-header{text-align:center;border-bottom:2px solid #1f2937;padding-bottom:18px;margin-bottom:28px;}
.print-title{font-size:26px;font-weight:700;color:#111827;margin:0 0 8px;line-height:1.35;}
.print-meta{font-size:12px;color:#6b7280;margin:0 0 4px;}
.print-author{font-size:12px;color:#9ca3af;margin:0;}
.print-body h1,.print-body h2,.print-body h3,.print-body h4{color:#111827;font-weight:600;line-height:1.4;margin-top:1.6em;margin-bottom:0.6em;}
.print-body h1{font-size:22px;border-bottom:1px solid #e5e7eb;padding-bottom:6px;}
.print-body h2{font-size:19px;border-bottom:1px solid #eef0f3;padding-bottom:4px;}
.print-body h3{font-size:16px;}
.print-body h4{font-size:14px;}
.print-body p{margin:0.7em 0;}
.print-body a{color:#2563eb;text-decoration:underline;word-break:break-all;}
.print-body img{max-width:100%;height:auto;display:block;margin:14px auto;border-radius:4px;page-break-inside:avoid;}
.print-body blockquote{margin:1em 0;padding:8px 16px;border-left:3px solid #2563eb;background:#f8fafc;color:#475569;}
.print-body blockquote p{margin:0.4em 0;}
.print-body .callout{margin:1em 0;padding:10px 16px;border-radius:6px;border-left:4px solid #94a3b8;background:#f8fafc;page-break-inside:avoid;}
.print-body .callout-title{display:block;font-weight:700;margin-bottom:4px;font-size:0.95em;}
.print-body .callout-body{font-size:0.93em;line-height:1.65;}
.print-body .callout-note{border-left-color:#4f8cf7;background:#eff6ff;}
.print-body .callout-info{border-left-color:#4f8cf7;background:#eff6ff;}
.print-body .callout-tip{border-left-color:#10b981;background:#ecfdf5;}
.print-body .callout-success{border-left-color:#10b981;background:#ecfdf5;}
.print-body .callout-warning{border-left-color:#f59e0b;background:#fffbeb;}
.print-body .callout-danger,.print-body .callout-failure,.print-body .callout-bug{border-left-color:#ef4444;background:#fef2f2;}
.print-body .callout-question{border-left-color:#8b5cf6;background:#f5f3ff;}
.print-body .callout-quote,.print-body .callout-abstract{border-left-color:#6b7280;background:#f9fafb;}
.print-body .callout-example{border-left-color:#06b6d4;background:#ecfeff;}
.print-body .callout-todo{border-left-color:#d97706;background:#fffbeb;}
.print-body .callout-important{border-left-color:#ea580c;background:#fff7ed;}
.print-body .callout-caution{border-left-color:#dc2626;background:#fef2f2;}
.print-body .callout-note .callout-title,.print-body .callout-info .callout-title{color:#2563eb;}
.print-body .callout-tip .callout-title,.print-body .callout-success .callout-title{color:#059669;}
.print-body .callout-warning .callout-title{color:#d97706;}
.print-body .callout-danger .callout-title,.print-body .callout-failure .callout-title,.print-body .callout-bug .callout-title{color:#dc2626;}
.print-body .callout-question .callout-title{color:#7c3aed;}
.print-body .callout-quote .callout-title,.print-body .callout-abstract .callout-title{color:#4b5563;}
.print-body .callout-example .callout-title{color:#0891b2;}
.print-body .callout-todo .callout-title{color:#b45309;}
.print-body .callout-important .callout-title{color:#c2410c;}
.print-body .callout-caution .callout-title{color:#b91c1c;}
.print-body .math-block{display:block;text-align:center;margin:14px 0;overflow-x:auto;padding:4px 0;}
.print-body .math-inline{display:inline-block;}
.print-body video{max-width:100%;max-height:480px;border-radius:6px;margin:12px 0;display:block;}
.print-body pre{background:#f8fafc;border:1px solid #e5e7eb;border-radius:6px;padding:14px 16px;overflow-x:auto;font-family:"Cascadia Code",Consolas,monospace;font-size:13px;line-height:1.6;page-break-inside:avoid;}
.print-body code{font-family:"Cascadia Code",Consolas,monospace;font-size:0.92em;background:rgba(15,23,42,0.06);padding:1px 5px;border-radius:3px;}
.print-body pre code{background:transparent;padding:0;border-radius:0;font-size:13px;}
.print-body table{width:100%;border-collapse:collapse;margin:1em 0;font-size:13px;page-break-inside:avoid;}
.print-body th,.print-body td{border:1px solid #d1d5db;padding:8px 12px;text-align:left;}
.print-body th{background:#f1f5f9;font-weight:600;}
.print-body ul,.print-body ol{margin:0.7em 0;padding-left:1.8em;}
.print-body li{margin:0.3em 0;}
.print-body hr{border:0;border-top:1px solid #e5e7eb;margin:1.8em 0;}
/* Mermaid/Excalidraw 图表块：完整显示 + 不跨页切断 */
.print-body .chart-block{margin:16px 0;padding:10px;border:1px solid #eef0f3;border-radius:6px;background:#ffffff;page-break-inside:avoid;text-align:center;}
.print-body .chart-block svg{max-width:100%;height:auto;display:block;margin:0 auto;}
.print-body .mermaid-source,.print-body .excalidraw-source{display:none;}
.print-footer{margin-top:32px;padding:12px 0 4px 0;border-top:1px solid #e5e7eb;text-align:center;font-size:11px;color:#9ca3af;line-height:1.7;}
.print-footer a{color:#6b7280;text-decoration:none;}
.print-watermark{position:fixed;top:0;left:0;width:100%;height:100%;display:flex;justify-content:center;align-items:center;font-size:52px;color:rgba(15,23,42,0.05);pointer-events:none;transform:rotate(-30deg);z-index:9999;letter-spacing:6px;white-space:nowrap;font-weight:700;}
/* 官方品牌推荐条：绝对不遮挡正文；始终位于文章最末尾，颜色低调 + 宽度控制，多页仅出现在末页下方。
   它不使用 fixed，避免每页打印覆盖内容（"不能影响文档正常显示"）。 */
.print-brand-recommend{
  margin: 28px 0 0 0;
  padding: 12px 14px;
  border: 1px dashed #d1d5db;
  border-radius: 8px;
  background: linear-gradient(180deg, #ffffff 0%, #f9fafb 100%);
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11.5px;
  color: #6b7280;
  line-height: 1.7;
  page-break-inside: avoid;
  break-inside: avoid;
}
.print-brand-logo{
  width: 38px; height: 38px; border-radius: 9px;
  background: linear-gradient(135deg, #8b5cf6 0%, #2563eb 100%);
  color:#fff; display:flex; align-items:center; justify-content:center;
  font-weight:800; font-size: 16px; flex: 0 0 38px;
  box-shadow: 0 2px 6px rgba(139,92,246,0.2);
}
.print-brand-body{flex:1 1 auto;min-width:0;}
.print-brand-body strong{color:#111827;font-weight:600;font-size:12.5px;display:block;margin-bottom:2px;}
.print-brand-body a{color:#2563eb;text-decoration:underline;word-break:break-all;}
${KATEX_PRINT_CSS}
@page{margin:18mm 14mm;size:A4;}`;

/**
 * 等待容器内所有 html-inline-frame iframe 内容（含脚本渲染）就绪，
 * 将其实际高度写入内联 style/height 属性，便于导出 HTML 时 iframe 不被固定 min-height 裁剪。
 * 返回成功设置高度的 iframe 数量。
 */
async function settleHtmlInlineFrames(container) {
  if (!container) return 0;
  const iframes = container.querySelectorAll('iframe.html-inline-frame[srcdoc]');
  if (!iframes.length) return 0;

  const waitOne = (iframe) => new Promise((resolve) => {
    let attempts = 0;
    const MAX = 40;       // 最多 40 次 * 250ms = 10s
    const INTERVAL = 250;
    let loaded = false;

    const measure = () => {
      let doc;
      try {
        doc = iframe.contentDocument || iframe.contentWindow?.document;
      } catch (_) { doc = null; }

      if (!doc) {
        attempts++;
        if (attempts >= MAX) { resolve(false); return; }
        setTimeout(measure, INTERVAL);
        return;
      }

      // 尝试读取实际内容高度（含动态 canvas/图表渲染后扩展的高度）
      const body = doc.body;
      const html = doc.documentElement;
      const h = Math.max(
        body?.scrollHeight || 0,
        html?.scrollHeight || 0,
        body?.offsetHeight || 0,
        html?.offsetHeight || 0,
        body?.getBoundingClientRect?.().height || 0,
      );

      // 高度有效且已触发过 load 事件 → 认为稳定
      if (h > 0 && (loaded || h >= 320)) {
        const safeH = Math.max(h, 120);
        iframe.style.height = safeH + 'px';
        iframe.setAttribute('height', String(safeH));
        resolve(true);
        return;
      }

      // 还没 load 完：继续等
      loaded = true;
      attempts++;
      if (attempts >= MAX) {
        // 超时兜底：用当前高度（即使是 0）或给 400px
        const fallback = h > 0 ? h : 400;
        iframe.style.height = fallback + 'px';
        iframe.setAttribute('height', String(fallback));
        resolve(h > 0);
        return;
      }
      setTimeout(measure, INTERVAL);
    };

    // srcdoc 可能在 DOM 插入后就已可访问
    if (iframe.contentDocument) {
      measure();
    } else {
      iframe.addEventListener('load', measure, { once: true });
    }
  });

  const results = await Promise.all([...iframes].map(waitOne));
  return results.filter(Boolean).length;
}

async function buildExportableHtml({ withBrandFooter = true } = {}) {
  await ensurePrintKatexCss();
  // 高品质离线 HTML 导出：
  //  - strip frontmatter（读者视角不需要写作者元数据）
  //  - 用 renderMarkdown 产出渲染后 body（含 KaTeX math-block / Mermaid chart-block / Excalidraw chart-block / MATH inline 占位）
  //  - 立即调用 renderMathInPreview + renderChartsInPreview 得到真实 KaTeX DOM 与 Mermaid SVG（等同于阅读栏最终视觉）
  //  - inlinePrintImages：本地相对路径 img → data URI（离线）
  //  - 把主站 styles.css 中 .markdown-body / 图表 / .katex-display 等关键类完整内联（避免 CDN）
  //  - 文末附品牌推荐卡（同 PDF，非 fixed 不挡正文）
  const rawContent = String(state.currentContent || els.editor.value || "");
  const noFm = stripFrontmatter(rawContent);
  const title = els.docTitle?.textContent || state.currentDoc?.title || state.currentPath?.split("/").pop()?.replace(/\.md$/i, "") || "MyTemple 文档";
  const pdfSettings = readPdfExportSettings();
  const showDate = pdfSettings.showDate;
  const showAuthor = pdfSettings.showAuthor;
  const showFooter = pdfSettings.showFooter;
  const updated = state.currentDoc?.updated || state.currentDoc?.modified;
  const dateLabel = showDate && updated ? new Date(updated).toLocaleString() : "";
  const authorLabel = escapeHtml(pdfSettings.authorText || "");
  const exportNote = showAuthor ? `<p class="print-author">由 ${PRINT_BRAND_NAME} 导出 · ${authorLabel}</p>` : "";
  const footerLabel = escapeHtml(pdfSettings.footerText || `${PRINT_BRAND_NAME} · 本地 Markdown 知识库`);
  const footer = showFooter ? `<footer class="print-footer"><span>${footerLabel}</span></footer>` : "";
  const watermark = buildExportWatermark(pdfSettings.watermarkText);
  const brandRecommend = withBrandFooter ? `
    <section class="print-brand-recommend" aria-label="${PRINT_BRAND_NAME} 推荐">
      <div class="print-brand-logo" aria-hidden="true">M</div>
      <div class="print-brand-body">
        <strong>本文档由「${PRINT_BRAND_NAME}」导出 · 欢迎体验官网最新版</strong>
        <div>${escapeHtml(PRINT_BRAND_SLOGAN)}</div>
        <div>官网下载地址：<a href="${PRINT_DOWNLOAD_URL}" target="_blank" rel="noreferrer noopener">${PRINT_DOWNLOAD_URL}</a></div>
      </div>
    </section>` : "";
  // 用离屏容器做 renderMarkdown → 渲染公式/图表 → 取 innerHTML
  const stage = document.createElement("div");
  stage.setAttribute("aria-hidden", "true");
  stage.style.position = "fixed";
  stage.style.left = "-99999px";
  stage.style.top = "-99999px";
  stage.style.width = "900px";
  stage.className = "markdown-body preview-container";
  stage.innerHTML = cachedRenderMarkdown(noFm);
  document.body.appendChild(stage);
  try {
    try { await renderMathInPreview(stage); } catch (_) {}
    try { await renderChartsInPreview(stage); } catch (_) {}
    try { await settleHtmlInlineFrames(stage); } catch (_) {}
  } finally {
    // 即使 render 抛错也要移除 stage
  }
  let bodyHtml = normalizeAssetUrlsToRelative(stage.innerHTML);
  try { bodyHtml = await inlinePrintImages(bodyHtml); } catch (_) {}
  stage.remove();
  // 使用打印样式 + markdown-body + KATEX_PRINT_CSS 三合一内联 CSS
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
/* 导出页面统一背景与最大宽度，浏览器打开可读 + 打印按 A4 */
html,body{margin:0;padding:0;background:#fff;color:#1f2937;font-family:"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;}
body{padding:32px 16px 64px 16px;}
.print-article{max-width:900px;margin:0 auto;background:#fff;}
${currentPrintKatexCss ? PRINT_STYLES.replace(KATEX_PRINT_CSS, currentPrintKatexCss) : PRINT_STYLES}
/* 图片内联打印边距（inlinePrintImages 会把 img src 改为 data URL，但显示样式要用当前 markdown-body 视觉） */
.print-body img{max-width:100%;height:auto;display:block;margin:16px auto;border-radius:6px;}
/* html-inline iframe 导出样式：运行时已将实际高度写入内联 style，这里只做容器去裁剪 + 视觉 */
.print-body .html-inline-block{margin:16px 0;border:1px solid #e5e7eb;border-radius:8px;background:#fff;overflow:visible;height:auto;}
.print-body .html-inline-frame{display:block;width:100%;border:none;background:#fff;min-height:0;}
.print-body .chart-block{margin:16px 0;padding:12px;border:1px solid #e5e7eb;border-radius:8px;background:#fcfcfd;}
.print-body .mermaid-container svg{max-width:100%;height:auto;display:block;margin:0 auto;}
.print-body .excalidraw-block .excalidraw-preview{background:#f5f5f4;border:1px dashed #d6d3d1;border-radius:8px;padding:12px;}
.print-body .excalidraw-block .excalidraw-json{background:#fff;color:#44403c;font-family:"Cascadia Code",Consolas,monospace;font-size:12px;max-height:240px;overflow:auto;padding:10px;border-radius:6px;}
.print-body .excalidraw-block .excalidraw-hint{color:#78716c;font-size:12px;margin-top:6px;}
@media print {
  @page { size: A4; margin: 18mm 14mm; }
  body{padding:0;}
  .print-article{box-shadow:none;border:0;}
}
</style>
</head>
<body>
<article class="print-article">
  ${watermark}
  <header class="print-header">
    <h1 class="print-title">${escapeHtml(title)}</h1>
    ${dateLabel ? `<p class="print-meta">${escapeHtml(dateLabel)}</p>` : ""}
    ${exportNote}
  </header>
  <div class="print-body markdown-body">${bodyHtml}</div>
  ${footer}
  ${brandRecommend}
</article>
</body>
</html>`;
  return { html, title };
}

async function buildExportableDocxBlob() {
  // Word DOCX 降级方案：生成 Word 能原生打开的 MHTML(.doc)/HTML，
  // 浏览器端无 docx 生成库（避免引入庞大依赖仍失败），但该格式 Word/
  // WPS 直接双击打开，图表/图片/公式/中文都保留。
  const { html, title } = await buildExportableHtml({ withBrandFooter: true });
  // Word 喜欢带 BOM 的 UTF-8，避免中文变问号
  const BOM = "\uFEFF";
  const payload = BOM + html;
  return {
    blob: new Blob([payload], { type: "application/msword;charset=utf-8" }),
    title,
    ext: "doc",
  };
}

async function triggerBlobDownload({ blob, filename }) {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    // setAttribute('download') 并加一个延迟，确保 Tauri/Chromium 主线程能把它
    // 推进到"允许下载"列表；经验上 0 偶发丢事件，50ms 稳
    await new Promise((r) => setTimeout(r, 50));
    a.click();
    setTimeout(() => {
      try { a.remove(); } catch (_) {}
      try { URL.revokeObjectURL(url); } catch (_) {}
    }, 3000);
  } catch (err) {
    try { URL.revokeObjectURL(url); } catch (_) {}
    throw err;
  }
}

/**
 * Tauri 2.x 安全：前端调 invoke 的入口在此集中。
 *   - 非 Tauri 环境（纯浏览器 / 打包但 __TAURI__ 没注入）返回 null；
 *   - 调用失败走 throw。
 */
function tauriInvoke(name, args) {
  if (!window.__TAURI__) return null;
  const fn = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
  if (typeof fn !== "function") return null;
  return fn(name, args || {});
}

/**
 * 把一段 Blob → 先尝试通过 Tauri 系统原生「另存为」对话框让用户明确路径并真写入磁盘，
 * 返回用户确认的绝对路径字符串；以下情况返回 null（= 调用方应降级走浏览器 Blob 下载）：
 *   - 非 Tauri / invoke 不可用
 *   - 用户取消对话框（Rust 返回 Ok(null) 时，返回 null 但 state.cancelled = true）
 *   - Rust 侧返回明确"取消"语义（canceled:true）
 *   - Rust 侧抛错（会 throw，除非 allowFallback=true，此时返回 null 同时打印警告）
 *
 * @param {Object} opts
 * @param {Blob} opts.blob
 * @param {string} opts.defaultName 不带扩展名或带扩展名皆可；另存为会把扩展名再拼到对话框过滤
 * @param {string|string[]} opts.extensions 扩展名过滤（不含点）。String 单扩展，String[] 多扩展（常用：["docx","doc"]）。
 * @param {string} [opts.formatName] 仅用于 toast
 * @param {boolean} [opts.allowFallback=true] Rust 侧失败（如 dialog 插件死）是否允许不 throw 只返 null
 * @returns {Promise<string|null>} 路径 or null
 */
async function tauriSaveAs({ blob, defaultName, extensions, allowFallback = true }) {
  // 1) 检测 Tauri invoke 可用性
  if (!window.__TAURI__) return null;
  const invoke = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
  if (typeof invoke !== "function") return null;

  // 2) Blob → ArrayBuffer → base64 (不包含 data:xxx;base64, header)
  let buf;
  try {
    buf = await (blob.arrayBuffer ? blob.arrayBuffer() : Promise.resolve(blob));
  } catch (_) { buf = null; }
  if (buf == null) return null;
  const u8 = new Uint8Array(buf);
  // 浏览器 base64 encode：用 FileReader data URL 方案兼容所有 WebView2
  let b64;
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error || new Error("FileReader failed"));
      fr.readAsDataURL(new Blob([u8], { type: "application/octet-stream" }));
    });
    b64 = String(dataUrl).replace(/^data:[^;]*;base64,/, "");
  } catch (err) {
    console.warn("[tauriSaveAs] base64 encode failed, will fallback to blob download", err);
    return null;
  }

  // 3) 默认文件名：如果 defaultName 已经带扩展名，过滤 extensions 用的后缀要以「defaultName 扩展名」优先
  let name = String(defaultName || "未命名");
  let extsList = [];
  if (Array.isArray(extensions)) extsList = extensions.map((s) => String(s));
  else if (extensions) extsList = [String(extensions)];
  extsList = extsList
    .map((s) => s.trim().replace(/^\.+/, "").toLowerCase())
    .filter(Boolean);

  // 4) 构造传给 Rust 的扩展名列表 + 清理文件名
  //    关键：无论原始 defaultName 里带了什么扩展名（如 .md / .txt / .html 残留），
  //    都要先剥干净，然后重新附加"目标扩展名"。
  //    典型 bug：原始 Markdown 标题 = "1111111.md"，叠加 .html → "1111111.md.html"，
  //    只剥掉 .html → 残留 "1111111.md" → 对话框默认显示 .md。
  let extForRust = extsList.slice();
  if (!extForRust.length) {
    // 没指定扩展名：从 defaultName 拆扩展名作为目标
    const m = name.match(/\.([^./\\]+)$/);
    if (m) extForRust = [m[1].toLowerCase()];
  }

  // 剥掉 name 末尾所有"形如扩展名"的后缀（.[a-z0-9]{1,5}），处理 .md.html → .md 残留
  // 循环剥，直到不再以扩展名结尾（防止双后缀如 .tar.gz — 但常见 1-5 字符足够了）
  // 先剥离目标扩展名自身（防止 .html.html 重复，也防止 .docx.docx）
  if (extForRust.length) {
    const targetExt = extForRust[0].toLowerCase();
    const targetSuffix = `.${targetExt}`;
    while (name.toLowerCase().endsWith(targetSuffix)) {
      name = name.slice(0, name.length - targetSuffix.length);
    }
  }
  // 再剥离任何其他扩展名残留（.md / .txt / .doc 等）
  let guard = 0;
  while (guard++ < 3) {
    const m = name.match(/\.([a-zA-Z0-9]{1,5})$/);
    if (!m) break;
    // 如果这个扩展名本身就是目标扩展名之一（刚才 while 循环漏的），也剥
    const isTarget = extForRust.some((e) => e.toLowerCase() === m[1].toLowerCase());
    if (isTarget) { name = name.replace(/\.[a-zA-Z0-9]{1,5}$/, ""); continue; }
    // 非目标扩展名：也剥掉（因为我们马上要重新附加目标扩展名）
    name = name.replace(/\.[a-zA-Z0-9]{1,5}$/, "");
  }
  // 最后附加目标扩展名（确保传 set_file_name 的是干净的"basename.ext"）
  if (extForRust.length) {
    name = `${name}.${extForRust[0].toLowerCase()}`;
  }
  if (!name || name === ".") name = "未命名";

  // 5) 真正调用：asset:// → Tauri IPC；http(s):// → HTTP endpoint（后端弹原生对话框）
  try {
    const isAssetProto = window.location.protocol === "asset:";
    let res;
    if (isAssetProto && invoke) {
      // Tauri IPC 路径
      res = await invoke("cmd_export_save_as", {
        defaultName: name,
        extensions: extForRust,
        dataBase64: b64,
      });
    } else {
      // External URL 模式（http://127.0.0.1）→ 走后端 HTTP endpoint
      const httpRes = await fetch("/api/export/save-as", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultName: name,
          extensions: extForRust,
          dataBase64: b64,
        }),
      });
      if (!httpRes.ok) {
        const errData = await httpRes.json().catch(() => ({}));
        throw new Error(errData.error || `保存失败 (HTTP ${httpRes.status})`);
      }
      const data = await httpRes.json();
      res = data?.data?.path ?? data?.path;
    }
    // res: string | null | undefined
    if (!res) return null; // 用户取消
    return String(res);
  } catch (err) {
    console.warn("[tauriSaveAs] save failed, will fallback:", err?.message || err);
    if (allowFallback) return null;
    throw err;
  }
}

async function exportCurrentDoc(format) {
  if (!state.currentPath && !state.currentContent) {
    showToast("请先打开一个文档");
    return;
  }
  const safeTitle = (title) => String(title || "导出文档").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || "导出文档";
  const fmt = String(format || "md").toLowerCase();

  /** 通用导出：先问路径，成功 showSavedAsToast；取消不报错；失败降级 Blob 下载并 toast 说明浏览器路径。 */
  async function runExport({ label, blob, filenameForBlob, extensions, formatName }) {
    const path = await tauriSaveAs({
      blob,
      defaultName: filenameForBlob,
      extensions,
      allowFallback: true,
    });
    if (typeof path === "string" && path) {
      showSavedAsToast({ path, formatName });
      return true;
    }
    // 非 Tauri 或 dialog 失败 / 用户取消：path = null。
    // 为区分"用户取消"（不应再触发 Blob 下载）与"降级下载"，用一个经验判断：
    //   若 dialog 插件可用但返回 null（用户真取消了）→ 静默；
    //   否则（根本没 Tauri / invoke 抛错）→ 走老的 Blob 下载并 toast 明确告知保存到浏览器下载目录。
    const hasTauri = !!(window.__TAURI__ && (window.__TAURI__.core?.invoke || window.__TAURI__.invoke));
    if (hasTauri) {
      // 在 Tauri 里返回 null = 用户明确取消（因为 invoke 异常时 catch 里仍会返 allowFallback=true 的 null）。
      // 这里不做任何 toast，满足需求 D「用户取消不报错」。
      return false;
    }
    // 纯浏览器：降级 Blob + 提示"浏览器默认下载目录"
    await triggerBlobDownload({ blob, filename: filenameForBlob });
    showToast({
      title: `${label} 已导出`,
      kind: "warn",
      duration: 6000,
      message: `当前环境不支持原生另存为，已保存至浏览器默认下载目录。\n建议打开下载面板查看保存位置。`,
      actions: [{ label: "知道了", dismissAfter: true }],
    });
    return false;
  }

  // 1) HTML：直接前端本地生成最高质量（样式+图+公式+图表全内联）
  if (fmt === "html") {
    showToast("正在导出 HTML（含内联图片/公式/图表）…");
    try {
      const { html, title } = await buildExportableHtml({ withBrandFooter: true });
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const name = `${safeTitle(title)}.html`;
      await runExport({
        label: "HTML", formatName: "HTML 文件",
        blob, filenameForBlob: name, extensions: ["html", "htm"],
      });
      return;
    } catch (e) {
      console.error("HTML export failed:", e);
      showToast({ title: "HTML 导出失败", message: String(e?.message || e), kind: "error", duration: 4000 });
      return;
    }
  }

  // 2) DOCX/DOC：Word 兼容格式（Word/WPS 直接打开）
  if (fmt === "docx" || fmt === "doc") {
    showToast("正在导出 Word（DOCX/DOC 兼容格式）…");
    try {
      const { blob, title, ext } = await buildExportableDocxBlob();
      const name = `${safeTitle(title)}.${ext}`;
      await runExport({
        label: "Word 文档", formatName: "Word 文档",
        blob, filenameForBlob: name,
        extensions: ext === "docx" ? ["docx", "doc"] : ["doc", "docx"],
      });
      return;
    } catch (e) {
      console.error("DOCX export failed:", e);
      showToast({ title: "Word 导出失败", message: String(e?.message || e), kind: "error", duration: 4000 });
      return;
    }
  }

  // 3) MD / TXT：优先后端 /api/export（统一 strip_frontmatter + 中文 BOM + TXT 去语法），
  //    失败再前端兜底；无论哪条通道，都先把 Blob 交给 tauriSaveAs 问路径。
  const desc = fmt === "txt" || fmt === "text" ? "TXT" : (fmt === "md" || fmt === "markdown" ? "Markdown" : fmt.toUpperCase());
  showToast(`正在导出 ${desc}...`);
  const content = state.currentContent || "";
  const title = state.currentTitle || state.currentPath?.split("/").pop()?.replace(/\.md$/i, "") || "导出文档";
  const pdfSettings = readPdfExportSettings();
  const author = pdfSettings.showAuthor ? (pdfSettings.authorText || "") : "";
  const watermark = pdfSettings.watermarkText || "";

  let blob = null;
  let ext = (fmt === "markdown" ? "md" : (fmt === "text" ? "txt" : fmt));
  let fetchOk = false;
  try {
    const resp = await fetch("/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, format: fmt, title, author, watermark }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `导出失败 (HTTP ${resp.status})`);
    }
    blob = await resp.blob();
    fetchOk = true;
  } catch (e) {
    console.warn("Export via backend failed, fallback to local:", e);
  }

  // 前端本地兜底（仅当 HTTP 失败时）
  if (!blob) {
    try {
      const noFm = stripFrontmatter(content);
      if (fmt === "md" || fmt === "markdown") {
        ext = "md";
        blob = new Blob([noFm], { type: "text/markdown;charset=utf-8" });
      } else if (fmt === "txt" || fmt === "text") {
        ext = "txt";
        const plain = await (async () => {
          const wrap = document.createElement("div");
          wrap.innerHTML = cachedRenderMarkdown(noFm);
          return plainText(wrap.innerHTML || wrap.textContent || noFm) || noFm;
        })();
        const BOM = "\uFEFF";
        blob = new Blob([BOM + plain], { type: "text/plain;charset=utf-8" });
      } else {
        showToast({ title: "导出失败", message: `不支持的格式 ${fmt}`, kind: "error", duration: 3000 });
        return;
      }
    } catch (e2) {
      console.error("Export fallback failed:", e2);
      showToast({ title: "导出失败", message: String(e2?.message || e2), kind: "error", duration: 4000 });
      return;
    }
  }

  const name = `${safeTitle(title)}.${ext}`;
  const suffix = fetchOk ? "" : "（本地降级）";
  await runExport({
    label: `${desc}${suffix}`, formatName: `${desc} 文件${suffix}`,
    blob, filenameForBlob: name, extensions: [ext],
  });
}

async function exportCurrentDocToPdf() {
  if (!state.currentPath && !state.currentContent) {
    showToast("请先打开一个文档");
    return;
  }
  showToast("正在准备 PDF 导出（图表/公式正在渲染，请稍候…）");
  // 使用新的"渲染完成版"HTML：公式（KaTeX）、Mermaid 图表、Excalidraw 降级、本地图片、SVG→img data URL 全部处理完毕。
  let html;
  try {
    html = await buildDocumentPrintHtmlRendered();
  } catch (err) {
    console.error(err);
    // 任何渲染错误都回退到老的"原始字符串构建+只内联图片"，保证用户至少能导出
    showToast("图表/公式渲染降级为原始显示，继续导出");
    html = buildDocumentPrintHtml();
    try { html = await inlinePrintImages(html); } catch (_) {}
  }
  const title = els.docTitle?.textContent || state.currentDoc?.title || "MyTemple 文档";
  const safeTitle = (t) => String(t || "导出文档").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || "导出文档";
  const baseName = safeTitle(title);

  // 组装完整 HTML（含 PRINT_STYLES），直接写入隐藏 iframe 调 print。
  // 不再额外另存 HTML——用户点"导出 PDF"就是要 PDF。
  const pdfStyles = currentPrintKatexCss ? PRINT_STYLES.replace(KATEX_PRINT_CSS, currentPrintKatexCss) : PRINT_STYLES;
  const fullHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${pdfStyles}</style></head><body>${html}</body></html>`;

  // 通过隐藏 iframe 打印：iframe 来源为 about:blank，浏览器打印页眉页脚不会显示本机地址与端口。
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none;";
  document.body.appendChild(iframe);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { iframe.remove(); } catch (_) {}
  };
  try {
    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(fullHtml);
    doc.close();
    const images = [...doc.querySelectorAll("img")];
    if (images.length) {
      await Promise.all(images.map((img) => img.complete ? Promise.resolve() : new Promise((resolve) => {
        img.onload = img.onerror = () => resolve();
        setTimeout(resolve, 5000);
      })));
    }
    // 额外 rAF × 3 + 250ms 延迟：确保大 SVG dataURI、长公式、表格等高 DPR 图像全部栅格化完成
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 320));
    iframe.contentWindow.focus();

    showToast({
      title: "PDF 导出",
      kind: "ok",
      duration: 12000,
      message:
        "打印对话框已打开，选择「另存为 PDF」即可完成导出。\n" +
        "建议取消「页眉与页脚」得到更干净的 PDF。",
      actions: [{ label: "知道了", dismissAfter: true }],
    });

    iframe.contentWindow.addEventListener("afterprint", cleanup);
    iframe.contentWindow.print();
  } catch (error) {
    console.error(error);
    showToast({ title: "无法调起打印对话框", message: String(error?.message || error), kind: "error", duration: 4000 });
    cleanup();
  }
  setTimeout(cleanup, 120000);
}

async function buildWechatArticleHtml() {
  const title = els.docTitle?.textContent || state.currentDoc?.title || "MyTemple 文档";
  const rawContent = String(state.currentContent || els.editor.value || "");
  const content = stripFrontmatter(rawContent);
  const body = cachedRenderMarkdown(content);
  const wrapper = document.createElement("div");
  wrapper.innerHTML = body;
  // 公众号编辑器无法访问本地相对路径，将本地图片转为 data URL 内联，
  // 粘贴后图片随内容一起进入公众号素材库。
  const images = [...wrapper.querySelectorAll("img")];
  await Promise.all(images.map(async (img) => {
    const src = img.getAttribute("src") || "";
    if (!src || src.startsWith("data:") || /^https?:/i.test(src)) return;
    try {
      const response = await fetch(src, { credentials: "include" });
      if (!response.ok) return;
      const blob = await response.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      img.setAttribute("src", dataUrl);
    } catch (error) {
      console.warn("公众号图片内联失败", src, error);
    }
  }));
  return `<section class="wechat-article" style="max-width:677px;margin:0 auto;padding:8px 0;color:#3f3f3f;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:16px;line-height:1.75;letter-spacing:0.05em;word-break:break-word;">
    <h1 style="font-size:24px;font-weight:600;color:#1a1a1a;text-align:center;margin:0 0 8px;line-height:1.4;">${escapeHtml(title)}</h1>
    ${wrapper.innerHTML}
  </section>`;
}

/**
 * 导出当前文档中引用的所有本地图片资源到用户选择的文件夹。
 * 解析 Markdown 中的 ![](url) 和 HTML <img src="url">，提取本地资源路径，
 * fetch 获取 blob 转 base64，通过后端 /api/export/save-images 批量保存。
 */
async function exportDocImages() {
  if (!state.currentPath && !state.currentContent) {
    showToast("请先打开一个文档");
    return;
  }
  const content = String(state.currentContent || els.editor.value || "");
  if (!content) {
    showToast("文档内容为空");
    return;
  }

  // 1. 提取所有图片引用：Markdown ![](url) + HTML <img src="url">
  const imgUrlSet = new Set();
  // Markdown 图片语法
  const mdImgRe = /!\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = mdImgRe.exec(content)) !== null) {
    const url = m[1].trim().split(/\s+/)[0]; // 去掉 title 部分
    if (url) imgUrlSet.add(url);
  }
  // HTML <img src="url">
  const htmlImgRe = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((m = htmlImgRe.exec(content)) !== null) {
    if (m[1]) imgUrlSet.add(m[1].trim());
  }

  // 2. 过滤：只保留本地资源（跳过 data: 和 http(s):// 外部链接）
  const localUrls = [...imgUrlSet].filter((url) => {
    if (!url) return false;
    if (url.startsWith("data:")) return false;
    if (/^https?:\/\//i.test(url)) return false;
    return true;
  });

  if (localUrls.length === 0) {
    showToast("未找到本地图片资源");
    return;
  }

  showToast(`正在提取 ${localUrls.length} 张图片资源...`);

  // 3. fetch 每张图片 → base64
  const images = [];
  let failed = 0;
  await Promise.all(localUrls.map(async (url) => {
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) { failed++; return; }
      const blob = await r.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const rd = new FileReader();
        rd.onload = () => resolve(rd.result);
        rd.onerror = reject;
        rd.readAsDataURL(blob);
      });
      const base64 = String(dataUrl).replace(/^data:[^;]*;base64,/, "");
      // 提取文件名：从 URL 最后一段取，去掉 query string
      let name = url.split("?")[0].split("/").pop() || `image-${Date.now()}.png`;
      // 确保文件名安全
      name = name.replace(/[\\/:*?"<>|]/g, "_");
      // 如果没有扩展名，根据 blob type 补全
      if (!/\.\w{2,5}$/.test(name)) {
        const ext = (blob.type.split("/")[1] || "png").split("+")[0];
        name += `.${ext}`;
      }
      images.push({ name, dataBase64: base64 });
    } catch (e) {
      console.warn("[exportDocImages] fetch failed:", url, e);
      failed++;
    }
  }));

  if (images.length === 0) {
    showToast({ title: "图片提取失败", message: "未能成功获取任何图片资源", kind: "error" });
    return;
  }

  // 4. 调用后端批量保存
  showToast("正在等待选择保存文件夹...");
  try {
    const result = await api.post("/api/export/save-images", { images });
    if (result && result.path) {
      const msg = `已导出 ${result.saved || images.length} 张图片到：${result.path}`;
      if (failed > 0) {
        showToast({ title: `导出完成（${failed} 张失败）`, message: msg, kind: "warn", duration: 6000 });
      } else {
        showToast({ title: "截图资源导出成功", message: msg, duration: 6000 });
      }
    } else {
      // path 为 null = 用户取消了文件夹选择
    }
  } catch (e) {
    console.error("[exportDocImages] save failed:", e);
    showToast({ title: "导出失败", message: String(e?.message || e), kind: "error", duration: 4000 });
  }
}

async function copyCurrentDocAsWechat() {
  if (!state.currentPath && !state.currentContent) {
    showToast("请先打开一个文档");
    return;
  }
  showToast("正在准备公众号格式…");
  const html = await buildWechatArticleHtml();
  const tempContainer = document.createElement("div");
  tempContainer.style.position = "fixed";
  tempContainer.style.left = "-9999px";
  tempContainer.style.top = "0";
  tempContainer.style.width = "677px";
  tempContainer.innerHTML = html;
  document.body.appendChild(tempContainer);
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(tempContainer);
  selection.removeAllRanges();
  selection.addRange(range);
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.write) {
      const blob = new Blob([html], { type: "text/html" });
      const textBlob = new Blob([plainText(html)], { type: "text/plain" });
      const item = new ClipboardItem({ "text/html": blob, "text/plain": textBlob });
      await navigator.clipboard.write([item]);
      ok = true;
    } else {
      ok = document.execCommand("copy");
    }
  } catch (error) {
    console.error(error);
    ok = document.execCommand("copy");
  }
  selection.removeAllRanges();
  document.body.removeChild(tempContainer);
  showToast(ok ? "已复制，可在公众号编辑器中粘贴" : "复制失败，请重试");
}

// 幻灯片导出：将 Markdown 按分隔符或标题拆分为多页，生成自包含 HTML 演示文稿。
// 离线优先，图片内联为 data URL，支持键盘/点击翻页与全屏演示。
// 拆分策略优先级：--- 分页符  >  #/## 标题分页  >  逻辑块（代码块/表格/列表/段落）自动分页


async function exportCurrentDocToPpt() {
  if (!state.currentPath && !state.currentContent) {
    showToast("请先打开一个文档");
    return;
  }
  showToast("正在准备幻灯片导出...");
  const title = els.docTitle?.textContent || state.currentDoc?.title || "MyTemple 文档";
  const rawContent = String(state.currentContent || els.editor.value || "");
  const slides = splitMarkdownIntoSlides(rawContent);
  if (!slides.length) {
    showToast("文档内容为空，无法生成幻灯片");
    return;
  }
  const pdfSettings = readPdfExportSettings();
  const watermarkText = escapeHtml(pdfSettings.watermarkText || "MyTemple Knowledge");
  // 渲染每页幻灯片，图片内联为 data URL
  const slideHtmlArray = await Promise.all(slides.map(async (slide) => {
    let html = normalizeAssetUrlsToRelative(cachedRenderMarkdown(slide));
    html = await inlinePrintImages(html);
    return html;
  }));
  const slidesJson = JSON.stringify(slideHtmlArray);
  const presentationHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} - 幻灯片</title>
<style>
*{margin:0;padding:0;box-sizing:border-box;}
html,body{width:100%;height:100%;overflow:hidden;background:#1a1a2e;font-family:"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;}
.deck{width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;position:relative;}
.slide{width:min(960px,92vw);height:min(600px,80vh);background:#fff;border-radius:12px;padding:0;overflow:visible;box-shadow:0 20px 60px rgba(0,0,0,0.3);display:none;position:relative;transition:opacity 0.3s ease;}
.slide.active{display:block;animation:fadeIn 0.4s ease;}
@keyframes fadeIn{from{opacity:0;transform:translateY(12px);}to{opacity:1;transform:translateY(0);}}
/* 幻灯片采用三层结构：顶条装饰 + 内容区域 + 页码。内容区使用 block + overflow:auto 自然流式布局，
   避免 flex + justify-content:center 组合在溢出时把顶部内容挤出可视区域导致"内容丢失"观感。 */
.slide-title-bar{position:absolute;top:0;left:0;right:0;height:4px;background:linear-gradient(90deg,#6366f1,#8b5cf6,#6366f1);border-radius:12px 12px 0 0;z-index:2;}
.slide-inner{display:block;padding:44px 52px 40px 52px;height:100%;overflow:auto;}
.slide-page-num{position:absolute;bottom:8px;right:18px;font-size:12px;color:#9ca3af;font-weight:400;z-index:2;}
.slide h1{font-size:36px;font-weight:700;color:#1a1a2e;margin-bottom:24px;line-height:1.35;border-bottom:3px solid #6366f1;padding-bottom:12px;}
.slide h2{font-size:30px;font-weight:600;color:#312e81;margin:20px 0 14px;}
.slide h3{font-size:24px;font-weight:600;color:#4338ca;margin:16px 0 10px;}
.slide h4{font-size:20px;font-weight:600;color:#4f46e5;margin:14px 0 8px;}
.slide p{font-size:20px;line-height:1.8;color:#374151;margin:12px 0;word-break:break-word;}
.slide ul,.slide ol{margin:12px 0;padding-left:32px;font-size:20px;line-height:1.8;color:#374151;}
.slide li{margin:6px 0;}
.slide li::marker{color:#6366f1;}
.slide blockquote{border-left:4px solid #6366f1;background:linear-gradient(135deg,#f5f3ff,#ede9fe);padding:14px 24px;margin:16px 0;border-radius:0 12px 12px 0;color:#4b5563;font-size:19px;box-shadow:0 2px 8px rgba(99,102,241,0.08);}
.slide pre{background:#1e293b;color:#e2e8f0;border-radius:10px;padding:18px 22px;overflow:auto;font-family:"Cascadia Code",Consolas,monospace;font-size:16px;line-height:1.6;margin:14px 0;box-shadow:0 4px 12px rgba(0,0,0,0.15);white-space:pre-wrap;word-break:break-word;}
.slide code{font-family:"Cascadia Code",Consolas,monospace;background:rgba(99,102,241,0.12);padding:2px 6px;border-radius:4px;font-size:0.9em;color:#4338ca;word-break:break-word;}
.slide pre code{background:transparent;padding:0;color:inherit;white-space:inherit;}
.slide table{width:100%;border-collapse:collapse;margin:16px 0;font-size:18px;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06);table-layout:fixed;}
.slide th,.slide td{border:1px solid #e5e7eb;padding:10px 14px;text-align:left;vertical-align:top;word-break:break-word;}
.slide th{background:linear-gradient(135deg,#eef2ff,#e0e7ff);font-weight:600;color:#312e81;border-bottom:2px solid #6366f1;}
.slide tr:nth-child(even){background:#f9fafb;}
.slide img{max-width:100%;max-height:380px;height:auto;border-radius:10px;margin:14px auto;display:block;box-shadow:0 4px 16px rgba(0,0,0,0.1);}
.slide a{color:#4338ca;text-decoration:underline;transition:color 0.2s;}
.slide a:hover{color:#6366f1;}
.slide hr{border:0;border-top:2px solid #e5e7eb;margin:20px 0;}
.slide strong{color:#1a1a2e;font-weight:700;}
.slide em{color:#4338ca;font-style:italic;}
.deck-watermark{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:48px;color:rgba(99,102,241,0.06);pointer-events:none;z-index:9999;font-weight:700;letter-spacing:6px;white-space:nowrap;}
.nav{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:16px;background:rgba(255,255,255,0.1);backdrop-filter:blur(8px);padding:8px 20px;border-radius:999px;z-index:10000;}
.nav button{background:rgba(255,255,255,0.15);border:0;color:#fff;width:40px;height:40px;border-radius:50%;cursor:pointer;font-size:18px;transition:background 0.2s,transform 0.15s;}
.nav button:hover{background:rgba(255,255,255,0.3);transform:scale(1.08);}
.nav .counter{color:rgba(255,255,255,0.8);font-size:14px;min-width:60px;text-align:center;}
.progress{position:fixed;top:0;left:0;height:3px;background:linear-gradient(90deg,#6366f1,#8b5cf6);transition:width 0.3s ease;z-index:10000;}
.hint{position:fixed;top:16px;right:20px;color:rgba(255,255,255,0.4);font-size:12px;z-index:10000;}
/* 打印模式：去除所有 hidden/overflow 限制，每页独立成纸，确保内容不被截断且可打印成 PPT */
@media print{
  @page{size:landscape;margin:12mm 14mm;}
  .nav,.hint,.progress,.deck-watermark{display:none!important;}
  html,body{background:#fff;overflow:visible!important;width:auto!important;height:auto!important;}
  .deck{display:block!important;width:auto!important;height:auto!important;padding:0!important;}
  .slide{display:block!important;width:100%!important;max-width:100%!important;height:auto!important;min-height:0!important;overflow:visible!important;page-break-after:always;break-after:page;box-shadow:none!important;border-radius:0!important;border:1px solid #e5e7eb;margin:0 0 8px 0!important;}
  .slide:last-child{page-break-after:auto;break-after:auto;}
  .slide-inner{height:auto!important;max-height:none!important;overflow:visible!important;padding:18mm 20mm 14mm 20mm!important;}
  .slide-title-bar{border-radius:0!important;}
  .slide-page-num{position:static!important;text-align:right!important;margin-top:8px!important;font-size:11px!important;color:#6b7280!important;}
  .slide pre{white-space:pre-wrap!important;overflow:visible!important;}
  .slide img{max-height:150mm!important;}
}
</style>
</head>
<body>
<div class="deck" id="deck"></div>
<div class="deck-watermark" aria-hidden="true">${watermarkText}</div>
<div class="progress" id="progress" style="width:0%"></div>
<div class="nav">
  <button id="prevBtn" title="上一页 (←)">‹</button>
  <span class="counter" id="counter">1 / 1</span>
  <button id="nextBtn" title="下一页 (→)">›</button>
  <button id="fsBtn" title="全屏 (F)">⛶</button>
</div>
<div class="hint">← → 翻页 · F 全屏 · P 打印</div>
<script>
(function(){
  var slides = ${slidesJson};
  var deck = document.getElementById("deck");
  var current = 0;
  slides.forEach(function(html, i){
    var div = document.createElement("div");
    div.className = "slide" + (i === 0 ? " active" : "");
    div.innerHTML = '<div class="slide-title-bar"></div><div class="slide-inner">' + html + '</div><div class="slide-page-num">' + (i+1) + ' / ' + slides.length + '</div>';
    deck.appendChild(div);
  });
  var counter = document.getElementById("counter");
  var progress = document.getElementById("progress");
  function show(i){
    current = Math.max(0, Math.min(slides.length - 1, i));
    var els = deck.querySelectorAll(".slide");
    els.forEach(function(el, idx){ el.classList.toggle("active", idx === current); });
    counter.textContent = (current + 1) + " / " + slides.length;
    progress.style.width = ((current + 1) / slides.length * 100) + "%";
    var activeInner = deck.querySelector(".slide.active .slide-inner");
    if (activeInner) {
      activeInner.scrollTop = 0;
      autoFit(activeInner);
    }
  }
  // autoFit: 如果内容溢出，按阶梯从 20px 缩到 12px；若仍溢出则保留滚动条，用户仍可滚动查看，不会丢失。
  function autoFit(inner){
    var slideEl = inner.closest(".slide");
    if (!slideEl) return;
    var innerPad = (parseInt(getComputedStyle(inner).paddingTop)||0) + (parseInt(getComputedStyle(inner).paddingBottom)||0);
    var avail = Math.max(120, slideEl.clientHeight - innerPad - 16);
    var fs = 20;
    inner.style.fontSize = fs + "px";
    // 重置所有子元素的基准字号（段落/列表/代码内字号相对这个）
    while (inner.scrollHeight > avail && fs > 12) {
      fs -= 1;
      inner.style.fontSize = fs + "px";
    }
  }
  document.getElementById("prevBtn").addEventListener("click", function(e){ e.stopPropagation(); show(current - 1); });
  document.getElementById("nextBtn").addEventListener("click", function(e){ e.stopPropagation(); show(current + 1); });
  document.getElementById("fsBtn").addEventListener("click", function(e){ e.stopPropagation(); toggleFs(); });
  function toggleFs(){
    if (!document.fullscreenElement) document.documentElement.requestFullscreen();
    else document.exitFullscreen();
  }
  deck.addEventListener("click", function(e){
    if (e.target.closest("a")) return;
    var rect = deck.getBoundingClientRect();
    if (e.clientX > rect.left + rect.width / 2) show(current + 1);
    else show(current - 1);
  });
  document.addEventListener("keydown", function(e){
    if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") { e.preventDefault(); show(current + 1); }
    else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); show(current - 1); }
    else if (e.key === "f" || e.key === "F") { e.preventDefault(); toggleFs(); }
    else if (e.key === "Home") { e.preventDefault(); show(0); }
    else if (e.key === "End") { e.preventDefault(); show(slides.length - 1); }
    else if (e.key === "Escape" && document.fullscreenElement) document.exitFullscreen();
    else if (e.key === "p" || e.key === "P") { e.preventDefault(); window.print(); }
  });
  window.addEventListener("resize", function(){
    var activeInner = deck.querySelector(".slide.active .slide-inner");
    if (activeInner) autoFit(activeInner);
  });
  // 初始首屏也要做一次自适应（特别是首屏内容多的情况），并在全部资源加载完成后再补一次，
  // 避免图片/font 异步加载完造成的尺寸重算导致首屏已经"溢出"但字号未缩小。
  show(0);
  window.addEventListener("load", function(){
    var activeInner = deck.querySelector(".slide.active .slide-inner");
    if (activeInner) autoFit(activeInner);
  });
})();
</script>
</body>
</html>`;
  const blob = new Blob([presentationHtml], { type: "text/html;charset=utf-8" });
  const safeName = String(title).replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || "幻灯片";
  const filename = `${safeName}_幻灯片.html`;

  const path = await tauriSaveAs({
    blob, defaultName: filename, extensions: ["html", "htm"], allowFallback: true,
  });
  if (typeof path === "string" && path) {
    showSavedAsToast({ path, formatName: "幻灯片 HTML" });
    return;
  }
  const hasTauri = !!(window.__TAURI__ && (window.__TAURI__.core?.invoke || window.__TAURI__.invoke));
  if (hasTauri) return; // 用户在另存为对话框里取消了 —— 静默，需求 D

  // 纯浏览器：退回 Blob 下载 + 提示路径不透明
  try {
    await triggerBlobDownload({ blob, filename });
    showToast({
      title: `已导出 ${slides.length} 页幻灯片`,
      kind: "warn",
      duration: 7000,
      message:
        "当前环境不支持原生另存为，已保存至浏览器默认下载目录。\n双击 HTML 即可演示，按 P 可打印为 PPT。",
      actions: [{ label: "知道了", dismissAfter: true }],
    });
  } catch (e) {
    console.error("PPT 导出失败:", e);
    showToast({ title: "幻灯片导出失败", message: String(e?.message || e), kind: "error", duration: 4000 });
  }
}

function ensureMarkdownWorker() {
  if (state.markdownWorkerIdleTimer) {
    clearTimeout(state.markdownWorkerIdleTimer);
    state.markdownWorkerIdleTimer = 0;
  }
  // Worker 失败后进入 5 秒冷却期，过期后允许重建，避免一次性错误导致永久退回主线程渲染
  if (state.markdownWorker) return state.markdownWorker;
  if (state.markdownWorkerFailed && Date.now() < state.markdownWorkerFailedUntil) return null;
  state.markdownWorkerFailed = false;
  try {
    state.markdownWorker = new Worker(MARKDOWN_WORKER_URL);
    state.markdownWorker.addEventListener("message", (event) => {
      const data = event.data || {};
      const seq = data.seq;
      const pending = state.markdownWorkerPending.get(seq);
      if (!pending) return;
      state.markdownWorkerPending.delete(seq);
      // 传递完整 data，由 pending.resolve 处理 Blob/非 Blob 两种响应
      pending.resolve(data);
    });
    state.markdownWorker.addEventListener("error", (event) => {
      state.markdownWorkerFailed = true;
      state.markdownWorkerFailedUntil = Date.now() + 5000;
      const error = event?.error || new Error("Markdown worker failed");
      for (const pending of state.markdownWorkerPending.values()) pending.reject(error);
      state.markdownWorkerPending.clear();
      if (state.markdownWorker) state.markdownWorker.terminate();
      state.markdownWorker = null;
    });
  } catch (error) {
    state.markdownWorkerFailed = true;
    state.markdownWorkerFailedUntil = Date.now() + 5000;
    console.error(error);
  }
  return state.markdownWorker;
}

function scheduleMarkdownWorkerIdle() {
  if (state.markdownWorkerIdleTimer) clearTimeout(state.markdownWorkerIdleTimer);
  state.markdownWorkerIdleTimer = setTimeout(() => {
    if (state.markdownWorkerPending.size === 0 && state.markdownWorker) {
      state.markdownWorker.terminate();
      state.markdownWorker = null;
    }
    state.markdownWorkerIdleTimer = 0;
  }, 60000);
}

function requestMarkdownRender({ source = "", searchTerm = "", includeHtml = true, includeOutline = false } = {}) {
  const worker = ensureMarkdownWorker();
  if (!worker) {
    // Bugfix C1: Markdown Worker 创建失败（首次）时给出 toast 提示"已降级"，
    // 不再静默回退到主线程渲染（否则 Worker 挂了 100 次用户也感知不到）。
    // 限频：用 state 上一个 flag，避免每次渲染都 toast。
    if (!state._markdownWorkerWarned) {
      state._markdownWorkerWarned = true;
      try { showToast("Markdown 渲染服务降级，已切换到主线程渲染（部分渲染功能可能变慢）"); } catch (_) {}
    }
    return Promise.resolve({
      html: includeHtml ? cachedRenderMarkdown(source, { searchTerm }) : null,
      outline: includeOutline ? extractOutline(source) : null,
    });
  }
  const seq = ++state.markdownWorkerSeq;
  // 大文档用 Blob 传输（零拷贝转移），避免结构化克隆在主线程产生内存峰值
  const BLOB_THRESHOLD = 100 * 1024; // 100KB
  const useBlob = source.length > BLOB_THRESHOLD;
  const payload = { seq, searchTerm, includeHtml, includeOutline, useBlob };
  const transferList = [];
  if (useBlob) {
    payload.blob = new Blob([source]);
    transferList.push(payload.blob);
  } else {
    payload.source = source;
  }
  return new Promise((resolve, reject) => {
    state.markdownWorkerPending.set(seq, {
      resolve: async (value) => {
        // 响应也可能是 Blob（大 html），需要解包
        try {
          if (value && value.useBlob && value.htmlBlob) {
            const html = await value.htmlBlob.text();
            resolve({ html, outline: value.outline });
          } else {
            resolve(value);
          }
        } catch (err) {
          resolve(value); // 降级：直接返回原值
        }
        scheduleMarkdownWorkerIdle();
      },
      reject: (err) => { reject(err); scheduleMarkdownWorkerIdle(); },
    });
    worker.postMessage(payload, transferList);
  });
}

async function renderReaderContent(source, options = {}) {
  // 公式密集标记每次渲染重算：从密集文档切到普通文档要恢复预览毛玻璃
  document.body.classList.remove("math-dense");
  const content = String(source || "");
  const searchTerm = options.searchTerm || "";
  const byteLen = contentByteLength(content);
  const useChunked = byteLen > CHUNKED_RENDER_BYTES;
  // 用独立的渲染序号做竞态防护：连续打开文档时，旧请求即使晚返回也不会覆盖最新内容。
  // 此前的守卫 `state.currentContent !== content && !searchTerm` 在 searchTerm 非空时被绕过，
  // 导致从全局搜索连续打开文档时，旧文档渲染会覆盖新文档显示。
  const seq = ++state.readerRenderSeq;
  try {
    const { html, outline } = await requestMarkdownRender({
      source: content,
      searchTerm,
      includeHtml: true,
      includeOutline: true,
    });
    if (seq !== state.readerRenderSeq) return;
    let finalHtml = html ?? cachedRenderMarkdown(content, { searchTerm });
    try { if (typeof applySpellCheckHighlight === "function") finalHtml = applySpellCheckHighlight(finalHtml, content); } catch (_) {}
    if (useChunked) {
      await renderReaderContentChunked(finalHtml, outline || extractOutline(content), seq);
    } else {
      if (seq !== state.readerRenderSeq) return;
      els.markdownView.innerHTML = finalHtml;
      // 后处理：把 Markdown 中的 JSON 代码块替换为树形视图
      processJsonCodeBlocks(els.markdownView);
      renderOutlineItems(outline || extractOutline(content));
    }
  } catch (error) {
    console.error(error);
    if (seq !== state.readerRenderSeq) return;
    // Bugfix C2: Worker 抛错后不再只在控制台静默；在 reader 栏顶部写一条红色警告 banner，
    // 明确告知用户"渲染异常已自动降级为本地缓存渲染"，同时保留 error.message 便于截图反馈。
    const errBanner = `<div style="padding: 10px 14px;margin: 8px 12px;border: 1px solid #fecaca;border-radius: 6px;background: #fef2f2;color: #991b1b;font-size: 13px;line-height:1.6;">
        ⚠️ Markdown 渲染服务出现异常，已切换到本地渲染模式。<br/>
        错误信息：<code style="background:#fee2e2;padding:1px 4px;border-radius:3px;">${escapeHtml(String(error?.message || error || "未知错误"))}</code>
      </div>\n`;
    let finalHtml = cachedRenderMarkdown(content, { searchTerm });
    try { if (typeof applySpellCheckHighlight === "function") finalHtml = applySpellCheckHighlight(finalHtml, content); } catch (_) {}
    if (useChunked) {
      // chunked 首片前插入 banner：在 split 前手动 prepend（splitHtmlForChunkedRender 不会丢失 banner，因为直接在第 0 片写）
      finalHtml = errBanner + finalHtml;
      await renderReaderContentChunked(finalHtml, extractOutline(content), seq);
    } else {
      if (seq !== state.readerRenderSeq) return;
      els.markdownView.innerHTML = errBanner + finalHtml;
      renderOutline(content);
      // bugfix: Worker 成功非 chunked 分支没有调用公式/图表渲染；catch 非 chunked 分支这里补齐，
      // 与 chunked 分支尾部 L2552-2554 对齐，保证阅读栏/阅读模式下 placeholder 节点真正产出 KaTeX/Mermaid/Excalidraw。
      renderMathInPreview(els.markdownView);
      renderChartsInPreview(els.markdownView);
      // 问题4: catch 非 chunked fallback 路径也调用代码高亮
      highlightCodeBlocks(els.markdownView);
    }
    return;
  }
  // bugfix: Worker 成功分支（主路径）写入 markdownView.innerHTML 后没有调用公式/图表渲染，
  // 此前只有 useChunked 分支 L2552-2554 才会触发，导致 <=500KB 文档下所有 $$...$$ / excalidraw / mermaid
  // 都是空占位不显示——阅读栏（Worker 主渲染源）和阅读模式（renderReaderContent）都受影响。
  // 与编辑模式预览 swapPreviewHtml L5902-5903 / renderReaderContentChunked L2552-2554 保持一致。
  if (seq !== state.readerRenderSeq) return;
  renderMathInPreview(els.markdownView);
  renderChartsInPreview(els.markdownView);
  // 问题4: 代码块语法高亮（highlight.js），渲染完成后对 pre code 调用 hljs.highlightElement
  highlightCodeBlocks(els.markdownView);
}

// 问题4: 对容器内所有 pre > code 元素应用 highlight.js 语法高亮。
// 优先使用 hljs，不可用时 fallback 到 preview-utils 的自定义 highlightCode（tok-* spans）。
// 同时支持外部代码文件的 code-preview 结构。
let _hljsConfigured = false;
function highlightCodeBlocks(container) {
  if (!container) return;
  // 同时匹配 markdown 代码块 <pre><code> 和外部代码文件 <pre class="code-preview"><code>
  const blocks = container.querySelectorAll("pre code");
  if (!blocks.length) return;
  const useHljs = typeof window.hljs !== "undefined" && window.hljs.highlightElement;
  if (useHljs && !_hljsConfigured) {
    try {
      // 一次性安全配置：忽略 HTML 注入 + 允许未知语言自动 fallback
      window.hljs.configure({ ignoreUnescapedHTML: true });
      _hljsConfigured = true;
    } catch (_) {}
  }
  const runHighlight = () => {
    let i = 0;
    const step = () => {
      const end = Math.min(i + 12, blocks.length);  // 每批 12 个，避免单帧卡顿
      for (; i < end; i++) {
        const el = blocks[i];
        if (!el || el.dataset.highlighted === "1") continue;  // 防重复高亮
        // 跳过已被 mermaid/excalidraw 等占位占用的 code
        if (el.parentElement?.parentElement?.classList?.contains("chart-block")) { el.dataset.highlighted = "1"; continue; }
        const lang = (el.className.match(/language-([a-zA-Z0-9_+-]+)/) || [])[1] ||
                      (el.parentElement?.parentElement?.dataset?.language) || "text";
        try {
          if (useHljs) {
            // hljs 11.x 的 highlightElement 会自动读 language-xxx class：
            //   已知语言 → 该语言高亮
            //   未知语言 / text → highlightAuto 自动检测
            window.hljs.highlightElement(el);
          } else {
            // fallback: 自定义轻量高亮，使用 tok-* spans
            const raw = el.textContent || "";
            el.innerHTML = highlightCode(raw, lang);
          }
          el.dataset.highlighted = "1";
        } catch (_) { /* 个别语言识别失败不影响其他块 */ }
      }
      if (i < blocks.length) {
        (window.requestIdleCallback || window.requestAnimationFrame)(step);
      }
    };
    (window.requestIdleCallback || window.requestAnimationFrame)(step);
  };
  (window.requestIdleCallback || window.requestAnimationFrame)(runHighlight);
}

async function renderReaderContentChunked(html, outline, seq) {
  const slices = splitHtmlForChunkedRender(html, CHUNK_RENDER_SLICE_BYTES);
  if (slices.length <= 1) {
    if (seq != null && seq !== state.readerRenderSeq) return;
    els.markdownView.innerHTML = html;
    renderOutlineItems(outline);
    // bugfix: 只有 1 片时直接 return，没调公式/图表渲染——表现为 150KB<=文件<=500KB 的文档：
    // 用 Worker 且启用 chunked（150KB）但只产出 1 片时，公式、mermaid、excalidraw 全不显示。
    // 与其他路径保持一致：写入 innerHTML + renderOutlineItems 后立即调用。
    renderMathInPreview(els.markdownView);
    renderChartsInPreview(els.markdownView);
    // 问题4: chunked 单片路径也调用代码高亮
    highlightCodeBlocks(els.markdownView);
    // JSON 代码块后处理（单片路径）
    processJsonCodeBlocks(els.markdownView);
    return;
  }
  if (seq != null && seq !== state.readerRenderSeq) return;
  els.markdownView.innerHTML = slices[0];
  renderOutlineItems(outline);
  for (let i = 1; i < slices.length; i++) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    // 分片渲染前再次校验：连续打开文档时旧请求应立即停止后续分片写入
    if (seq != null && seq !== state.readerRenderSeq) return;
    const temp = document.createElement("div");
    temp.innerHTML = slices[i];
    const frag = document.createDocumentFragment();
    while (temp.firstChild) frag.appendChild(temp.firstChild);
    els.markdownView.appendChild(frag);
  }
  if (seq != null && seq !== state.readerRenderSeq) return;
  renderMathInPreview(els.markdownView);
  renderChartsInPreview(els.markdownView);
  // 问题4: chunked 多片路径全部写入后调用代码高亮
  highlightCodeBlocks(els.markdownView);
  // JSON 代码块后处理（多片路径）
  processJsonCodeBlocks(els.markdownView);
}

function splitHtmlForChunkedRender(html, sliceBytes) {
  if (!html || html.length <= sliceBytes) return [html || ""];
  const slices = [];
  let remaining = html;
  while (remaining.length > sliceBytes) {
    let cutoff = sliceBytes;
    const safeTags = ["</p>", "</div>", "</h1>", "</h2>", "</h3>", "</h4>", "</h5>", "</h6>", "</li>", "</ul>", "</ol>", "</blockquote>", "</pre>", "</table>", "</tr>", "</section>", "</article>", "</hr/>", "</br/>"];
    let bestCutoff = -1;
    for (const tag of safeTags) {
      const idx = remaining.lastIndexOf(tag, cutoff);
      if (idx > bestCutoff) bestCutoff = idx;
    }
    if (bestCutoff > 0) cutoff = bestCutoff;
    else {
      const nextLt = remaining.indexOf(">", cutoff);
      if (nextLt > 0) cutoff = nextLt + 1;
    }
    slices.push(remaining.slice(0, cutoff));
    remaining = remaining.slice(cutoff);
  }
  if (remaining) slices.push(remaining);
  return slices;
}

function inlineMarkdown(value, searchTerm = "") {
  let html = escapeHtml(value)
    .replace(/%%[\s\S]*?%%/g, "")
    // 块级数学公式 $$...$$
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => `<span class="math-block" data-math="${escapeHtml(math.trim())}"></span>`)
    // 行内数学公式 $...$（不匹配 $$ 和行首独立 $）
    .replace(/(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$/g, (_, math) => `<span class="math-inline" data-math="${escapeHtml(math.trim())}"></span>`)
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, src) => {
      const lowerSrc = String(src || "").toLowerCase();
      if (/\.(mp4|webm|mov|avi)(\?|#|$)/.test(lowerSrc)) {
        return `<video src="${src}" alt="${alt}" class="auto-size-video" controls preload="metadata"></video>`;
      }
      return `<img src="${src}" alt="${alt}" class="auto-size-image" loading="lazy" />`;
    })
    .replace(/==([^=]+)==/g, "<mark>$1</mark>")
    .replace(/\+\+([^+]+)\+\+/g, "<u>$1</u>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");

  const styleToken = /\{(color|bg|size):(#[0-9a-fA-F]{6}|\d{1,2})\|([^{}]*)\}/g;
  for (let i = 0; i < 8; i += 1) {
    styleToken.lastIndex = 0;
    if (!styleToken.test(html)) break;
    styleToken.lastIndex = 0;
    html = html.replace(styleToken, (_, type, value, content) => {
      if (type === "color") return `<span style="color:${value}">${content}</span>`;
      if (type === "bg") return `<span style="background-color:${value};padding:0 3px;border-radius:3px">${content}</span>`;
      return `<span style="font-size:${value}px">${content}</span>`;
    });
  }

  if (searchTerm) {
    const safeTerm = escapeHtml(searchTerm).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = html.replace(new RegExp(safeTerm, "i"), (match) => `<mark class="search-hit">${match}</mark>`);
  }

  return html
    .replace(/\[\^([\w-]+)\]/g, '<sup class="footnote-ref"><a href="#fn-$1">[^$1]</a></sup>')
    .replace(/(^|[\s>])#([A-Za-z\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{1,30})(?![\w\u4e00-\u9fa5-])/g, '$1<span class="md-tag">#$2</span>')
    .replace(/\[\[([^\]]+)\]\]/g, '<a href="#" data-doc-link="$1">$1</a>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => `<a href="${safeMarkdownUrl(url)}">${label}</a>`);
}

function safeMarkdownUrl(value) {
  const url = String(value || "").trim();
  if (!url) return "#";
  if (url.startsWith("#")) return url;
  const protocol = url.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  if (protocol) {
    if (!["http", "https", "mailto"].includes(protocol)) return "#";
    return url;
  }
  // 无协议前缀的 URL：自动补 http://（如 mytemple.fshby.cc、example.com/path）
  if (/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+(:\d+)?(\/|$)/.test(url)) {
    return "http://" + url;
  }
  // IP 地址格式（如 127.0.0.1:8080/path）
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?(\/|$)/.test(url)) {
    return "http://" + url;
  }
  return url;
}

function splitMarkdownTableRow(line) {
  let value = String(line || "").trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells = [];
  let cell = "";
  let escaped = false;
  let inCode = false;
  for (const char of value) {
    if (escaped) {
      cell += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
      cell += char;
    } else if (char === "`") {
      inCode = !inCode;
      cell += char;
    } else if (char === "|" && !inCode) {
      cells.push(cell.trim().replace(/\\\|/g, "|"));
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim().replace(/\\\|/g, "|"));
  return cells;
}

function markdownTableAlignment(cell) {
  const value = String(cell || "").trim();
  if (!/^:?-{3,}:?$/.test(value)) return null;
  if (value.startsWith(":") && value.endsWith(":")) return "center";
  if (value.endsWith(":")) return "right";
  return "left";
}

// highlight.js 11.10 支持的语言白名单（common 版 + 扩展语言包 langs/）
// 不在此列表中的语言会被映射到近似语言，hljs 无法识别时会自动 fallback 到 text
const HLJS_SUPPORTED = new Set([
  // highlight.min.js common 版
  "python","javascript","typescript","java","c","cpp","csharp","rust","go",
  "php","ruby","bash","shell","sql","html","css","scss","less","xml","json",
  "yaml","markdown","kotlin","swift","scala","lua","r","perl","fortran",
  "ini","toml","makefile","tex","bat","diff","graphql","proto","handlebars",
  "scala","fortran",
  "jsx","tsx","js","ts","py","rb","rs","cs","sh","hbs",
  // langs/ 扩展语言包
  "powershell","dockerfile","cmake","groovy","dart","nginx","nsis","apache",
  "properties","haskell","elixir","clojure","vb",
]);
// highlight.js 不支持但有近似语言可映射
const HLJS_FALLBACK = {
  solidity: "javascript",          // hljs 暂无 solidity，近似 JS
  terraform: "hcl",                // hljs 暂无 terraform，若 hcl 也没有则 fallback text
  hcl: "text",                     // hljs 暂无 hcl
  matlab: "octave",                // hljs 可能有 octave
  "objective-c": "c",              // objc 近似 c
  m: "c",                          // iOS .m 扩展名默认当 c 处理
  mm: "cpp",                       // iOS .mm 默认当 cpp 处理
  cof: "coffeescript",             // coffeescript
  elm: "elm",
  reasonml: "ocaml",
  git: "diff",                     // hljs 无 git 语法，用 diff 近似
};

// ── JSON 树形视图渲染（bejson 风格：可折叠、类型标记、key-value 对齐） ──
// 判断文本内容是否疑似 JSON（宽松检测）
function looksLikeJson(content) {
  if (typeof content !== "string") return false;
  const text = content.trim();
  if (!text) return false;
  if (/^[{[]/.test(text)) return true;
  if (/[{[]\s*["']?[A-Za-z_$][\w$]*["']?\s*:/.test(text)) return true;
  return false;
}

// 判断当前文件是否可作为 JSON 预览
function canPreviewAsJson() {
  if (state.currentIsMarkdown) return false;
  const ext = (state.currentPath || "").split(".").pop()?.toLowerCase() || "";
  if (/^json(c|5)?$/.test(ext)) return true;
  if (/^txt|text|log$/.test(ext) && looksLikeJson(state.currentContent || els.editor.value || "")) return true;
  return false;
}

/* ── 本机 HTML 文档渲染 ──────────────────────────────────────────────
 * 定位：`.html/.htm/.xhtml` 在「编辑」态仍以源码呈现（可改、可 Ctrl+S 保存），
 * 「阅读」态与编辑态右侧预览把它们按网页画出来 —— 与 JSON 的「编辑=源码 /
 * 预览=树形」双轨保持一致。
 *
 * 安全边界（与 Markdown 里用户自写的 html 围栏的关键差别）：
 *   打开一个从网上下载的 .html 是**不可信输入**，所以沙箱**不含 allow-same-origin**，
 *   帧内落到独立 opaque origin：读不到 parent、读不到主站 localStorage/cookie，
 *   也调不动 /api/save、/api/files 与 IPC 桥。同时不给 allow-popups /
 *   allow-top-navigation，避免帧内脚本弹窗或把整个应用导航走。
 *
 * 已知限制：桌面端是本机自定义协议（tauri://），srcdoc 的 base URL 继承父文档，
 * 所以 `./style.css`、`./img/a.png` 这类相对路径解析到本机协议下、必然拿不到东西
 * （只有 Markdown 的 `![](source/x.webp)` 有专门通道）。
 * 注意云端是 http 站点，同一份 HTML 在云端 base 会落在站点根上 —— 相对路径不一定
 * 404（命中站点自带文件时甚至会串味），两端表现不同，别照搬这里的结论。
 * 页面上给出明确提示，避免被误判成「渲染坏了」。
 */
const HTML_DOC_EXT_RE = /\.(html?|xhtml)$/i;
// 内嵌网页统一沙箱策略（本机 .html 文档预览 + Markdown 里的 html 围栏 / chart 自包含页）。
// 关键是**不给 allow-same-origin**：allow-scripts 与 allow-same-origin 同时给等于没有沙箱
// （OWASP 明确列为反模式）—— 帧内脚本会拿到与本页同源的权限，能读 parent.document、
// 读 localStorage 里的登录态，也能直接同源请求 /api/*。
// 去掉后帧内落到独立 opaque origin，只保留脚本执行、表单与模态框。
const HTML_DOC_SANDBOX = "allow-scripts allow-forms allow-modals";
/* 帧高上限：原先写死 20000px，长网页会被截断，变成「外层滚 + 帧内滚」两层滚动
 * （2026-10-13 实测：542KB 的文档内容高 443608px，只给到 20000px）。放宽后常见长文
 * 一屏到底；真正超限的极端文档由「放大」全屏视图兜底。这同时是安全阀 —— 帧内可上报
 * 任意 h，不 clamp 会被构造出天文数字高度。 */
const HTML_FRAME_MAX_HEIGHT = 200000;
/* 注入到 srcdoc 最前面的高度上报脚本：沙箱帧与父页是 opaque origin，父页量不到内容高度，
 * 由帧内自己把 scrollHeight postMessage 出来，父页据此把 iframe 撑到内容高度 ——
 * 否则整页网页挤在固定小窗里，嵌套滚动很难用（真机反馈 v2.1.41）。 */
const HTML_FRAME_RESIZE_SCRIPT = '<script>(function(){function p(){var d=document.documentElement,b=document.body;var h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0);try{parent.postMessage({type:"mt-html-frame-height",h:Math.ceil(h)},"*")}catch(_){}}function s(){p();if(window.ResizeObserver){try{new ResizeObserver(p).observe(document.documentElement)}catch(_){}}else{setInterval(p,500)}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",s)}else{s()}})();</script>';

/**
 * 父页侧：接收沙箱帧上报的内容高度并调整对应 iframe。
 * 必须校验 event.source === frame.contentWindow，只认自家帧；高度 clamp 防异常值。
 */
function installHtmlFrameAutoHeight() {
  if (window.__mtHtmlFrameAutoHeightInstalled) return;
  window.__mtHtmlFrameAutoHeightInstalled = true;
  window.addEventListener("message", (event) => {
    const d = event.data;
    if (!d || d.type !== "mt-html-frame-height") return;
    const h = Number(d.h);
    if (!Number.isFinite(h) || h <= 0) return;
    document.querySelectorAll("iframe.html-inline-frame").forEach((frame) => {
      if (!frame.isConnected || frame.contentWindow !== event.source) return;
      const clamped = Math.min(Math.max(Math.ceil(h) + 12, 240), HTML_FRAME_MAX_HEIGHT);
      frame.style.height = `${clamped}px`;
    });
  });
}

function isHtmlDocPath(p) {
  return HTML_DOC_EXT_RE.test(String(p || ""));
}

function canPreviewAsHtml() {
  if (state.currentIsMarkdown) return false;
  return isHtmlDocPath(state.currentPath);
}

// 内容指纹：编辑态预览每次刷新都会重渲染，用指纹保证「内容没变就不重建 iframe」，
// 否则帧内脚本会被反复执行（副作用 + 卡顿）。
function htmlDocDigest(text) {
  const s = String(text || "");
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

/**
 * 把 HTML 文档渲染为沙箱 iframe。
 * @param {HTMLElement} container 目标容器（编辑态预览 / 阅读态正文）
 * @param {string} source HTML 源码
 * @param {{defer?: boolean, force?: boolean}} [options] defer=true 时先不装载 srcdoc，等容器可见再激活；
 *        force=true 时即使内容未变也重建（用于卸载后台 iframe）
 */
function renderHtmlPreview(container, source, options = {}) {
  if (!container) return;
  const content = String(source ?? "");
  const key = htmlDocDigest(content);
  const prev = container.querySelector(":scope > .html-doc-block");
  if (!options.force && prev && prev.dataset.htmlKey === key) return; // 内容未变：复用现有 iframe
  const block = document.createElement("div");
  block.className = "html-doc-block";
  block.dataset.htmlKey = key;

  const bar = document.createElement("div");
  bar.className = "html-doc-bar";
  const label = document.createElement("span");
  label.className = "html-doc-label";
  label.textContent = "网页预览";
  const hint = document.createElement("span");
  hint.className = "html-doc-hint";
  hint.textContent = "按网页原样加载（脚本在沙箱内运行）；相对路径资源不可用";
  bar.append(label, hint);

  const frame = document.createElement("iframe");
  frame.className = "html-inline-frame html-doc-frame";
  frame.setAttribute("sandbox", HTML_DOC_SANDBOX);
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("title", "HTML 文档预览");

  block.append(bar, frame);
  container.classList.remove("empty-state");
  container.replaceChildren(block);
  decorateHtmlInlineBlocks(container);

  if (options.defer) {
    // 阅读态容器先不装 srcdoc：等切到阅读模式再激活。
    // 否则同一篇文档会同时存在两个 iframe，脚本被跑两遍（且第 2 个还在后台）。
    container.__pendingHtml = { frame, content: HTML_FRAME_RESIZE_SCRIPT + content };
  } else {
    frame.srcdoc = HTML_FRAME_RESIZE_SCRIPT + content;
  }
}

/** 激活延时装载的 HTML 预览（切到阅读模式时调用）。 */
function activateDeferredHtml(container) {
  const pending = container && container.__pendingHtml;
  if (!pending || !pending.frame) return;
  container.__pendingHtml = null;
  if (!pending.frame.isConnected) return;
  try { pending.frame.srcdoc = pending.content; } catch (_) {}
}

// 把容器中所有 .json-code-block 替换为 bejson 风格树形视图
// 用于 Markdown 渲染后处理（阅读模式 + 编辑模式预览 + chunked 分片渲染）
function processJsonCodeBlocks(container) {
  if (!container || typeof renderJsonTree !== "function") return;
  try {
    const jsonBlocks = container.querySelectorAll(".json-code-block:not(.details)");
    jsonBlocks.forEach((block) => {
      const raw = block.getAttribute("data-json-raw") || "";
      if (!raw) return;
      try {
        const tree = renderJsonTree(raw);
        if (tree) {
          // 用真实 DOM 节点替换，保留 renderJsonNode 上的 addEventListener 折叠/展开事件
          const details = document.createElement("details");
          details.className = "json-code-block details";
          details.open = true;

          const summary = document.createElement("summary");
          summary.className = "json-code-summary";
          summary.textContent = "📋 JSON 树形视图";
          details.appendChild(summary);

          const wrapper = document.createElement("div");
          wrapper.className = "json-tree-wrapper";
          wrapper.appendChild(tree);
          details.appendChild(wrapper);

          const rawDetails = document.createElement("details");
          rawDetails.className = "json-code-raw";
          const rawSummary = document.createElement("summary");
          rawSummary.textContent = "查看原始代码";
          rawDetails.appendChild(rawSummary);
          const pre = block.querySelector("pre");
          if (pre) rawDetails.appendChild(pre.cloneNode(true));
          details.appendChild(rawDetails);

          block.replaceWith(details);
        }
      } catch (e) { return; }
    });
  } catch (_) {}
}

// 宽松 JSON 修复：处理常见非标准 JSON 格式
function repairJson(text) {
  let s = text.trim();
  // 去除 JS 风格注释（// 行注释 和 /* */ 块注释）
  s = s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  // 未加引号的 key：{name:} → {"name":}（只处理冒号前的裸 key）
  s = s.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
  // 单引号字符串 → 双引号
  s = s.replace(/'([^']*)'/g, '"$1"');
  // 去除尾随逗号
  s = s.replace(/,(\s*[}\]])/g, "$1");
  return s;
}

// 从混合文本中提取第一个完整 JSON 对象/数组（自动补全缺失的括号）
function extractFirstJsonObject(text) {
  const start = text.search(/[{[]/);
  if (start < 0) return null;
  const openCh = text[start];
  const closeCh = openCh === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  // 括号不匹配：从末尾逐步缩短并补全
  const partial = text.slice(start);
  let shortage = depth;
  let suffix = "";
  for (let i = 0; i < shortage; i++) suffix += closeCh;
  // 尝试在 partial 的不同截断位置补全括号
  for (let end = partial.length; end >= start; end--) {
    let candidate = partial.slice(0, end);
    // 去除末尾不完整的 token（如 "key": 或 "key": va）
    candidate = candidate.replace(/[,{[]\s*$/, "").replace(/"([^"]*)$/, '"$1"');
    // 重新计算深度
    let d = 0, ins = false, esc = false;
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') { ins = !ins; continue; }
      if (ins) continue;
      if (ch === "{") d++; else if (ch === "}") d--;
      else if (ch === "[") d++; else if (ch === "]") d--;
    }
    if (d <= 0) continue;
    let fix = "";
    while (d > 0) { fix += "}"; d--; }
    try {
      JSON.parse(candidate + fix);
      return candidate + fix;
    } catch (_) {}
  }
  return null;
}

function renderJsonTree(content) {
  if (typeof content !== "string" || !content.trim()) return null;
  let data;
  let isRepaired = false;
  // 三级解析策略：严格 → 修复 → 提取
  try {
    data = JSON.parse(content);
  } catch (e) {
    // 二级：宽松修复
    try {
      data = JSON.parse(repairJson(content));
      isRepaired = true;
    } catch (_) {
      // 三级：从混合文本中提取第一个 JSON 对象
      const extracted = extractFirstJsonObject(content);
      if (extracted) {
        try {
          data = JSON.parse(extracted);
          isRepaired = true;
        } catch (__) { return null; }
      } else {
        return null;
      }
    }
  }
  const container = document.createElement("div");
  container.className = "json-tree";
  // 存储原始内容与格式化后内容，供复制按钮使用（避免从渲染后的 DOM 提取导致混入折叠符号）
  try { container.setAttribute("data-json-raw", content); } catch (_) {}
  let formatted = content;
  try { formatted = JSON.stringify(data, null, 2); } catch (_) {}
  try { container.setAttribute("data-json-formatted", formatted); } catch (_) {}

  // 顶部工具栏：复制按钮
  const toolbar = document.createElement("div");
  toolbar.className = "json-toolbar";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "json-copy-btn";
  copyBtn.textContent = "复制 JSON";
  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const text = container.getAttribute("data-json-formatted") || container.getAttribute("data-json-raw") || "";
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制 JSON"; }, 1500);
    }).catch(() => {
      // 回退方案：用临时 textarea
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-99999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        copyBtn.textContent = "已复制";
        setTimeout(() => { copyBtn.textContent = "复制 JSON"; }, 1500);
      } catch (__) {
        copyBtn.textContent = "复制失败";
        setTimeout(() => { copyBtn.textContent = "复制 JSON"; }, 1500);
      }
    });
  });
  toolbar.appendChild(copyBtn);
  container.appendChild(toolbar);

  const root = renderJsonNode(data, "", true);
  container.appendChild(root);
  return container;
}

function renderJsonNode(value, key = "", isRoot = false) {
  const row = document.createElement("div");
  row.className = "json-row";

  const type = jsonValueType(value);
  const isContainer = type === "object" || type === "array";

  // 可折叠的容器节点
  if (isContainer) {
    const toggle = document.createElement("span");
    toggle.className = "json-toggle";
    toggle.textContent = "▼";
    // 注意：不在此绑定 click 事件，改由容器级事件委托（handleJsonTreeToggle）统一处理，
    // 避免 innerHTML 序列化导致 addEventListener 丢失。
    row.appendChild(toggle);

    // 存储折叠摘要所需数据，供事件委托读取
    const childCount = type === "object" ? Object.keys(value).length : value.length;
    row.setAttribute("data-json-child-count", String(childCount));
    row.setAttribute("data-json-is-array", type === "array" ? "1" : "0");

    const keySpan = document.createElement("span");
    keySpan.className = "json-key";
    keySpan.textContent = key ? `"${key}"` : "";
    if (key) row.appendChild(keySpan);

    const braceOpen = document.createElement("span");
    braceOpen.className = "json-brace";
    braceOpen.textContent = type === "object" ? "{" : "[";
    row.appendChild(braceOpen);

    const childContainer = document.createElement("div");
    childContainer.className = "json-children";

    if (type === "object") {
      const entries = Object.entries(value);
      entries.forEach(([k, v], i) => {
        const childRow = renderJsonNode(v, k, false);
        if (i < entries.length - 1) childRow.classList.add("json-has-comma");
        childContainer.appendChild(childRow);
      });
    } else {
      value.forEach((v, i) => {
        const childRow = renderJsonNode(v, "", false);
        if (i < value.length - 1) childRow.classList.add("json-has-comma");
        childContainer.appendChild(childRow);
      });
    }

    row.appendChild(childContainer);

    const braceClose = document.createElement("div");
    braceClose.className = "json-row json-brace-close";
    const closeSpan = document.createElement("span");
    closeSpan.className = "json-brace";
    closeSpan.textContent = type === "object" ? "}" : "]";
    braceClose.appendChild(closeSpan);
    row.appendChild(braceClose);
  } else {
    // 叶子节点
    const indent = document.createElement("span");
    indent.className = "json-toggle";
    row.appendChild(indent);

    if (key) {
      const keySpan = document.createElement("span");
      keySpan.className = "json-key";
      keySpan.textContent = `"${key}"`;
      row.appendChild(keySpan);
    }

    const colon = document.createElement("span");
    colon.className = "json-colon";
    colon.textContent = ":";
    row.appendChild(colon);

    const valueSpan = document.createElement("span");
    valueSpan.className = `json-value json-${type}`;
    valueSpan.textContent = formatJsonValue(value, type);
    row.appendChild(valueSpan);
  }

  return row;
}

function updateCollapsedSummary(row, value) {
  // 折叠时在 { 或 [ 后显示摘要，如 { 5 keys } 或 [ 3 items ]
  const summary = row.querySelector(".json-summary");
  if (summary) summary.remove();
  if (row.classList.contains("collapsed")) {
    const count = value && typeof value === "object"
      ? (Array.isArray(value) ? value.length : Object.keys(value).length)
      : 0;
    const summarySpan = document.createElement("span");
    summarySpan.className = "json-summary";
    summarySpan.textContent = Array.isArray(value) ? ` ${count} items` : ` ${count} keys`;
    const braceOpen = row.querySelector(".json-brace");
    if (braceOpen) braceOpen.after(summarySpan);
  }
}

// JSON 树形视图折叠/展开——document 捕获阶段事件委托
// 不依赖 :scope 选择器（部分 WebView2 版本 querySelector(":scope >") 会抛 SyntaxError 导致静默失败）
// 改用 data 属性 + row.children 遍历，确保最大兼容性
function handleJsonTreeToggle(event) {
  const toggle = event.target.closest(".json-toggle");
  if (!toggle) return false;
  const row = toggle.closest(".json-row");
  if (!row) return false;
  // 仅容器节点可折叠：renderJsonNode 在容器节点上设置了 data-json-child-count
  if (row.getAttribute("data-json-child-count") === null) return false;

  event.preventDefault();
  event.stopImmediatePropagation();

  const collapsed = row.classList.toggle("collapsed");
  toggle.textContent = collapsed ? "\u25b6" : "\u25bc";

  // 折叠摘要：遍历 row.children 查找直接子元素，避免 :scope 选择器
  const kids = row.children;
  let summaryEl = null;
  let braceOpenEl = null;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.classList.contains("json-summary")) summaryEl = c;
    else if (c.classList.contains("json-brace") && !braceOpenEl) braceOpenEl = c;
  }
  if (summaryEl) summaryEl.remove();
  if (collapsed) {
    const count = row.getAttribute("data-json-child-count") || "0";
    const isArray = row.getAttribute("data-json-is-array") === "1";
    const summarySpan = document.createElement("span");
    summarySpan.className = "json-summary";
    summarySpan.textContent = isArray ? " " + count + " items" : " " + count + " keys";
    if (braceOpenEl) braceOpenEl.after(summarySpan);
    else row.appendChild(summarySpan);
  }
  return true;
}

// 在 document 捕获阶段统一处理 JSON 折叠/展开，确保在任何其他处理器之前拦截，
// 避免被 els.preview/els.markdownView 以外的容器或事件拦截导致无响应
document.addEventListener("click", (event) => {
  handleJsonTreeToggle(event);
}, true);

function jsonValueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function formatJsonValue(value, type) {
  switch (type) {
    case "string": return `"${value}"`;
    case "null": return "null";
    case "undefined": return "undefined";
    default: return String(value);
  }
}

// ── 非 Markdown 文件：语法高亮代码预览（抽离为公共函数） ──
function renderCodePreview(container, content, ext) {
  const lang = normalizeCodeLanguage(ext);
  const preview = document.createElement("pre");
  preview.className = "code-preview";
  preview.style.whiteSpace = "pre-wrap";
  preview.style.wordBreak = "break-word";
  preview.style.padding = "16px";
  preview.style.fontFamily = "var(--mono-font, 'Cascadia Code', 'Fira Code', Consolas, monospace)";
  preview.style.fontSize = "var(--doc-font-size, 14px)";
  preview.style.lineHeight = "1.6";
  preview.style.tabSize = "4";
  preview.dataset.language = lang;
  const codeEl = document.createElement("code");
  codeEl.className = `language-${lang}`;
  codeEl.textContent = content || "";
  preview.appendChild(codeEl);
  container.appendChild(preview);
  highlightCodeBlocks(container);
}

function normalizeCodeLanguage(value) {
  const raw = String(value || "").trim().toLowerCase();
  const aliases = {
    js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
    ts: "typescript", tsx: "typescript", py: "python", pyw: "python", rb: "ruby",
    sh: "bash", shell: "bash", zsh: "bash", ps: "powershell", ps1: "powershell",
    yml: "yaml", md: "markdown", c: "c", h: "c", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
    "c++": "cpp", cs: "csharp", "c#": "csharp", rs: "rust", golang: "go", goh: "go",
    txt: "text", plain: "text", "text/plain": "text",
    // Windows 脚本
    bat: "bat", cmd: "bat", batch: "bat", psm1: "powershell",
    // 脚本语言
    vbs: "vb", vba: "vb", vb: "vb",
    pl: "perl", pm: "perl",
    php: "php", php3: "php", php4: "php", php5: "php", phtml: "php",
    lua: "lua",
    r: "r", rmd: "r",
    scala: "scala", sc: "scala",
    swift: "swift",
    kt: "kotlin", kts: "kotlin",
    dart: "dart",
    // 配置/标记语言
    ini: "ini", cfg: "ini", conf: "ini", properties: "properties", prop: "properties",
    toml: "toml",
    xml: "xml", svg: "xml", xhtml: "xml", wsdl: "xml", xslt: "xml", jsp: "xml", aspx: "xml", cshtml: "xml",
    sql: "sql", ddl: "sql", dml: "sql",
    html: "html", htm: "html",
    css: "css", scss: "scss", sass: "scss", less: "less",
    json: "json", jsonc: "json", json5: "json",
    // 构建/脚本
    make: "makefile", makefile: "makefile", mk: "makefile", gmk: "makefile", gnumake: "makefile",
    dockerfile: "dockerfile", docker: "dockerfile",
    cmake: "cmake", cmakelists: "cmake",
    groovy: "groovy", gradle: "groovy",
    // 其他常见
    nsis: "nsis", nsh: "nsis",
    nginx: "nginx",
    htaccess: "apache", apache: "apache",
    gitignore: "git", git: "git", dockerignore: "dockerfile", gitattributes: "git",
    // 更多工程语言（hljs 支持的）
    graphql: "graphql", gql: "graphql",
    proto: "proto", protobuf: "proto",
    handlebars: "handlebars", hbs: "handlebars",
    tex: "tex", latex: "tex",
    diff: "diff", patch: "diff",
    haskell: "haskell", hs: "haskell",
    elixir: "elixir", ex: "elixir", exs: "elixir",
    clojure: "clojure", clj: "clojure", cljs: "clojure",
    // 框架/扩展：Vue / React(JSX) / TSX → 近似映射
    vue: "html", vuejs: "html", svelte: "html",
    jsx: "javascript", react: "javascript", "react-jsx": "javascript",
    tsx: "typescript", "react-tsx": "typescript",
    // CSV/表格 → 纯文本（hljs 没有原生 csv）
    csv: "text", tsv: "text",
    // hljs 不支持但有近似可映射
    solidity: HLJS_FALLBACK.solidity,
    terraform: HLJS_FALLBACK.terraform,
    matlab: "text",
    "objective-c": "c",
    m: "c", mm: "cpp",
  };
  // 自定义特殊渲染标记（非 hljs 语言，绕过白名单校验）
  const SPECIAL = new Set(["mermaid", "excalidraw", "chart", "html-inline", "html-web", "raw-html"]);
  let normalized = aliases[raw] || raw;
  // hljs 实际不支持 且 非特殊渲染标记 → 用 text
  if (!SPECIAL.has(normalized) && normalized !== "text" && !HLJS_SUPPORTED.has(normalized)) {
    normalized = "text";
  }
  return /^[a-z0-9_+-]{1,24}$/.test(normalized) ? normalized : "text";
}



function renderMarkdown(source, options = {}) {
  const searchTerm = options.searchTerm || "";
  const editTools = options.editTools === true;
  // bugfix: 多行块级公式 $$\n公式体\n$$ 会被逐行 for + <p>${inlineMarkdown(line)}</p> 拆开，
  // inlineMarkdown 的 $$[\s\S]+? 正则跨不过 <p> 边界（且逐行正则本质也跨行不到），
  // 导致阅读模式/编辑预览里常见的"换行写的块级公式"全部空白。
  // 处理流程与 markdown-worker 保持一致：先按代码 fence 分段，非 fence 段把 $$...$$
  // 整段替换为占位符，HTML 生成完再还原为 math-block span。
  const mathBlockPlaceholders = [];
  const preprocessed = (() => {
    const rawLines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    let inF = false;
    const segments = [];
    let buf = "";
    for (const line of rawLines) {
      if (line.startsWith("```")) {
        if (!inF) {
          segments.push({ fence: false, text: buf });
          buf = line + "\n";
          inF = true;
        } else {
          buf += line + "\n";
          segments.push({ fence: true, text: buf });
          buf = "";
          inF = false;
        }
        continue;
      }
      buf += line + "\n";
    }
    if (buf) segments.push({ fence: inF, text: buf });
    let rebuilt = "";
    for (const seg of segments) {
      if (seg.fence) rebuilt += seg.text;
      else rebuilt += seg.text.replace(/\$\$([\s\S]+?)\$\$/g, (match, math) => {
        const idx = mathBlockPlaceholders.length;
        mathBlockPlaceholders.push(math);
        return `\u0000MBLK_${idx}_MBLK\u0000`;
      });
    }
    if (rebuilt.endsWith("\n")) rebuilt = rebuilt.slice(0, -1);
    return rebuilt;
  })();
  const lines = preprocessed.split("\n");
  const html = [];
  let h1Index = 0;
  let h2Index = 0;
  let h3Index = 0;
  let h4Index = 0;
  let inCode = false;
  let code = [];
  let codeLanguage = "text";
  let list = null;
  let table = [];
  let tableStartLine = -1;
  let blockquote = [];
  let blockquoteStartLine = -1;
  let codeStartLine = -1;
  let detailsBlock = null; // { startLine, lines: [] }
  const footnoteDefs = [];

  const flushList = () => {
    if (!list) return;
    const hasTasks = list.items.some((item) => item.task);
    const listClass = hasTasks ? ' class="contains-task-list"' : "";
    const items = list.items.map((item) => `<li${item.task ? ' class="task-list-item"' : ""}>${item.html}</li>`).join("");
     html.push(`<${list.type}${listClass} data-source-line="${list.startLine}">${items}</${list.type}>`);
    list = null;
  };
  const CALLOUT_DEFAULT_TITLES = {
    note: "备注", info: "信息", tip: "提示", success: "成功", warning: "警告",
    todo: "待办", important: "重要", caution: "注意", danger: "危险",
    failure: "失败", bug: "缺陷", question: "疑问", quote: "引用",
    abstract: "摘要", example: "示例",
  };
  // callout 类型集合（用于 indexOf 快速校验，避免长正则漏匹配）
  const CALLOUT_TYPES = new Set(["note","info","tip","warning","danger","quote","success","question","bug","example","failure","abstract","todo","important","caution"]);
  const flushBlockquote = () => {
    if (!blockquote.length) return;
    const rawFirst = blockquote[0];
    // 1. 递归剥除所有嵌套层级的 > 前缀，支持 > > [!type] 多层嵌套写法。
    let firstClean = rawFirst;
    while (/^>\s?/.test(firstClean)) firstClean = firstClean.replace(/^>\s?/, "");
    firstClean = firstClean.trim();
    // 2. 用 indexOf 定位第一个 [! 标记，兼容任意前导污染字符。
    const anchorIdx = firstClean.indexOf("[!");
    let calloutHeader = anchorIdx >= 0 ? firstClean.slice(anchorIdx) : firstClean;
    // 3. 再次清理：确保 [! 是行首真正的起点，去除 [! 之前残留的空白或标点
    calloutHeader = calloutHeader.replace(/^\s+/, "");
    // 4. 用 indexOf + Set 提取类型，不依赖复杂正则锚定：
    //    格式是 [!type] 标题文本 → 定位 "]" 后即可切片出类型和标题。
    let type = null;
    let explicitTitle = "";
    if (calloutHeader.startsWith("[!")) {
      const closeBracket = calloutHeader.indexOf("]");
      if (closeBracket > 2) {
        const rawType = calloutHeader.slice(2, closeBracket).trim().toLowerCase();
        if (CALLOUT_TYPES.has(rawType)) {
          type = rawType;
          explicitTitle = calloutHeader.slice(closeBracket + 1).trim();
        }
      }
    }
    if (type) {
      const defaultTitle = CALLOUT_DEFAULT_TITLES[type] || type.charAt(0).toUpperCase() + type.slice(1);
      const title = explicitTitle || defaultTitle;
      // 内容行：剥离所有层级 `> ` 前缀，支持 > > 内容、> > > 内容等多层嵌套
      const body = blockquote.slice(1).map((l) => {
        let clean = l;
        while (/^>\s?/.test(clean)) clean = clean.replace(/^>\s?/, "");
        return clean;
      });
      const titleHtml = `<strong class="callout-title">${inlineMarkdown(title, searchTerm)}</strong>`;
      const bodyHtml = body.map((l) => inlineMarkdown(l, searchTerm)).filter(Boolean).join("<br />");
      // data-callout-type 用作 CSS 属性选择器的双重保障，避免 class 特异性丢失导致同色
       html.push(`<div class="callout callout-${type}" data-callout-type="${type}" data-source-line="${blockquoteStartLine}">${titleHtml}${bodyHtml ? `<div class="callout-body">${bodyHtml}</div>` : ""}</div>`);
    } else {
      const content = blockquote.map((l) => inlineMarkdown(l, searchTerm)).join("<br />");
       html.push(`<blockquote data-source-line="${blockquoteStartLine}">${content}</blockquote>`);
    }
     blockquote = [];
     blockquoteStartLine = -1;
  };
  const flushDetails = () => {
    if (!detailsBlock) return;
    const { lines, startLine } = detailsBlock;
    // 按行处理 details 块：先替换摘要标签内联渲染，再逐行分类输出。
    // 关键：不要把「已包含 HTML 标签（details/summary 开闭）」的行送入 inlineMarkdown，
    // 否则 inlineMarkdown 内部 escapeHtml 会把 < 转义为 &lt;，导致折叠块退化为纯文本。
    let processed = lines.slice();
    // 1) 先做跨行的 summary 内容渲染（<summary>文本</summary> → 文本走 inlineMarkdown 后包回标签）
    try {
      const joined = processed.join("\u0001"); // 用不可见字符做连接，避免与原始内容冲突
      const rendered = joined.replace(/<summary>([\s\S]*?)<\/summary>/g, (_, content) => {
        const text = String(content || "").replace(/\u0001/g, "\n").trim();
        return `<summary>${inlineMarkdown(text, searchTerm)}</summary>`;
      });
      processed = rendered.split("\u0001");
    } catch (_) { /* fallback 不做跨行渲染 */ }
    // 2) 逐行分类输出：含 HTML 标签行 → 直接保留原始标签；纯文本行 → inlineMarkdown + <p> 包装
    const renderedParts = [];
    for (let j = 0; j < processed.length; j++) {
      const p = processed[j];
      const trimmed = p.trim();
      // 快速判断该行是否包含 HTML 标签字符：
      //   检查是否存在「<」紧跟「字母或 /」（HTML 开闭标签特征）。
      // 有则认为该行应直接保留（我们已在上一步渲染了 summary 内容），不再二次转义；
      // 无则当作普通 Markdown 段落文本，用 inlineMarkdown 渲染。
      const hasHtmlTag = /<[a-zA-Z\/!?]/.test(p);
      if (hasHtmlTag) {
        renderedParts.push(p);
      } else if (trimmed) {
        renderedParts.push(`<p>${inlineMarkdown(trimmed, searchTerm)}</p>`);
      } else {
        renderedParts.push(p);
      }
    }
    html.push(`<div data-source-line="${startLine}">${renderedParts.join("\n")}</div>`);
    detailsBlock = null;
  };
  const flushTable = () => {
    if (!table.length) return;
    const rows = table.map(splitMarkdownTableRow);
    if (rows.length > 1) {
      const [head, divider, ...body] = rows;
      const alignments = divider.map(markdownTableAlignment);
      const columnCount = head.length;
      const cell = (tag, value, index) => `<${tag} style="text-align:${alignments[index] || "left"}">${inlineMarkdown(value || "", searchTerm)}</${tag}>`;
      const tableHtml = `<table><thead><tr>${head.map((value, index) => cell("th", value, index)).join("")}</tr></thead><tbody>${body.map((row) => `<tr>${Array.from({ length: columnCount }, (_, index) => cell("td", row[index], index)).join("")}</tr>`).join("")}</tbody></table>`;
      // 编辑模式预览中提供行/列扩展工具，回写源码；阅读模式与导出不含工具。
      if (editTools && tableStartLine >= 0) {
        const tools = `<div class="md-table-tools" data-table-start="${tableStartLine}">
          <button type="button" class="md-table-tool" data-table-action="addRow" title="在末尾追加一行">+ 行</button>
          <button type="button" class="md-table-tool" data-table-action="addCol" title="追加一列">+ 列</button>
          <button type="button" class="md-table-tool" data-table-action="removeCol" title="删除最后一列" ${columnCount <= 1 ? "disabled" : ""}>- 列</button>
        </div>`;
         html.push(`<div class="markdown-table-wrap" data-source-line="${tableStartLine}">${tools}${tableHtml}</div>`);
      } else {
         html.push(`<div class="markdown-table-wrap" data-source-line="${tableStartLine}">${tableHtml}</div>`);
      }
    }
    table = [];
    tableStartLine = -1;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // ===== details 细节块（HTML5 折叠块）累积状态机 =====
    // 使用小写化 + indexOf 进行检测，绕过正则对空白/标签属性的敏感性，
    // 兼容：行首空白、行尾 \r、<details open>、<details class="x">、同行摘要写法等。
    const lowerLine = line.toLowerCase().replace(/\r/g, "");
    const hasOpenTag = lowerLine.indexOf("<details") >= 0;
    const hasCloseTag = lowerLine.indexOf("</details>") >= 0;
    // 确认 <details 是真正的 HTML 标签：其后必须紧跟空白、'>' 或在行尾。
    // 避免误匹配 "xxx<detailsxxx" 这种纯文本里的子串。
    let detailsStart = false;
    if (hasOpenTag) {
      const openPos = lowerLine.indexOf("<details");
      const afterTag = lowerLine.charAt(openPos + 8);
      if (!afterTag || afterTag === ">" || /\s/.test(afterTag)) {
        // 额外保险：<details 之前只允许空白字符或行首，避免 "abc<details>" 这种文本
        const beforeOpen = lowerLine.slice(0, openPos);
        if (!beforeOpen || /^\s*$/.test(beforeOpen)) detailsStart = true;
      }
    }
    const detailsEnd = hasCloseTag;
    if (detailsBlock) {
      detailsBlock.lines.push(line);
      if (detailsEnd) flushDetails();
      continue;
    }
    if (detailsStart) {
      flushList();
      flushTable();
      flushBlockquote();
      detailsBlock = { startLine: i, lines: [line] };
      if (detailsEnd && lowerLine.indexOf("</details>") > lowerLine.indexOf("<details")) {
        // 单行闭合的极简 details（如 <details><summary>x</summary>y</details> 写在一行）
        flushDetails();
      }
      continue;
    }
    if (line.startsWith("```")) {
      flushList();
      flushTable();
      flushBlockquote();
      if (inCode) {
        const raw = code.join("\n");
        const normalizedLang = normalizeCodeLanguage(codeLanguage);
        if (normalizedLang === "mermaid") {
          html.push(`<div class="chart-block mermaid-block" data-chart="mermaid" data-source-line="${codeStartLine}"><pre class="mermaid-source">${escapeHtml(raw)}</pre><div class="mermaid-container" aria-label="Mermaid 图表"></div></div>`);
        } else if (normalizedLang === "excalidraw") {
          html.push(`<div class="chart-block excalidraw-block" data-chart="excalidraw" data-source-line="${codeStartLine}"><pre class="excalidraw-source">${escapeHtml(raw)}</pre><div class="excalidraw-container" aria-label="Excalidraw 绘图"></div></div>`);
        } else if (normalizedLang === "chart") {
          // Chart.js / ECharts JSON：识别后转自包含 iframe，识别失败 fallback 为 JSON 代码块
          const chartHtml = detectAndBuildChartHtml(raw);
          if (chartHtml) {
            html.push(`<div class="html-inline-block"><iframe class="html-inline-frame" sandbox="${HTML_DOC_SANDBOX}" srcdoc="${escapeHtml(HTML_FRAME_RESIZE_SCRIPT + chartHtml)}"></iframe></div>`);
          } else {
            html.push(`<div class="code-block" data-language="chart"><span class="code-language">chart JSON</span><button class="code-copy" type="button">\u590d\u5236</button><pre><code class="language-json">${escapeHtml(raw)}</code></pre></div>`);
          }
        } else if (normalizedLang === "html-inline" || normalizedLang === "raw-html" || (normalizedLang === "html" && /^\s*<!doctype\s+html|<html[\s>]|<!DOCTYPE\s+HTML/i.test(raw))) {
          // html fence 若包含完整 HTML 文档结构（DOCTYPE / <html>），当作 iframe 内嵌渲染；普通 html 片段仍走高亮
          html.push(`<div class="html-inline-block"><iframe class="html-inline-frame" sandbox="${HTML_DOC_SANDBOX}" srcdoc="${escapeHtml(HTML_FRAME_RESIZE_SCRIPT + raw)}"></iframe></div>`);
        } else if (normalizedLang === "html-web") {
          const url = String(raw || "").trim().split("\n")[0].trim();
          const safeUrl = /^https?:\/\//i.test(url) ? url : "";
          if (safeUrl) {
            html.push(`<div class="html-inline-block"><iframe class="html-inline-frame" src="${escapeHtml(safeUrl)}" sandbox="${HTML_DOC_SANDBOX}" loading="lazy"></iframe></div>`);
          } else {
            html.push(`<div class="code-block"><pre><code class="language-text">html-web 需要一个有效 URL：https://example.com</code></pre></div>`);
          }
        } else if (normalizedLang === "json") {
          // JSON 代码块：生成带特殊标记的容器，后处理时替换为树形视图
          html.push(`<div class="code-block json-code-block" data-language="json" data-json-raw="${escapeHtml(raw).replace(/"/g, "&quot;")}" data-source-line="${codeStartLine}"><span class="code-language">JSON</span><button class="code-copy" type="button">\u590d\u5236</button><pre><code class="language-json">${escapeHtml(raw)}</code></pre></div>`);
        } else {
          html.push(`<div class="code-block" data-language="${codeLanguage}"><span class="code-language">${escapeHtml(codeLanguage)}</span><button class="code-copy" type="button">\u590d\u5236</button><pre><code class="language-${codeLanguage}">${escapeHtml(raw)}</code></pre></div>`);
        }
        code = [];
        codeLanguage = "text";
       } else {
         codeStartLine = i;
        codeLanguage = normalizeCodeLanguage(line.slice(3).trim().split(/\s+/)[0]);
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      flushList();
      flushTable();
      flushBlockquote();
       html.push(`<hr data-source-line="${i}" />`);
      continue;
    }
    const row = line.includes("|") ? splitMarkdownTableRow(line) : [];
    const nextRow = lines[i + 1]?.includes("|") ? splitMarkdownTableRow(lines[i + 1]) : [];
    const startsTable = !table.length && row.length >= 2 && nextRow.length === row.length
      && nextRow.every((cell) => markdownTableAlignment(cell));
    if (startsTable) {
      flushList();
      flushBlockquote();
      tableStartLine = i;
      table.push(line, lines[i + 1]);
      i += 1;
      continue;
    }
    if (table.length && row.length >= 2) {
      table.push(line);
      continue;
    }
    flushTable();
    // 引用块：累积连续 > 行，支持 Obsidian callout（> [!type] 标题）。
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flushList();
       blockquote.push(quote[1]);
       if (blockquoteStartLine < 0) blockquoteStartLine = i;
      continue;
    }
    flushBlockquote();
    // 脚注定义：[^id]: 文本，收集后文末统一渲染。
    const fnDef = line.match(/^\[\^([\w-]+)\]:\s*(.*)$/);
    if (fnDef) {
      flushList();
      footnoteDefs.push({ id: fnDef[1], text: fnDef[2] });
      continue;
    }
    const indentedHeading = line.match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (indentedHeading) {
      flushList();
      const indent = indentedHeading[1].length;
      const level = indentedHeading[2].length;
      let id;
      if (level === 1) {
        id = headingId(indentedHeading[3], h1Index++);
        h2Index = 0;
        h3Index = 0;
        h4Index = 0;
      } else if (level === 2) {
        id = headingId(indentedHeading[3], `sub-${h2Index++}`);
        h3Index = 0;
        h4Index = 0;
      } else if (level === 3) {
        id = headingId(indentedHeading[3], `h3-${h3Index++}`);
        h4Index = 0;
      } else {
        id = headingId(indentedHeading[3], `h4-${h4Index++}`);
      }
      const idAttr = id ? ` id="${escapeHtml(id)}"` : "";
      const marginLeft = indent * 16;
       html.push(`<h${level}${idAttr} data-source-line="${i}" style="margin-left: ${marginLeft}px;">${inlineMarkdown(indentedHeading[3], searchTerm)}</h${level}>`);
      continue;
    }
    const cnHeading = line.match(/^(\s*)([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
    if (cnHeading) {
      flushList();
      const indent = cnHeading[1].length;
      const marginLeft = indent * 16;
      const level = 2;
      const id = headingId(cnHeading[2], `auto-${h2Index++}`);
      h3Index = 0;
      h4Index = 0;
       html.push(`<h${level}${id ? ` id="${escapeHtml(id)}"` : ""} data-source-line="${i}" style="margin-left: ${marginLeft}px;">${inlineMarkdown(cnHeading[2], searchTerm)}</h${level}>`);
      continue;
    }
    const dottedHeading = line.match(/^(\s*)(\d+(?:\.\d+)+)([、.．])\s*([^-*].+)$/);
    if (dottedHeading) {
      if (dottedHeading[4].trim().length > 0) {
        flushList();
        const indent = dottedHeading[1].length;
        const marginLeft = indent * 16;
        const level = 3;
        const id = headingId(dottedHeading[4], `num-h3-${h3Index++}`);
        h4Index = 0;
         html.push(`<h${level}${id ? ` id="${escapeHtml(id)}"` : ""} data-source-line="${i}" style="margin-left: ${marginLeft}px;">${inlineMarkdown(dottedHeading[2] + dottedHeading[3] + dottedHeading[4], searchTerm)}</h${level}>`);
        continue;
      }
    }
    
    const numHeading = line.match(/^(\s*)(\((?:\d{1,3})\)|(\d{1,3})([、.．)]))\s*([^-*].+)$/);
    if (numHeading && !/^\s*\d+[.)]\s+\[[ xX]\](?:\s|$)/.test(line)) {
      if (numHeading[5].trim().length > 0) {
        flushList();
        const indent = numHeading[1].length;
        const marginLeft = indent * 16;
        const level = 4;
        const id = headingId(numHeading[5], `num-h4-${h4Index++}`);
         html.push(`<h${level}${id ? ` id="${escapeHtml(id)}"` : ""} data-source-line="${i}" style="margin-left: ${marginLeft}px;">${inlineMarkdown(numHeading[2] + numHeading[5], searchTerm)}</h${level}>`);
        continue;
      }
    }
    const bullet = line.match(/^(\s*)[-*]\s+(.+)$/);
    const ordered = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
    if (bullet || ordered) {
      const type = bullet ? "ul" : "ol";
      const indent = bullet ? bullet[1].length : ordered[1].length;
      const content = bullet ? bullet[2] : ordered[3];
      const task = content.match(/^\[([ xX])\](?:\s+(.*))?$/);
      if (!list || list.type !== type) {
        flushList();
        list = { type, items: [], startLine: i };
      }
      const marginStyle = indent > 0 ? ` style="margin-left: ${indent * 16}px;"` : "";
      if (task) {
        const checked = task[1].toLowerCase() === "x";
        const label = inlineMarkdown(task[2] || "", searchTerm);
        list.items.push({
          task: true,
          html: `<label${marginStyle}><input type="checkbox" data-task-line="${i}"${checked ? " checked" : ""} aria-label="${checked ? "已完成" : "未完成"}" title="点击更新任务状态" /><span>${label}</span></label>`,
        });
      } else {
        list.items.push({ task: false, html: `<span${marginStyle}>${inlineMarkdown(content, searchTerm)}</span>` });
      }
      continue;
    }
    const indentedImage = line.match(/^(\s*)(!\[([^\]]*)\]\(([^)]+)\))/);
    if (indentedImage) {
      flushList();
      const indent = indentedImage[1].length;
      const marginLeft = indent * 16;
      const maxWidth = Math.max(50, 100 - indent * 10);
      const widthPercent = maxWidth < 100 ? `${maxWidth}%` : "100%";
       html.push(`<div data-source-line="${i}" style="margin-left: ${marginLeft}px; width: ${widthPercent};"><p>${inlineMarkdown(indentedImage[2], searchTerm)}</p></div>`);
      continue;
    }
    if (!line.trim()) {
      flushList();
      flushBlockquote();
      html.push("");
      continue;
    }
    flushList();
     html.push(`<p data-source-line="${i}">${inlineMarkdown(line, searchTerm)}</p>`);
  }
  flushList();
  flushTable();
  flushBlockquote();
  flushDetails();
  if (inCode) {
    const raw = code.join("\n");
    html.push(`<div class="code-block" data-language="${codeLanguage}"><span class="code-language">${escapeHtml(codeLanguage)}</span><button class="code-copy" type="button">\u590d\u5236</button><pre><code class="language-${codeLanguage}">${escapeHtml(raw)}</code></pre></div>`);
  }
  // 脚注定义统一渲染到文末。
  if (footnoteDefs.length) {
    const items = footnoteDefs.map((fn) => `<li id="fn-${escapeHtml(fn.id)}">${inlineMarkdown(fn.text || "", searchTerm)}</li>`).join("");
    html.push(`<section class="footnotes"><ol>${items}</ol></section>`);
  }
  // bugfix: 还原块级公式占位符（与 markdown-worker 同步）。
  const joinedHtml = html.join("\n");
  if (!mathBlockPlaceholders.length) return joinedHtml;
  try {
    return joinedHtml
      .replace(/\u0000MBLK_(\d+)_MBLK\u0000/g, (_, idx) => {
        const i = parseInt(idx, 10);
        const math = (i >= 0 && i < mathBlockPlaceholders.length) ? mathBlockPlaceholders[i] : "";
        return `<span class="math-block" data-math="${escapeHtml(String(math).trim())}"></span>`;
      })
      .replace(/\u0000MBLK_(\d+)[\s\S]*?_MBLK\u0000/g, (_, idx) => {
        const i = parseInt(idx, 10);
        const math = (i >= 0 && i < mathBlockPlaceholders.length) ? mathBlockPlaceholders[i] : "";
        return `<span class="math-block" data-math="${escapeHtml(String(math).trim())}"></span>`;
      });
  } catch (_) {
    return joinedHtml;
  }
}

function markdownCacheKey(source, options = {}) {
  const text = String(source || "");
  const mode = options.editTools ? "edit" : "read";
  const searchTerm = options.searchTerm || "";
  return `${MARKDOWN_RENDER_VERSION}\n${mode}\n${searchTerm}\n${text.length}\n${text}`;
}

function cachedRenderMarkdown(source, options = {}) {
  const text = String(source || "");
  const searchTerm = options.searchTerm || "";
  if (searchTerm || text.length > 900000) return renderMarkdown(text, options);
  const key = markdownCacheKey(text, options);
  const hit = state.markdownCache.get(key);
  if (hit) {
    state.markdownCache.delete(key);
    state.markdownCache.set(key, hit);
    return hit.html;
  }
  const html = renderMarkdown(text, options);
  const size = text.length + html.length;
  state.markdownCache.set(key, { html, size });
  state.markdownCacheBytes += size;
  while (state.markdownCache.size > 18 || state.markdownCacheBytes > 8_000_000) {
    const oldestKey = state.markdownCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = state.markdownCache.get(oldestKey);
    state.markdownCacheBytes -= oldest?.size || 0;
    state.markdownCache.delete(oldestKey);
  }
  return html;
}

function syncTaskInputs(lineIndex, checked) {
  document.querySelectorAll(`input[data-task-line="${lineIndex}"]`).forEach((input) => {
    input.checked = checked;
    input.setAttribute("aria-label", checked ? "已完成" : "未完成");
  });
}

async function toggleMarkdownTask(input) {
  const lineIndex = Number(input?.dataset.taskLine);
  if (!state.currentPath || !Number.isInteger(lineIndex) || lineIndex < 0) {
    if (input) input.checked = !input.checked;
    return;
  }
  const previousContent = state.currentContent;
  const taskPath = state.currentPath;
  const newline = previousContent.includes("\r\n") ? "\r\n" : "\n";
  const lines = previousContent.replace(/\r\n/g, "\n").split("\n");
  const line = lines[lineIndex] || "";
  const taskPattern = /^(\s*(?:[-*]|\d+[.)])\s+)\[([ xX])\]/;
  if (!taskPattern.test(line)) {
    input.checked = !input.checked;
    showToast("任务位置已变化，请刷新文档后重试");
    return;
  }
  const checked = Boolean(input.checked);
  lines[lineIndex] = line.replace(taskPattern, (_, prefix) => `${prefix}[${checked ? "x" : " "}]`);
  const nextContent = lines.join(newline);
  state.currentContent = nextContent;
  els.editor.value = nextContent;
  updateLargeDocumentState(nextContent);
  recordUndo(nextContent);
  syncTaskInputs(lineIndex, checked);
  setSaveStatus("保存中", true);

  const saveJob = state.taskSaveQueue
    .catch(() => {})
    .then(() => api.post("/api/save", { path: taskPath, content: nextContent, baseHash: state.currentVersion || "" }));
  state.taskSaveQueue = saveJob;
  try {
    const result = await saveJob;
    if (state.currentPath === taskPath && state.currentContent === nextContent) {
      state.lastSavedContent = nextContent;
      state.currentVersion = result.contentSha256 || state.currentVersion;
      setSaveStatus("已保存", false);
    }
    state.graphReady = false;
  } catch (error) {
    if (state.currentPath === taskPath && state.currentContent === nextContent) {
      state.currentContent = previousContent;
      els.editor.value = previousContent;
      updateLargeDocumentState(previousContent, true);
      recordUndo(previousContent);
      syncTaskInputs(lineIndex, !checked);
      setSaveStatus("保存失败", true);
    }
    showToast(error.message || "任务状态保存失败");
  }
}

function syncTreeSelectionState() {
  if (!els.tree) return;
  for (const panel of els.tree.querySelectorAll(".tree-workspace[data-workspace-id]")) {
    panel.classList.toggle("active-workspace", panel.dataset.workspaceId === state.activeWorkspaceId);
  }
  for (const title of els.tree.querySelectorAll(".folder-title[data-tree-path]")) {
    const treePath = title.dataset.treePath;
    const multiSelected = state.multiSelected.has(treePath);
    title.classList.toggle("selected", multiSelected || state.selectedFolder === treePath);
    title.classList.toggle("multi-selected", multiSelected);
  }
  for (const button of els.tree.querySelectorAll(".file-item[data-tree-path]")) {
    const treePath = button.dataset.treePath;
    button.classList.toggle("active", state.currentPath === treePath);
    button.classList.toggle("multi-selected", state.multiSelected.has(treePath));
  }
}

function updateLazyFolderMount(node, wrapper, title, children) {
  const expanded = state.expandedFolders.has(node.path);
  wrapper.classList.toggle("collapsed", !expanded);
  title.setAttribute("aria-expanded", String(expanded));
  if (expanded && children.dataset.mounted !== "1") {
    renderTree(node.children || [], children);
    children.dataset.mounted = "1";
  } else if (!expanded && children.dataset.mounted === "1") {
    children.replaceChildren();
    children.dataset.mounted = "0";
  }
}

function rerenderWorkspacePanel(node, panel) {
  const staging = document.createElement("div");
  renderTree([node], staging);
  const nextPanel = staging.firstElementChild;
  if (nextPanel) panel.replaceWith(nextPanel);
}

function renderTree(nodes, container = els.tree) {
  if (container === els.tree) syncWorkspaceAccentFromTree(nodes);
  container.innerHTML = "";
  for (const node of nodes) {
    if (node.type === "workspace") {
      const workspace = state.workspaces.find((ws) => ws.id === node.workspaceId) || { name: node.name, id: node.workspaceId };
      const panel = document.createElement("section");
      panel.className = `tree-workspace workspace-${node.workspaceId} ${state.activeWorkspaceId === node.workspaceId ? "active-workspace" : ""}`;
      panel.dataset.workspaceId = node.workspaceId;

      const head = document.createElement("div");
      head.className = "tree-workspace-head";
      head.innerHTML = `
        <span class="ws-dot" aria-hidden="true"></span>
        <strong class="ws-name" title="${escapeHtml(node.root || node.name)}">${escapeHtml(compactName(workspace.name || node.name, 28))}</strong>
        <span class="ws-meta" title="${escapeHtml(node.root || "")}">${escapeHtml(compactName(node.root || "", 36))}</span>
        <span class="ws-actions-inline">
          <button class="ws-new" title="新建文件 (Ctrl+N)" data-action="new-file">+</button>
          <button class="ws-new-folder" title="新建文件夹" data-action="new-folder">&#128194;</button>
        </span>
        <button class="ws-open-folder" title="在文件管理器中打开"></button>
      `;
      head.addEventListener("click", (e) => {
        if (e.target.closest(".ws-open-folder")) {
          if (node.root) {
            api.post("/api/open-folder", { path: node.root }).catch(() => showToast("无法打开文件夹"));
          }
          return;
        }
        if (e.target.closest("[data-action='new-file']")) {
          state.activeWorkspaceId = node.workspaceId;
          state.selectedFolder = node.path;
          openCreateModal("file");
          return;
        }
        if (e.target.closest("[data-action='new-folder']")) {
          state.activeWorkspaceId = node.workspaceId;
          state.selectedFolder = node.path;
          openCreateModal("folder");
          return;
        }
        state.activeWorkspaceId = node.workspaceId;
        state.selectedFolder = node.path;
        state.folderExplicit = false;
        state.multiSelected.clear();
        syncTreeSelectionState();
      });

      const actions = document.createElement("div");
      actions.className = "ws-actions";
      const refreshBtn = document.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "ws-refresh";
      refreshBtn.title = "刷新该工作区，重新加载未成功显示的文件和目录";
      refreshBtn.textContent = "\u21bb \u5237\u65b0";
      refreshBtn.addEventListener("click", async () => {
        // 用户手动点击刷新：强制立即刷新，不受 15s 节流限制
        if (_treeRefreshInFlight) return showToast("正在刷新中，请稍候...");
        _treeRefreshInFlight = true;
        _treeRefreshLastTs = Date.now();
        try {
          await bootstrap(true);  // refresh=true → /api/tree?refresh=1 → 后端 refresh_cache() 全量扫描
          showToast("工作区已刷新");
        } catch (error) {
          showToast(error.message || "刷新失败");
        } finally {
          _treeRefreshInFlight = false;
        }
      });
      actions.append(refreshBtn);
      head.append(actions);

      const children = document.createElement("div");
      children.className = "tree-workspace-body";
      children.addEventListener("dragover", (event) => {
        if (!state.dragItem || event.target.closest(".folder-title")) return;
        event.preventDefault();
        children.classList.add("drop-root");
        event.dataTransfer.dropEffect = "move";
      });
      children.addEventListener("dragleave", () => children.classList.remove("drop-root"));
      children.addEventListener("drop", async (event) => {
        if (!state.dragItem || event.target.closest(".folder-title")) return;
        event.preventDefault();
        children.classList.remove("drop-root");
        const moved = await api.post("/api/move", { source: state.dragItem.path, targetFolder: node.path });
        state.graphReady = false;
        await bootstrap(true);
        if (moved.type === "file" && moved.path) openDoc(moved.path);
        if (moved.type === "folder" && moved.path) {
          state.selectedFolder = moved.path;
          state.folderExplicit = true;
          syncTreeSelectionState();
        }
      });

      const folders = node.children.filter((c) => c.type === "folder");
      const rootFiles = node.children.filter((c) => c.type === "file");
      const allFiles = [];
      function collectFiles(nodes) {
        for (const n of nodes) {
          if (n.type === "file") allFiles.push(n);
          if (n.children) collectFiles(n.children);
        }
      }
      collectFiles(node.children);
      // 收集已展开子文件夹内可见的文件路径。工作区根目录收起时，这些文件
      // 已通过 updateLazyFolderMount 在子文件夹内渲染，若再纳入根目录扁平
      // 列表会造成同一文件在根目录与子文件夹内重复展示（即"根目录重复创建"缺陷）。
      const expandedFolderFilePaths = new Set();
      function collectExpandedFolderFiles(nodes) {
        for (const n of nodes) {
          if (n.type === "folder" && state.expandedFolders.has(n.path) && n.children) {
            for (const child of n.children) {
              if (child.type === "file") expandedFolderFilePaths.add(child.path);
            }
          }
          if (n.children) collectExpandedFolderFiles(n.children);
        }
      }
      collectExpandedFolderFiles(node.children);
      const isExpanded = state.expandedWorkspaceRoots.has(node.workspaceId);
      let displayFiles;
      if (isExpanded) {
        // 展开态：渲染真正的目录树（所有文件夹+文件，层级结构，独立可展开/收起）
        // 文件夹先渲染（子文件/子文件夹递归由 renderTree 处理），然后渲染根级文件。
        renderTree(folders, children);
        displayFiles = rootFiles || [];
      } else {
        // 折叠态：扁平整个工作区所有文件，按 modified 倒序（保存时间新→旧）取前10个展示。
        // 确保当前打开文档可见：若不在top10中则显式追加到末尾（避免用户"找不到当前文件"的困惑）
        const sortedAll = [...allFiles].sort((a, b) => (Number(b.modified) || 0) - (Number(a.modified) || 0));
        const topN = sortedAll.slice(0, 10);
        if (state.currentPath && !topN.some((f) => f.path === state.currentPath)) {
          const openFile = allFiles.find((f) => f.path === state.currentPath);
          if (openFile) topN.push(openFile);
        }
        displayFiles = topN;
      }
      const displayTotal = displayFiles.length;
      const workspaceTotal = allFiles.length;

      for (const file of displayFiles) {
        const button = document.createElement("button");
        const isSelected = state.multiSelected.has(file.path) || state.currentPath === file.path;
        button.className = `file-item ${state.currentPath === file.path ? "active" : ""} ${state.multiSelected.has(file.path) ? "multi-selected" : ""}`;
        button.dataset.treePath = file.path;
        button.draggable = true;
        button.title = file.path + "（按住 Ctrl 点击可多选）";
        button.innerHTML = `<span class="file-icon">-</span><span>${escapeHtml(compactName(displayName(file)))}</span>`;
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          state.activeWorkspaceId = file.workspaceId;
          if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) {
            if (state.multiSelected.has(file.path)) state.multiSelected.delete(file.path);
            else state.multiSelected.add(file.path);
            syncTreeSelectionState();
          } else {
            state.multiSelected.clear();
            state.multiSelected.add(file.path);
            syncTreeSelectionState();
            // openDoc 失败时回滚多选高亮，避免目录树高亮与实际显示文档不一致
            openDoc(file.path).then((ok) => {
              if (!ok && state.multiSelected.has(file.path) && state.currentPath !== file.path) {
                state.multiSelected.delete(file.path);
                syncTreeSelectionState();
              }
            });
          }
        });
        button.addEventListener("dragstart", (event) => startTreeDrag(event, { type: "file", path: file.path }));
        button.addEventListener("dragend", endTreeDrag);
        children.append(button);
      }

      if (isExpanded) {
        // 展开状态：显示"收起"按钮
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "more-files-btn";
        moreBtn.textContent = `收起（目录树共 ${workspaceTotal} 项）`;
        const workspaceId = node.workspaceId;
        moreBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.expandedWorkspaceRoots.delete(workspaceId);
          rerenderWorkspacePanel(node, panel);
        });
        children.append(moreBtn);
      } else if (workspaceTotal > displayTotal || workspaceTotal > 0) {
        // 收起状态：显示"展开全部"按钮（展示整个工作区的目录树结构）
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "more-files-btn";
        moreBtn.textContent = `共 ${workspaceTotal} 项，展开查看全部`;
        const workspaceId = node.workspaceId;
        moreBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.expandedWorkspaceRoots.add(workspaceId);
          rerenderWorkspacePanel(node, panel);
        });
        children.append(moreBtn);
      }

      panel.append(head, children);
      container.append(panel);
      continue;
    }

    if (node.type === "folder") {
      const expanded = state.expandedFolders.has(node.path);
      const wrapper = document.createElement("div");
      wrapper.className = `tree-folder ${expanded ? "" : "collapsed"}`;
      const title = document.createElement("button");
      const isSelected = state.multiSelected.has(node.path) || state.selectedFolder === node.path;
      title.className = `folder-title ${isSelected ? "selected" : ""} ${state.multiSelected.has(node.path) ? "multi-selected" : ""}`;
      title.dataset.treePath = node.path;
      title.type = "button";
      title.draggable = true;
      title.setAttribute("aria-expanded", String(expanded));
      title.title = node.path + "（按住 Ctrl 点击可多选）";
      title.innerHTML = `<span class="folder-icon">v</span><span>${escapeHtml(compactName(node.name))}</span><span class="folder-actions-inline"><span class="folder-new" title="在此处新建文件" data-action="new-file" role="button" tabindex="0">+</span></span>`;
      title.addEventListener("click", (event) => {
        event.stopPropagation();
        if (event.target.closest("[data-action='new-file']")) {
          state.activeWorkspaceId = node.workspaceId;
          state.selectedFolder = node.path;
          state.folderExplicit = true;
          openCreateModal("file");
          return;
        }
        state.activeWorkspaceId = node.workspaceId;
        state.selectedFolder = node.path;
        state.folderExplicit = true;
        // Ctrl 点击 = 多选添加/移除，不触发展开收起（双击展开）
        if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) {
          if (state.multiSelected.has(node.path)) state.multiSelected.delete(node.path);
          else state.multiSelected.add(node.path);
        } else {
          state.multiSelected.clear();
          state.multiSelected.add(node.path);
          if (state.expandedFolders.has(node.path)) state.expandedFolders.delete(node.path);
          else state.expandedFolders.add(node.path);
        }
        updateLazyFolderMount(node, wrapper, title, children);
        syncTreeSelectionState();
      });
      title.addEventListener("dragstart", (event) => startTreeDrag(event, { type: "folder", path: node.path }));
      title.addEventListener("dragend", endTreeDrag);
      title.addEventListener("dragover", allowFolderDrop);
      title.addEventListener("dragleave", clearFolderDrop);
      title.addEventListener("drop", (event) => dropOnFolder(event, node.path));
      const children = document.createElement("div");
      children.className = "folder-children";
      children.dataset.mounted = "0";
      wrapper.append(title);
      wrapper.append(children);
      container.append(wrapper);
      if (expanded) updateLazyFolderMount(node, wrapper, title, children);
      continue;
    }

    const button = document.createElement("button");
    const isSelected = state.multiSelected.has(node.path) || state.currentPath === node.path;
    button.className = `file-item ${state.currentPath === node.path ? "active" : ""} ${state.multiSelected.has(node.path) ? "multi-selected" : ""}`;
    button.dataset.treePath = node.path;
    button.draggable = true;
    button.title = node.path + "（按住 Ctrl 点击可多选）";
    button.innerHTML = `<span class="file-icon">-</span><span>${escapeHtml(compactName(displayName(node)))}</span>`;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      state.activeWorkspaceId = node.workspaceId;
      if (event && (event.ctrlKey || event.metaKey || event.shiftKey)) {
        // 多选添加/移除，不打开文档
        if (state.multiSelected.has(node.path)) state.multiSelected.delete(node.path);
        else state.multiSelected.add(node.path);
        syncTreeSelectionState();
      } else {
        state.multiSelected.clear();
        state.multiSelected.add(node.path);
        syncTreeSelectionState();
        openDoc(node.path);
      }
    });
    button.addEventListener("dragstart", (event) => startTreeDrag(event, { type: "file", path: node.path }));
    button.addEventListener("dragend", endTreeDrag);
    container.append(button);
  }
}

function renderWorkspaceSummary() {
  const visible = state.workspaces.filter((ws) => ws.visible).slice(0, 2);
  const totalFiles = state.flatFiles.length;
  els.workspaceSummary.innerHTML = visible.length
    ? `<div class="ws-bar">${visible.map((ws, idx) => `<span class="ws-chip workspace-${ws.id}" title="${escapeHtml(ws.root || ws.name)}">${idx + 1}. ${escapeHtml(compactName(ws.name, 16))}</span>`).join("")}<span class="ws-total">\u2726 ${totalFiles || 0}</span></div>`
    : `<p class="muted">尚未加载工作路径</p>`;
}

function renderWorkspaceList(workspaces) {
  if (!workspaces || !workspaces.length) {
    els.workspaceList.innerHTML = `<p class="muted">暂无已注册的工作路径</p>`;
    return;
  }
  const sorted = [...workspaces].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  els.workspaceList.innerHTML = sorted.map((ws) => {
    const visible = ws.visible ? "active" : "";
    const mdOnlyChecked = ws.mdOnly !== false ? "checked" : "";
    return `
      <div class="workspace-item ${visible}" data-id="${escapeHtml(ws.id)}">
        <span class="ws-dot" aria-hidden="true"></span>
        <div class="workspace-meta">
          <strong class="workspace-name" title="${escapeHtml(ws.name)}">${escapeHtml(compactName(ws.name, 24))}</strong>
          <span class="workspace-path" title="${escapeHtml(ws.root)}">${escapeHtml(compactName(ws.root, 48))}</span>
          <label class="ws-mdonly-toggle" title="是否仅显示 .md 文件">
            <input type="checkbox" data-action="mdonly" data-id="${escapeHtml(ws.id)}" ${mdOnlyChecked}>
            <span>仅显示 md</span>
          </label>
        </div>
        <div class="workspace-actions">
          <button type="button" class="ws-toggle" data-action="toggle" data-id="${escapeHtml(ws.id)}">${ws.visible ? "\u2713 \u663e\u793a\u4e2d" : "\u25cb \u663e\u793a"}</button>
          <button type="button" class="ws-rename" data-action="rename" data-id="${escapeHtml(ws.id)}" title="重命名">&#9998;</button>
          <button type="button" class="ws-remove danger" data-action="remove" data-id="${escapeHtml(ws.id)}" title="移除记录" ${ws.builtin ? 'disabled style="opacity:.3;cursor:not-allowed"' : ""}>&times;</button>
        </div>
      </div>
    `;
  }).join("");

  els.workspaceList.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      try {
        if (action === "toggle") {
          const target = state.workspaces.find((ws) => ws.id === id);
          await api.post("/api/workspaces/show", { id, visible: !target?.visible });
          state.graphReady = false;
          await bootstrap(true);
          openWorkspaceModal();
        } else if (action === "remove") {
          const target = state.workspaces.find((ws) => ws.id === id);
          if (!target || target.builtin) return;
          const ok = await customConfirm(`确认移除工作路径「${target.name}」？\n（仅移除记录，不会删除磁盘文件）`, { title: "移除工作路径", danger: true });
          if (!ok) return;
          await api.post("/api/workspaces/remove", { id });
          state.graphReady = false;
          await bootstrap(true);
          openWorkspaceModal();
        } else if (action === "rename") {
          const target = state.workspaces.find((ws) => ws.id === id);
          if (!target) return;
          const newName = await customPrompt("输入新的工作路径名称", target.name, { title: "重命名工作路径" });
          if (!newName || newName === target.name) return;
          await api.post("/api/workspaces/rename", { id, name: newName });
          await bootstrap(true);
          openWorkspaceModal();
        } else if (action === "mdonly") {
          const target = state.workspaces.find((ws) => ws.id === id);
          if (!target) return;
          await api.post("/api/workspaces/set-md-only", { id, mdOnly: btn.checked !== false });
          state.graphReady = false;
          await bootstrap(true);
          openWorkspaceModal();
        }
      } catch (error) {
        showToast(error.message || "操作失败");
      }
    });
  });
}

async function openWorkspaceModal() {
  const data = await api.get("/api/workspaces");
  state.workspaces = data.workspaces || [];
  if (data.defaultWorkspaceId) state.defaultWorkspaceId = data.defaultWorkspaceId;
  renderWorkspaceList(state.workspaces);
  renderWsAccentPicker();
  els.workspacePath.value = "";
  if (els.workspaceName) els.workspaceName.value = "";
  els.workspaceModal.classList.remove("hidden");
  els.workspacePath.focus();
}

// === 内嵌文件浏览器 ===
async function openFileBrowser(startPath) {
  if (!els.fileBrowser) return;
  els.fileBrowser.hidden = false;
  // 加载侧边栏常用路径
  if (!els.browserFavorites.dataset.loaded) {
    try {
      const data = await api.get("/api/browse-directory?action=roots");
      renderQuickJumps(data.favorites || [], data.roots || []);
      els.browserFavorites.dataset.loaded = "1";
    } catch {}
  }
  const path = startPath || els.workspacePath.value || "";
  await browseDirectory(path);
}

function closeFileBrowser() {
  if (els.fileBrowser) els.fileBrowser.hidden = true;
  clearQuickMatch();
}

// === 键盘首字母快速匹配 ===
let quickMatchText = "";
let quickMatchTimer = null;
let quickMatchActive = false;
let quickMatchLastIdx = 0;

function clearQuickMatch() {
  quickMatchText = "";
  quickMatchLastIdx = 0;
  if (quickMatchTimer) {
    clearTimeout(quickMatchTimer);
    quickMatchTimer = null;
  }
  if (els.browserSearchHint) {
    els.browserSearchHint.classList.add("hidden");
    const span = els.browserSearchHint.querySelector("span");
    if (span) span.textContent = "";
  }
  document.querySelectorAll(".folder-row.quick-match").forEach((row) => {
    row.classList.remove("quick-match");
  });
}

function showQuickMatch(text) {
  if (!els.browserSearchHint) return;
  els.browserSearchHint.classList.remove("hidden");
  const span = els.browserSearchHint.querySelector("span");
  if (span) span.textContent = text;
  if (quickMatchTimer) clearTimeout(quickMatchTimer);
  quickMatchTimer = setTimeout(() => {
    els.browserSearchHint.classList.add("hidden");
    quickMatchText = "";
  }, 2000);
}

function findAndHighlightFolder(text) {
  if (!els.browserGrid || !text) return;
  const rows = els.browserGrid.querySelectorAll(".folder-row");
  if (!rows.length) return;
  const query = text.toLowerCase();
  // 先找完全以查询开头的文件夹；如果没有匹配，找包含查询的
  let matchIdx = -1;
  let fallbackIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i].querySelector(".folder-row-name")?.textContent || "";
    const lname = name.toLowerCase();
    if (lname.startsWith(query)) {
      matchIdx = i;
      break;
    }
    if (fallbackIdx === -1 && lname.indexOf(query) !== -1) {
      fallbackIdx = i;
    }
  }
  const idx = matchIdx !== -1 ? matchIdx : fallbackIdx;
  if (idx === -1) return false;
  document.querySelectorAll(".folder-row.quick-match").forEach((row) => {
    row.classList.remove("quick-match");
  });
  const matched = rows[idx];
  matched.classList.add("quick-match");
  matched.scrollIntoView({ behavior: "smooth", block: "center" });
  quickMatchLastIdx = idx;
  return true;
}

function handleFileBrowserKeydown(e) {
  if (!els.fileBrowser || els.fileBrowser.hidden) return;
  // 跳过正在输入路径/名称的输入框
  const ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT")) return;

  if (e.key === "Escape") {
    clearQuickMatch();
    return;
  }
  if (e.key === "Backspace" && quickMatchText.length > 0) {
    quickMatchText = quickMatchText.slice(0, -1);
    showQuickMatch(quickMatchText);
    if (quickMatchText) findAndHighlightFolder(quickMatchText);
    e.preventDefault();
    return;
  }
  // 单字母/数字/部分符号键
  const key = e.key;
  if (key.length === 1) {
    // 如果距离上次输入超过 500ms，重置（从新字母开始）
    if (!quickMatchTimer) quickMatchText = "";
    quickMatchText += key;
    showQuickMatch(quickMatchText);
    findAndHighlightFolder(quickMatchText);
    e.preventDefault();
  }
}

function renderQuickJumps(favorites, roots) {
  if (!els.browserFavorites) return;
  els.browserFavorites.innerHTML = favorites
    .map((f) => `<button type="button" class="jump-btn" data-path="${escapeHtml(f.value)}">&#128193; ${escapeHtml(f.label)}</button>`)
    .join("");
  els.browserFavorites.querySelectorAll(".jump-btn").forEach((btn) => {
    btn.addEventListener("click", () => browseDirectory(btn.dataset.path));
  });
  if (roots && roots.length) {
    if (els.browserRootsGroup) els.browserRootsGroup.style.display = "";
    els.browserRoots.innerHTML = roots
      .map((r) => `<button type="button" class="jump-btn jump-btn-drive" data-path="${escapeHtml(r.value)}">&#128186; ${escapeHtml(r.label)}</button>`)
      .join("");
    els.browserRoots.querySelectorAll(".jump-btn").forEach((btn) => {
      btn.addEventListener("click", () => browseDirectory(btn.dataset.path));
    });
  }
}

async function browseDirectory(targetPath) {
  if (!els.browserGrid) return;
  try {
    const data = await api.post("/api/browse-directory", { path: targetPath || "", action: "list" });
    renderBrowserContent(data);
  } catch (e) {
    els.browserGrid.innerHTML = `<div class="browser-error">无法访问：${escapeHtml(e.message || "未知错误")}</div>`;
  }
}

function renderBrowserContent(data) {
  // 顶部：完整绝对路径（最显眼的位置）
  if (els.browserFullPath) {
    els.browserFullPath.textContent = data.current || "";
    els.browserFullPath.title = data.current || "";
  }
  // 面包屑（路径层级
  if (els.browserBreadcrumbs) {
    const crumbs = data.breadcrumbs || [];
    els.browserBreadcrumbs.innerHTML = crumbs
      .map((c) => `<button type="button" class="crumb" data-path="${escapeHtml(c.path)}">${escapeHtml(c.name || c.path)}</button>`)
      .join('<span class="crumb-sep">›</span>');
    els.browserBreadcrumbs.querySelectorAll(".crumb").forEach((btn) => {
      btn.addEventListener("click", () => browseDirectory(btn.dataset.path));
    });
  }
  // 上一级按钮
  if (els.browserUpBtn) {
    if (data.parent) {
      els.browserUpBtn.disabled = false;
      els.browserUpBtn.onclick = () => browseDirectory(data.parent);
    } else {
      els.browserUpBtn.disabled = true;
      els.browserUpBtn.onclick = null;
    }
  }
  // 文件夹列表（列表视图）：每行显示文件夹名 + 完整绝对路径
  const items = data.items || [];
  if (items.length === 0) {
    els.browserGrid.innerHTML = "";
    els.browserEmpty.classList.remove("hidden");
  } else {
    els.browserEmpty.classList.add("hidden");
    els.browserGrid.innerHTML = items
      .map((it) => `
        <button type="button" class="folder-row" data-path="${escapeHtml(it.path)}">
          <span class="folder-row-icon">&#128193;</span>
          <span class="folder-row-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>
          <span class="folder-row-path" title="${escapeHtml(it.path)}">${escapeHtml(it.path)}</span>
        </button>
      `)
      .join("");
    els.browserGrid.querySelectorAll(".folder-row").forEach((row) => {
      row.addEventListener("click", () => browseDirectory(row.dataset.path));
    });
  }
  // 页脚：当前路径（再次显示 + 选择按钮
  if (els.browserCurrent) els.browserCurrent.textContent = data.current || "";
  if (els.browserSelectBtn) {
    els.browserSelectBtn.onclick = () => {
      els.workspacePath.value = data.current || "";
      if (els.workspaceName && !els.workspaceName.value) {
        const baseName = data.breadcrumbs && data.breadcrumbs.length > 0 ? data.breadcrumbs[data.breadcrumbs.length - 1].name : "";
        if (baseName && baseName.length <= 20) els.workspaceName.value = baseName;
      }
      closeFileBrowser();
      showToast("已选择路径，可点击「添加并显示」加入工作路径");
    };
  }
}

function closeWorkspaceModal() {
  els.workspaceModal.classList.add("hidden");
  closeFileBrowser();
}

function startTreeDrag(event, item) {
  state.dragItem = item;
  event.currentTarget.classList.add("dragging");
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("application/json", JSON.stringify(item));
  event.dataTransfer.setData("text/plain", item.path);
}

function endTreeDrag(event) {
  event.currentTarget.classList.remove("dragging");
  document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
  state.dragItem = null;
}

function allowFolderDrop(event) {
  if (!state.dragItem) return;
  event.preventDefault();
  event.currentTarget.classList.add("drop-target");
  event.dataTransfer.dropEffect = "move";
}

function clearFolderDrop(event) {
  event.currentTarget.classList.remove("drop-target");
}

async function dropOnFolder(event, targetFolder) {
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.classList.remove("drop-target");
  const item = state.dragItem || JSON.parse(event.dataTransfer.getData("application/json") || "null");
  if (!item || item.path === targetFolder) return;
  const moved = await api.post("/api/move", { source: item.path, targetFolder });
  state.graphReady = false;
  await bootstrap(true);
  if (moved.type === "file" && moved.path) await openDoc(moved.path);
  if (moved.type === "folder" && moved.path) {
    state.selectedFolder = moved.path;
    state.folderExplicit = true;
    syncTreeSelectionState();
  }
}

function allowRootDrop(event) {
  if (!state.dragItem || event.target.closest(".folder-title")) return;
  event.preventDefault();
  els.tree.classList.add("drop-root");
  event.dataTransfer.dropEffect = "move";
}

function clearRootDrop() {
  els.tree.classList.remove("drop-root");
}

async function dropOnRoot(event) {
  if (!state.dragItem || event.target.closest(".folder-title")) return;
  event.preventDefault();
  clearRootDrop();
  const moved = await api.post("/api/move", { source: state.dragItem.path, targetFolder: "" });
  state.graphReady = false;
  await bootstrap(true);
  if (moved.type === "file" && moved.path) await openDoc(moved.path);
  if (moved.type === "folder" && moved.path) {
    state.selectedFolder = moved.path;
    state.folderExplicit = true;
    syncTreeSelectionState();
  }
}

// 预分配容量版 flatten：先一趟 count files 得到准确容量，再一趟收集。
// 10k 文件下节省 ~5 轮 realloc + 底层 move 拷贝（大数组 grow 代价 ≈ O(n²/2)）
function flatten(nodes, out) {
  if (!out) {
    let count = 0;
    (function c(list) {
      for (const x of list) {
        if (x.type === "file") count++;
        if (x.children) c(x.children);
      }
    })(nodes);
    const result = new Array(count);
    let i = 0;
    (function w(list) {
      for (const x of list) {
        if (x.type === "file") result[i++] = x;
        if (x.children) w(x.children);
      }
    })(nodes);
    return result;
  }
  for (const node of nodes) {
    if (node.type === "file") out.push(node);
    if (node.children) flatten(node.children, out);
  }
  return out;
}

function setMode(mode, { deferReaderRender = false } = {}) {
  if (state.mode === mode) return;
  if (mode !== "edit" && state.immersive) setImmersiveEditing(false);
  // 切换前按相对比例保存当前模式的滚动位置，用于模式切换后恢复到相同阅读位置
  if (state.mode === "view") {
    const readerMax = Math.max(1, els.markdownView.scrollHeight - els.markdownView.clientHeight);
    state.readerScrollRatio = readerMax > 0 ? els.markdownView.scrollTop / readerMax : 0;
  } else if (state.mode === "edit") {
    const editorMax = Math.max(1, els.editor.scrollHeight - els.editor.clientHeight);
    state.editorScrollRatio = editorMax > 0 ? els.editor.scrollTop / editorMax : 0;
  }
  state.mode = mode;
  try { localStorage.setItem("lastMode", mode); } catch (_) {}
  document.body.classList.toggle("graph-mode", mode === "graph");
  lastInputLength = els.editor.value.length;
  lastInputValue = els.editor.value;
  els.readerPanel.classList.toggle("hidden", mode !== "view");
  els.editorPanel.classList.toggle("hidden", mode !== "edit");
  els.graphPanel.classList.toggle("hidden", mode !== "graph");
  els.saveBtn.classList.toggle("hidden", mode !== "edit" || !state.currentPath);
  els.formatBtn.classList.toggle("hidden", mode !== "edit" || !state.currentPath);
  if (mode === "view") {
    els.modeToggleBtn.textContent = "修改";
    els.modeToggleBtn.classList.remove("active");
  } else if (mode === "edit") {
    els.modeToggleBtn.textContent = "阅读";
    els.modeToggleBtn.classList.add("active");
  } else if (mode === "graph") {
    els.modeToggleBtn.textContent = state.currentPath ? "阅读" : "修改";
    els.modeToggleBtn.classList.remove("active");
  }
  els.graphBtn.classList.toggle("active", mode === "graph");
  updateMultiCursorDisplay();
  if (mode === "edit") {
    // HTML 文档：阅读态那份 iframe 退到后台就卸掉（换成延时占位），
    // 保证同一时刻只有「可见的那一处」在跑脚本，避免后台帧持续消耗与副作用。
    if (state.currentIsHtml && els.markdownView.querySelector(".html-doc-block")) {
      renderHtmlPreview(els.markdownView, state.currentContent, { defer: true, force: true });
    }
    syncPreviewToEditor();
    renderCurrentPreviewNow(state.currentContent);
    setEditorOutlineVisible(state.editorOutlineVisible);
    setPreviewVisible(state.previewVisible);
    setEditorVisible(!state.editorHidden);
    // 进入编辑态立即重放一次用户字号设置（CodeMirror重建视图后会重置尺寸，
    // 不加此行会导致：打开非md默认edit / 切回edit 时，字号被CSS默认值覆盖，
    // Ctrl+/- 调整过的大小在编辑态中"看起来没生效"。）
    const s = loadSettings();
    const sc = parseFloat(document.documentElement.style.getPropertyValue("--app-scale")) || 1;
    applyEditorFontSizeToDom(s.contentFontSize, Math.round(s.contentFontSize * sc));
    if (state.editorOutlineVisible) {
      renderEditorOutline(els.editor.value);
    }
    // 按项目规范用 rAF×3 确保 CSS 过渡和多轮 reflow 完成后再恢复滚动位置，
    // 避免 scrollHeight 未稳定时比例换算错误导致位置错位。
    const restoreEditorScroll = () => {
      const editorMax = Math.max(1, els.editor.scrollHeight - els.editor.clientHeight);
      els.editor.scrollTop = Math.round(editorMax * (state.readerScrollRatio ?? 0));
    };
    requestAnimationFrame(() => {
      if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
      restoreEditorScroll();
      requestAnimationFrame(() => {
        restoreEditorScroll();
        requestAnimationFrame(restoreEditorScroll);
      });
    });
    if (state.previewVisible && !state.largeDocument) {
      requestAnimationFrame(() => schedulePreviewUpdate({ immediate: true, forceContent: state.currentContent }));
    }
  }
  if (mode === "view") {
    // deferReaderRender: 调用方（如 openGsResult）即将 openDoc 渲染新内容，
    // 跳过本次旧内容渲染与滚动恢复，避免重复渲染浪费与视觉闪烁。
    if (!deferReaderRender) {
      // 非 Markdown 文件（JSON/代码）：openDoc 已把树形/高亮渲染到 markdownView，
      // 直接恢复滚动位置即可，不要再走 renderReaderContent 把内容当 Markdown 解析
      // （会输出纯 <pre><code> 覆盖掉已渲染的 JSON 树形）
      const isNonMarkdown = !state.currentIsMarkdown && state.currentPath;
      if (isNonMarkdown && els.markdownView.children.length > 0) {
        // HTML 文档的阅读态 iframe 是延时装载的，切过来的这一刻才真正加载
        if (state.currentIsHtml) activateDeferredHtml(els.markdownView);
        const restoreReaderScroll = () => {
          const readerMax = Math.max(1, els.markdownView.scrollHeight - els.markdownView.clientHeight);
          els.markdownView.scrollTop = Math.round(readerMax * (state.editorScrollRatio ?? state.readerScrollRatio ?? 0));
        };
        restoreReaderScroll();
        requestAnimationFrame(() => { restoreReaderScroll(); requestAnimationFrame(restoreReaderScroll); });
      } else {
        // 阅读模式：先 await 渲染完成，再恢复滚动，避免 scrollHeight 未稳定时比例换算错位；
        // rAF×3 确保 reflow 完成后应用滚动位置，和编辑模式切出时保存的 editorScrollRatio 对齐。
        (async () => {
          await renderReaderContent(state.currentContent);
          if (state.mode !== "view") return;
          const restoreReaderScroll = () => {
            const readerMax = Math.max(1, els.markdownView.scrollHeight - els.markdownView.clientHeight);
            els.markdownView.scrollTop = Math.round(readerMax * (state.editorScrollRatio ?? state.readerScrollRatio ?? 0));
          };
          restoreReaderScroll();
          requestAnimationFrame(() => {
            restoreReaderScroll();
            requestAnimationFrame(restoreReaderScroll);
          });
        })();
      }
    }
  }
  if (mode !== "graph") {
    stopGraphSimulation();
    releaseGraphCanvas();
    state.graphSource = null;
    state.graphLayouts.clear();
    state.graphLayoutPromises.clear();
    state.graphWorkerPending.clear();
    if (state.graphWorker) { state.graphWorker.terminate(); state.graphWorker = null; }
    if (state.graphWorkerIdleTimer) { clearTimeout(state.graphWorkerIdleTimer); state.graphWorkerIdleTimer = 0; }
  }
  if (mode === "graph") {
    state.graphView.lastInteraction = performance.now();
    requestAnimationFrame(() => initGraph());
  }
  updateEditorPlaceholder();
  refreshStatusBar();
}

function resetUndo(content) {
  state.undo.stack = [content];
  state.undo.index = 0;
  state.undo.applying = false;
  state.undo.lastRecordedAt = 0;
}

function contentByteLength(content) {
  return new TextEncoder().encode(String(content || "")).byteLength;
}

function updateLargeDocumentState(content, exact = false) {
  const value = String(content || "");
  const characterThreshold = Math.floor(LARGE_PREVIEW_BYTES / 3);
  if (exact || (!state.largeDocument && value.length > characterThreshold)
    || (state.largeDocument && value.length < characterThreshold)) {
    state.currentContentBytes = contentByteLength(value);
  }
  state.largeDocument = state.currentContentBytes > LARGE_PREVIEW_BYTES || value.length > LARGE_PREVIEW_BYTES;
  return state.largeDocument;
}

function recordUndo(value, { force = false } = {}) {
  // Undo/redo history is owned by CodeMirror's native history() extension.
  // Keeping a parallel snapshot stack would cause double-undo and flicker.
  void value;
  void force;
}

function applyEditorValue(value) {
  state.undo.applying = true;
  els.editor.value = value;
  state.currentContent = value;
  updateLargeDocumentState(value);
  schedulePreviewUpdate();
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
  state.undo.applying = false;
}

function undoEditor() {
  // Use CodeMirror's native history so transactions replay incrementally
  // instead of replacing the whole document (which caused flicker).
  els.editor.undo?.();
}

function redoEditor() {
  els.editor.redo?.();
}

function scrollReaderToElement(target, behavior = "auto") {
  if (!target) return;
  const containerRect = els.markdownView.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const top = els.markdownView.scrollTop + targetRect.top - containerRect.top - 14;
  els.markdownView.scrollTo({ top: Math.max(0, top), behavior });
}

async function openDoc(docPath, options = {}) {
  const seq = ++state.openSeq;
  // 切换文档前同步保存旧文档草稿（此时 state.currentPath 仍指向旧文档），
  // 避免 800ms 防抖窗口内切换导致旧文档未保存内容丢失。
  saveDraftNow();
  clearAutoSaveTimers();
  // Issue 2: 切换文档时清除外部修改轮询，新文档打开后重新调度
  clearExternalCheck();
  // Issue 2 补充: 外部修改 Toast / 保存冲突的「重新加载」按钮带 forceReload=true，
  // 绕过后端 cache 从磁盘重读（否则 openDoc 命中内存 cache 返回旧 content，用户点重新加载却看不到变更）
  const force = options.forceReload ? "&force=1" : "";
  let doc;
  try {
    doc = await api.get(`/api/doc?path=${encodeURIComponent(docPath)}${force}`);
  } catch (error) {
    console.error("openDoc failed", error);
    showToast(`打开文档失败：${error?.message || "未知错误"}`);
    return false;
  }
  // 被 newer openDoc 覆盖时返回 true：表示已有文档在打开流程中，调用方（如 handleDocsClosed）
  // 不应执行清空逻辑，否则会清空正在打开的新文档内容，造成文档丢失。
  if (seq !== state.openSeq) return true;

  // 数据完整性校验：服务端返回必须含 path 与字符串 content，否则视为打开失败，
  // 避免后续把 undefined 写入编辑器导致内容错乱
  if (!doc || typeof doc.path !== "string" || typeof doc.content !== "string") {
    logDocError("打开文档-数据校验", new Error("返回数据缺失 path 或 content"), docPath);
    return false;
  }

  // === Bugfix B: 内容为空或全空白时不再默默渲染空白屏 ===
  // 场景：(1) 磁盘文件真的 0 字节；(2) 编码解码兜底 utf-8-lossy 后仅留 U+FFFD 或空白；
  // (3) WPS/Word 导出时另存错产生 0B UTF-8 空壳。用户感知"打不开/没内容"，必须给出可见提示。
  const isEmptyContent = typeof doc.content === "string" && doc.content.trim() === "";
  // lossy 标记：content 里含替换字符 且 后端返回 encoding 标签中包含 lossy/bom 未命中说明
  const hasEncodingReplacement =
    typeof doc.content === "string" &&
    (doc.content.indexOf("\uFFFD") >= 0) &&
    /lossy|gbk|gb18030|utf-16|utf-32/i.test(String(doc.encoding || "utf-8"));
  const emptyTipStyle = [
    "padding: 48px 16px;",
    "text-align: center;",
    "color: var(--muted, #6b7280);",
    "font-size: 14px;",
    "line-height: 1.8;",
    "border: 1px dashed var(--border, #e5e7eb);",
    "border-radius: 8px;",
    "margin: 24px 12px;",
    "background: var(--bg-subtle, #fafafa);",
  ].join("");
  const encodingTagLabel = (doc.encoding && doc.encoding !== "utf-8")
    ? `<div style="margin-top:12px;font-size:12px;color:var(--danger,#dc2626);">当前识别编码：${escapeHtml(doc.encoding)}${hasEncodingReplacement ? "（存在无法解码字符，请用记事本另存为 UTF-8）" : ""}</div>`
    : "";
  if (isEmptyContent) {
    els.markdownView.classList.remove("empty-state");
    const tip = document.createElement("div");
    tip.style.cssText = emptyTipStyle;
    tip.innerHTML =
      `📄 <strong>本文档暂无内容</strong><br/>` +
      `<div style="margin-top:8px;">若文档来源于 WPS / Word / 江西电信系统导出的 Markdown，` +
      `请用记事本打开该文件 → <strong>另存为</strong> → 编码选择 <strong>UTF-8</strong> 后覆盖原文件，再重新打开。</div>` +
      `<div style="margin-top:8px;color:var(--muted,#6b7280);font-size:12px;">也可尝试：把文件重命名为英文短名（如 JXDX-MR622.md），或把工作区从网络共享盘/NAS 复制到本地磁盘后再试。</div>` +
      encodingTagLabel;
    els.markdownView.innerHTML = "";
    els.markdownView.appendChild(tip);
    renderOutlineItems([]);
  }

  const item = state.flatFilesByPath.get(doc.path) || doc;
  state.activeWorkspaceId = item.workspaceId || doc.path.split(":", 1)[0] || state.activeWorkspaceId;
  applyActiveWorkspaceAccent();
  state.currentPath = doc.path;
  state.currentContent = doc.content;
  state.currentVersion = doc.contentSha256 || "";
  state.currentDocCreated = doc.created || item?.created || 0;
  state.currentEncoding = doc.encoding || "utf-8";
  state.currentIsMarkdown = /\.md$/i.test(doc.path || "");
  state.currentIsHtml = !state.currentIsMarkdown && isHtmlDocPath(doc.path);
  // 代码模式（语法高亮 + 缩进参考线）：仅扩展名命中代码表的非 Markdown 文档启用，
  // md / txt / html / 未知扩展保持旧行为（逐字节一致）。
  try {
    const _codeProfile = codeProfileForPath(doc.path);
    els.editor.setCodeMode?.(Boolean(_codeProfile), _codeProfile);
  } catch (_) {}
  updateLargeDocumentState(doc.content, true);
  state.selectedNode = doc.path;
  state.selectedFolder = doc.path.includes("/") ? doc.path.split("/").slice(0, -1).join("/") : "";
  state.folderExplicit = false;
  els.docPath.textContent = displayPath(doc.path);
  els.docPath.title = doc.path;
  els.docTitle.textContent = displayName(item);
  els.docTitle.title = doc.title || displayName(item);
  els.markdownView.classList.remove("empty-state");
  // 检查草稿并设置编辑器内容——必须在 await renderReaderContent 之前完成，
  // 避免 await 期间 auto-save 把旧文档内容保存到新路径
  const draftContent = restoreDraft(doc.path);
  const effectiveContent = (draftContent != null && draftContent !== doc.content) ? draftContent : doc.content;
  els.editor.value = effectiveContent;
  // 强制 CodeMirror 同步内容到 DOM（防止刚打开大文件后立即开小文件时编辑器显示上一份内容）
  requestAnimationFrame(() => {
    if (els.editor && els.editor.view) {
      els.editor.view.dispatch({ changes: { from: 0, to: els.editor.view.state.doc.length, insert: effectiveContent } });
    }
  });
  // Bugfix B-编辑器侧：空内容 + 无草稿 时给编辑器一个可见占位符，避免左栏也是一片白
  if (isEmptyContent && (draftContent == null || draftContent.trim() === "")) {
    els.editor.placeholder =
      "（文档暂无内容 / 或编码识别失败）\n\n" +
      "请使用记事本打开原始文件 → 另存为 → 编码选择 UTF-8 覆盖原文件，\n" +
      "或直接在这里输入新内容后按 Ctrl+S 保存。";
  } else if (!els.editor.placeholder) {
    els.editor.placeholder = "从这里开始输入正文…（支持 Markdown 语法）";
  }
  state.lastSavedContent = doc.content;
  if (draftContent != null && draftContent !== doc.content) {
    state.currentContent = draftContent;
    setSaveStatus("\u672a\u4fdd\u5b58", true);
    scheduleAutoSave();
  }
  // 空内容已在上方写了 tip，跳过 Markdown 渲染（renderReaderContent("") 不会出错，但会清空 tip）
  if (isEmptyContent) {
    /* 跳过 renderReaderContent；tip 已置入 els.markdownView */
  } else if (state.currentIsMarkdown) {
    try {
      await renderReaderContent(doc.content, { searchTerm: options.searchTerm || "" });
    } catch (error) {
      console.error("renderReaderContent failed", error);
      els.markdownView.innerHTML = `<p style="color: var(--danger);">文档渲染失败：${escapeHtml(error?.message || "未知错误")}</p>`;
    }
  } else {
    // 非Markdown文件（代码/文本/JSON）：默认进入编辑态以便直接修改+自动保存；
    // readerPanel 里仍然渲染预览（JSON 用 bejson 风格树形视图，其他用语法高亮代码预览）
    els.markdownView.innerHTML = "";
    const ext = (doc.path || "").split(".").pop()?.toLowerCase() || "txt";
    if (state.currentIsHtml) {
      // HTML 文档：编辑态仍是源码（可改可 Ctrl+S），右侧预览按网页渲染。
      // 阅读态容器延时装载 srcdoc，等真正切到阅读模式再激活，避免同一文档跑两份脚本。
      renderHtmlPreview(els.preview, doc.content);
      renderHtmlPreview(els.markdownView, doc.content, { defer: true });
      renderOutlineItems([]);
      if (state.mode !== "edit") setMode("edit");
      if (els.saveBtn) {
        els.saveBtn.disabled = false;
        els.saveBtn.removeAttribute("title");
        els.saveBtn.title = "保存 (Ctrl+S)";
        els.saveBtn.classList.remove("readonly", "disabled", "unsupported");
      }
      if (els.editor.value === (doc.content || "")) {
        setSaveStatus("\u4fdd\u5b58", false);
      } else {
        setSaveStatus("\u672a\u4fdd\u5b58", true);
        scheduleAutoSave();
      }
    } else if (/^json(c|5)?$/.test(ext) || (/^txt|text|log$/.test(ext) && looksLikeJson(doc.content || ""))) {
      const jsonTree = renderJsonTree(doc.content || "");
      if (jsonTree) {
        els.preview.replaceChildren();
        els.preview.appendChild(jsonTree);
        // 同步渲染到 markdownView，保证阅读模式下也能看到 JSON 树形
        const jsonTreeReader = renderJsonTree(doc.content || "");
        if (jsonTreeReader) {
          els.markdownView.classList.remove("empty-state");
          els.markdownView.replaceChildren();
          els.markdownView.appendChild(jsonTreeReader);
        }
        renderOutlineItems([]);
        if (state.mode !== "edit") setMode("edit");
        // ... 保存状态处理和下面一样，继续向下
        if (els.saveBtn) {
          els.saveBtn.disabled = false;
          els.saveBtn.removeAttribute("title");
          els.saveBtn.title = "保存 (Ctrl+S)";
          els.saveBtn.classList.remove("readonly", "disabled", "unsupported");
        }
        if (els.editor.value === (doc.content || "")) {
          setSaveStatus("\u4fdd\u5b58", false);
        } else {
          setSaveStatus("\u672a\u4fdd\u5b58", true);
          scheduleAutoSave();
        }
        // 跳过下面的代码高亮渲染（JSON 树形已渲染）
      } else {
        // JSON 解析失败，降级到普通代码高亮
        renderCodePreview(els.preview, doc.content, ext);
        // 降级时也同步到 markdownView，保证阅读模式可见
        els.markdownView.classList.remove("empty-state");
        els.markdownView.replaceChildren();
        renderCodePreview(els.markdownView, doc.content, ext);
        renderOutlineItems([]);
        if (state.mode !== "edit") setMode("edit");
        if (els.saveBtn) {
          els.saveBtn.disabled = false;
          els.saveBtn.removeAttribute("title");
          els.saveBtn.title = "保存 (Ctrl+S)";
          els.saveBtn.classList.remove("readonly", "disabled", "unsupported");
        }
        if (els.editor.value === (doc.content || "")) {
          setSaveStatus("\u4fdd\u5b58", false);
        } else {
          setSaveStatus("\u672a\u4fdd\u5b58", true);
          scheduleAutoSave();
        }
      }
    } else {
      // 其他非 Markdown 文件：语法高亮代码预览
      renderCodePreview(els.preview, doc.content, ext);
      // 同步到 markdownView，保证阅读模式可见
      els.markdownView.classList.remove("empty-state");
      els.markdownView.replaceChildren();
      renderCodePreview(els.markdownView, doc.content, ext);
      renderOutlineItems([]);
      if (state.mode !== "edit") setMode("edit");
      if (els.saveBtn) {
        els.saveBtn.disabled = false;
        els.saveBtn.removeAttribute("title");
        els.saveBtn.title = "保存 (Ctrl+S)";
        els.saveBtn.classList.remove("readonly", "disabled", "unsupported");
      }
      if (els.editor.value === (doc.content || "")) {
        setSaveStatus("\u4fdd\u5b58", false);
      } else {
        setSaveStatus("\u672a\u4fdd\u5b58", true);
        scheduleAutoSave();
      }
    }
  }
  els.preview.classList.remove("preview-pending");
  if (state.largeDocument) {
    clearTimeout(state.previewTimer);
    els.preview.replaceChildren();
    state.previewLastContent = "";
    if (state.previewVisible) setPreviewVisible(false, { automatic: true });
  } else if (!state.currentIsMarkdown) {
    // 非 Markdown 文档：JSON 树形 / HTML 网页保留预览面板，其他内容清空隐藏
    if (canPreviewAsJson() || canPreviewAsHtml()) {
      state.previewLastContent = doc.content;
      if (!state.previewVisible) setPreviewVisible(true, { automatic: true });
    } else {
      clearTimeout(state.previewTimer);
      els.preview.replaceChildren();
      state.previewLastContent = "";
      if (state.previewVisible) setPreviewVisible(false, { automatic: true });
    }
  } else {
    if (state.previewAutoHidden) setPreviewVisible(true, { automatic: true });
    if (state.previewVisible) {
      renderCurrentPreviewNow(doc.content);
      schedulePreviewUpdate({ immediate: true, forceContent: doc.content });
    } else {
      els.preview.replaceChildren();
      state.previewLastContent = "";
    }
  }
  els.editor.scrollTop = 0;
  els.preview.scrollTop = 0;
  state.syncPreviewScroll.ratio = 0;
  resetUndo(doc.content);
  lastInputLength = doc.content.length;
  lastInputValue = effectiveContent;
  // 统一在 openDoc 末尾最终设置一次保存状态：
  // - 如果有草稿且不等于原内容 → 未保存 + 调度自动保存
  // - 其他情况（包括非Markdown代码/文本文件）→ 保存（等同原始内容）
  //   对非Markdown还需再次同步 saveBtn 的可见性/可用性/提示，
  //   避免旧版本遗留"非Markdown不支持保存"title或disabled。
  if (draftContent != null && draftContent !== doc.content) {
    setSaveStatus("\u672a\u4fdd\u5b58", true);
    scheduleAutoSave();
  } else {
    setSaveStatus("\u4fdd\u5b58", false);
  }
  if (els.saveBtn && !!state.currentPath && !state.currentIsMarkdown) {
    els.saveBtn.disabled = false;
    els.saveBtn.removeAttribute("title");
    els.saveBtn.title = "保存 (Ctrl+S)";
    els.saveBtn.classList.remove("readonly", "disabled", "unsupported");
  }
  // 沉浸模式下切换文档：块级渲染只对 Markdown 生效，非 Markdown 要即时关掉，
  // 否则打开代码/HTML 时会沿用上一篇 md 的渲染扩展。
  if (state.immersive) {
    try { els.editor.setWysiwygEnabled?.(state.currentIsMarkdown); } catch (_) {}
  }
  syncTreeSelectionState();
  // 二次校验：确保编辑器内容与当前文档一致（CodeMirror setter 可能异步或被覆盖）
  const _resyncEditor = (label) => {
    if (!state.currentPath || state.currentPath !== doc.path) return;
    if (els.editor.value !== effectiveContent) {
      console.warn(`[openDoc] editor content mismatch (${label}), resyncing. path=${doc.path} editor_len=${els.editor.value?.length || 0} target_len=${effectiveContent.length}`);
      try {
        if (els.editor.view && typeof els.editor.view.dispatch === "function") {
          els.editor.view.dispatch({
            changes: { from: 0, to: els.editor.value.length, insert: effectiveContent },
            selection: { anchor: 0, head: 0 },
            scrollIntoView: true,
          });
        } else {
          els.editor.value = effectiveContent;
        }
      } catch (e) {
        console.error("resyncEditor dispatch failed, using fallback setter:", e);
        try { els.editor.value = effectiveContent; }
        catch (e2) { logDocError("编辑器内容同步", e2); }
      }
      state.lastSavedContent = doc.content;
      if (draftContent != null && draftContent !== doc.content) state.currentContent = draftContent;
    }
  };
  _resyncEditor("immediate");
  requestAnimationFrame(() => { if (seq === state.openSeq) _resyncEditor("rAF-1"); });
  requestAnimationFrame(() => requestAnimationFrame(() => { if (seq === state.openSeq) _resyncEditor("rAF-2"); }));
  if (state.mode === "edit" && state.editorOutlineVisible) {
    renderEditorOutline(effectiveContent);
  }
  if (state.mode === "graph") scheduleGraphDraw();
  if (options.searchTerm) {
    requestAnimationFrame(() => scrollReaderToElement(els.markdownView.querySelector(".search-hit"), "auto"));
    if (state.mode === "edit" && els.editor.searchInEditor) {
      const term = String(options.searchTerm).trim();
      if (term) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (seq !== state.openSeq) return;
          _resyncEditor("pre-search");
          const result = els.editor.searchInEditor(term);
          if (result.total > 0 && result.matches && result.matches[0]) {
            els.editor.jumpToMatch(result.matches[0].from, result.matches[0].to);
          }
        }));
      }
    }
  }
  // Issue 1: 恢复编辑位置（光标+滚动）——无 searchTerm 时从 draftState 恢复
  if (!options.searchTerm) {
    const _draftState = restoreDraftState(doc.path);
    if (_draftState) {
      const _ds = _draftState;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (seq !== state.openSeq) return;
          try {
            if (typeof els.editor.focus === "function") els.editor.focus();
            if (typeof els.editor.setSelectionRange === "function") {
              const _max = (els.editor.value || "").length;
              const _s = Math.min(_ds.s || 0, _max);
              const _e = Math.min(_ds.e || 0, _max);
              els.editor.setSelectionRange(_s, _e);
            }
            els.editor.scrollTop = _ds.et || 0;
            if (els.markdownView && state.mode === "view") {
              els.markdownView.scrollTop = _ds.rt || 0;
            }
          } catch (_) {}
        });
      });
    }
  }
  addRecentDoc(doc.path);
  try { localStorage.setItem("lastOpenedDoc", doc.path); } catch (_) {}
  // 智能化工作区：当前打开文档变化时，重新渲染目录树以更新收起状态下显示的文件
  if (state.tree) renderTree(state.tree);
  updateEditorPlaceholder();
  updateStatusDocName(els.docTitle?.textContent || "");
  updateStatusCreated(state.currentDocCreated);
  updateStatusEncoding(state.currentEncoding);
  refreshStatusBar();
  // Issue 2: 文档打开后启动外部修改轮询
  scheduleExternalCheck();
  return true;
}

function debounce(fn, wait = 180) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

function setSaveStatus(label, active = false) {
  els.saveBtn.textContent = label;
  els.saveBtn.classList.toggle("active", active);
  updateStatusLastSave(label);
}

// ============ 编辑器底部状态栏 ============
const _pomodoroState = {
  mode: "idle", // idle | focus | break
  remaining: 0, // 秒
  timer: 0,
  focusMinutes: 25,
  breakMinutes: 5,
};

function _formatTime(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function _formatDateTime(ms) {
  if (!ms || !Number.isFinite(ms)) return "--";
  try {
    const d = new Date(ms);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  } catch (_) {
    return "--";
  }
}

function _formatClock(d) {
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mi}:${ss}`;
}

const _statusFieldCache = new Map();
function _getStatusFieldEls(field) {
  let els = _statusFieldCache.get(field);
  if (!els) {
    els = [...document.querySelectorAll(`[data-status-field="${field}"]`)];
    _statusFieldCache.set(field, els);
  }
  return els;
}
function _invalidateStatusCache(field) {
  if (field) _statusFieldCache.delete(field);
  else _statusFieldCache.clear();
}
function _setStatusField(field, text) {
  for (const el of _getStatusFieldEls(field)) {
    el.textContent = text;
  }
}

function _setStatusItemState(field, className, on) {
  for (const el of _getStatusFieldEls(field)) {
    el.classList.toggle(className, !!on);
  }
}

function _countVisibleChars(text) {
  return String(text || "")
    .replace(/^---[\s\S]*?---\n?/, "")
    .replace(/[#>*_`~\[\]()!|-]/g, "")
    .replace(/\s+/g, "")
    .length;
}

function updateStatusDocName(name) {
  _setStatusField("docNameText", name || "未选择文档");
}

function updateStatusWordCount() {
  let count = 0;
  if (state.currentPath) {
    const source = state.mode === "edit"
      ? (els.editor.value || "")
      : (state.currentContent || els.markdownView?.innerText || "");
    count = _countVisibleChars(source);
  }
  _setStatusField("wordCountText", `${count} 字`);
}

function updateStatusCursor() {
  let text = "行 1, 列 1";
  if (state.mode === "edit" && state.currentPath) {
    const value = els.editor.value || "";
    const pos = els.editor.selectionStart ?? 0;
    const before = value.substring(0, pos);
    const line = before.split("\n").length;
    const col = pos - (before.lastIndexOf("\n") + 1) + 1;
    text = `行 ${line}, 列 ${col}`;
  }
  _setStatusField("cursorText", text);
}

function updateStatusLastSave(label) {
  let text;
  if (!state.currentPath) {
    text = "未保存";
  } else {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mi = String(now.getMinutes()).padStart(2, "0");
    text = label === "已保存" || label === "已自动保存"
      ? `${label} ${hh}:${mi}`
      : (label || "未保存");
  }
  _setStatusField("lastSaveText", text);
}

function updateStatusCreated(createdMs) {
  _setStatusField("createdText", createdMs ? `创建于 ${_formatDateTime(createdMs)}` : "创建于 --");
}

function updateStatusEncoding(enc) {
  const normalized = encodingDisplayLabel(enc || "utf-8");
  _setStatusField("encodingText", normalized);
  for (const el of _getStatusFieldEls("encoding")) {
    el.title = "文档编码格式（点击切换并另存为其他编码）";
  }
}

// ===== 文件编码转换（状态栏编码项 → 弹出编码菜单，选择后按该编码保存覆盖） =====
const ENCODING_OPTIONS = [
  { value: "utf-8", name: "UTF-8" },
  { value: "utf-8-bom", name: "UTF-8 (BOM)" },
  { value: "gbk", name: "ANSI (GBK)" },
  { value: "gb18030", name: "GB18030" },
  { value: "big5", name: "Big5（繁体中文）" },
  { value: "utf-16le-bom", name: "UTF-16 LE" },
  { value: "utf-16be-bom", name: "UTF-16 BE" },
  { value: "shift_jis", name: "Shift_JIS（日文）" },
  { value: "euc-kr", name: "EUC-KR（韩文）" },
  { value: "windows-1252", name: "Windows-1252（西欧）" },
];

function encodingDisplayLabel(value) {
  const v = String(value || "utf-8").toLowerCase();
  const opt = ENCODING_OPTIONS.find((o) => o.value === v);
  if (opt) return opt.name;
  if (v === "utf-8-lossy") return "未知编码";
  return v.toUpperCase().replace(/_/g, "-");
}

/** 扩展名 → 代码模式 profile（与 editor-core.js 的 CODE_PROFILE_DEFS 键对应）。 */
const CODE_PROFILE_BY_EXT = {
  vbs: "vb", vb: "vb", bas: "vb", frm: "vb", cls: "vb", sba: "vb", psm1: "shell", psd1: "shell",
  js: "c", mjs: "c", cjs: "c", ts: "c", tsx: "c", jsx: "c", java: "c",
  c: "c", h: "c", cpp: "c", cc: "c", cxx: "c", hpp: "c", hh: "c", cs: "c", go: "c",
  rs: "c", swift: "c", kt: "c", kts: "c", php: "c", dart: "c", scala: "c", groovy: "c",
  py: "python", pyw: "python",
  sh: "shell", bash: "shell", zsh: "shell", ps1: "shell",
  bat: "bat", cmd: "bat",
  sql: "sql",
  lua: "lua",
  ini: "ini", cfg: "ini", conf: "ini", toml: "ini", yaml: "ini", yml: "ini", properties: "ini", env: "ini",
  json: "json", jsonc: "json",
};

function codeProfileForPath(path) {
  const m = /\.([A-Za-z0-9_]+)$/.exec(String(path || ""));
  if (!m) return null;
  return CODE_PROFILE_BY_EXT[m[1].toLowerCase()] || null;
}

async function convertDocEncoding(target) {
  if (!state.currentPath) return;
  const opt = ENCODING_OPTIONS.find((o) => o.value === target);
  const labelName = opt ? opt.name : target;
  const content = els.editor.value;
  const ok = await customConfirm(
    `将按「${labelName}」编码把当前文档保存并覆盖磁盘文件：\n\n${displayPath(state.currentPath)}\n\n` +
      `未保存的修改会一并写入；若文件内有该编码无法表示的字符，写入时会被转成数字字符引用（&#…;）。`,
    { title: "转换文件编码", confirmText: "转换并保存", cancelText: "取消", danger: true }
  );
  if (!ok) return;
  const seq = ++state.saveSeq;
  setSaveStatus("转换中", true);
  try {
    const result = await api.post("/api/save", {
      path: state.currentPath,
      content,
      baseHash: state.currentVersion || "",
      encoding: target,
    });
    if (seq !== state.saveSeq) return;
    if (result && result.conflict) {
      showToast("文件已被外部编辑器修改，转换已取消。请重新打开文档后再试。");
      setSaveStatus("未保存", true);
      return;
    }
    if (result && typeof result.contentSha256 === "string" && result.contentSha256) {
      // contentSha256 是磁盘真实字节的 hash（与 UTF-8 字符串 hash 不同），必须以其为新的乐观锁基准
      state.currentVersion = result.contentSha256;
    }
    state.currentEncoding = (result && result.encoding) || target;
    updateStatusEncoding(state.currentEncoding);
    state.lastSavedContent = content;
    state.currentContent = content;
    clearDraft(state.currentPath);
    _externalChangeNotified = false;
    setSaveStatus("已保存", false);
    showToast(`已按 ${encodingDisplayLabel(state.currentEncoding)} 保存`);
  } catch (err) {
    const msg = err?.response?.data?.error || err?.message || "编码转换失败";
    setSaveStatus("保存失败", false);
    showToast(msg);
  }
}

function showEncodingMenu(anchorEvent) {
  if (!state.currentPath) {
    showToast("先打开一个文档，再切换编码");
    return;
  }
  const current = String(state.currentEncoding || "utf-8").toLowerCase();
  const items = ENCODING_OPTIONS.map((opt) => ({
    label: `${opt.value === current ? "✓ " : ""}${opt.name}`,
    action: () => {
      if (opt.value === current) {
        showToast(`当前编码已是 ${opt.name}`);
        return;
      }
      convertDocEncoding(opt.value);
    },
  }));
  const x = anchorEvent?.clientX ?? 200;
  const y = anchorEvent?.clientY ?? 200;
  showTreeContextMenu(x, y, items);
}

function updateStatusSystemTime() {
  _setStatusField("systemTimeText", _formatClock(new Date()));
}

function updateSidebarDocCount() {
  _setStatusField("docCountText", els.docCount?.textContent || "--");
}

function _renderPomodoro() {
  _setStatusField("pomodoroText", _formatTime(_pomodoroState.remaining));
  _setStatusItemState("pomodoro", "running", _pomodoroState.mode === "focus");
  _setStatusItemState("pomodoro", "break", _pomodoroState.mode === "break");
  const focusLabel = _pomodoroState.mode === "focus" ? "专注中" : (_pomodoroState.mode === "break" ? "休息中" : "空闲");
  for (const el of _getStatusFieldEls("pomodoro")) {
    el.title = `番茄钟 · ${focusLabel}（点击切换启动/停止）`;
  }
}

function _tickPomodoro() {
  if (_pomodoroState.mode === "idle") return;
  _pomodoroState.remaining = Math.max(0, _pomodoroState.remaining - 1);
  if (_pomodoroState.remaining === 0) {
    if (_pomodoroState.mode === "focus") {
      _pomodoroState.mode = "break";
      _pomodoroState.remaining = _pomodoroState.breakMinutes * 60;
      showToast(`专注完成，进入 ${_pomodoroState.breakMinutes} 分钟休息`);
    } else {
      _pomodoroState.mode = "focus";
      _pomodoroState.remaining = _pomodoroState.focusMinutes * 60;
      showToast(`休息结束，进入 ${_pomodoroState.focusMinutes} 分钟专注`);
    }
  }
  _renderPomodoro();
}

function _togglePomodoro() {
  if (_pomodoroState.mode === "idle") {
    _pomodoroState.mode = "focus";
    _pomodoroState.remaining = _pomodoroState.focusMinutes * 60;
    if (_pomodoroState.timer) clearInterval(_pomodoroState.timer);
    _pomodoroState.timer = setInterval(_tickPomodoro, 1000);
    showToast(`番茄钟启动：${_pomodoroState.focusMinutes} 分钟专注`);
  } else {
    _pomodoroState.mode = "idle";
    _pomodoroState.remaining = 0;
    if (_pomodoroState.timer) {
      clearInterval(_pomodoroState.timer);
      _pomodoroState.timer = 0;
    }
    showToast("番茄钟已停止");
  }
  _renderPomodoro();
}

function refreshStatusBar() {
  updateStatusDocName(els.docTitle?.textContent || "");
  updateStatusWordCount();
  updateStatusCursor();
  updateStatusLastSave(els.saveBtn?.textContent || "未保存");
  updateStatusSystemTime();
  updateSidebarDocCount();
  _renderPomodoro();
}

// 系统时间刷新（页面隐藏时暂停以节省 CPU）
let _systemTimeInterval = null;
function _startSystemTimeInterval() {
  if (_systemTimeInterval) return;
  _systemTimeInterval = setInterval(updateStatusSystemTime, 1000);
}
function _stopSystemTimeInterval() {
  if (_systemTimeInterval) {
    clearInterval(_systemTimeInterval);
    _systemTimeInterval = null;
  }
}
_startSystemTimeInterval();
// 番茄钟按钮：绑定到所有状态栏中的番茄钟项
document.querySelectorAll('[data-action="toggle-pomodoro"]').forEach((el) => {
  el.addEventListener("click", _togglePomodoro);
});
// 编码项：点击弹出编码切换菜单（复用树右键菜单组件）
document.querySelectorAll('[data-status-field="encoding"]').forEach((el) => {
  el.style.cursor = "pointer";
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    showEncodingMenu(e);
  });
});
// 初始渲染
refreshStatusBar();

function friendlyAiError(value, embeddingModel = "") {
  const message = String(value || "").trim();
  if (!message) return "";
  if (/does not support embeddings|不支持 embeddings/i.test(message)) {
    return `向量模型“${embeddingModel || "当前模型"}”不支持 Embeddings，请改用 qwen3-embedding 或 nomic-embed-text。`;
  }
  if (/fetch failed|ECONNREFUSED|无法连接.*Ollama/i.test(message)) {
    return "无法连接本地 Ollama 服务，请先启动 Ollama，再点击“检测连接”。";
  }
  return message.replace(/\s+/g, " ").slice(0, 320);
}

function setAiStatus(status) {
  state.ai.status = status;
  if (!els.aiStatusBadge) return;
  const indexing = status?.indexing;
  const hasError = friendlyAiError(status?.lastError, status?.embeddingModel);
  els.aiStatusBadge.classList.toggle("ready", !indexing && !hasError && status?.mode === "hybrid");
  els.aiStatusBadge.classList.toggle("warn", Boolean(hasError) || status?.mode === "keyword");
  if (indexing) els.aiStatusBadge.textContent = `正在建立索引 ${status.progress?.done || 0}/${status.progress?.total || 0}`;
  else if (hasError) els.aiStatusBadge.textContent = "关键词降级";
  else if (status?.mode === "hybrid") els.aiStatusBadge.textContent = `语义索引 · ${status.chunkCount || 0} 段`;
  else els.aiStatusBadge.textContent = `关键词模式 · ${status?.chunkCount || 0} 段`;
  if (els.aiIndexMode) els.aiIndexMode.textContent = status?.mode === "hybrid" ? "混合语义" : "关键词";
  if (els.aiIndexCount) els.aiIndexCount.textContent = `${status?.chunkCount || 0} 段`;
  if (els.aiIndexStorage) {
    const bytes = Number(status?.storageBytes || 0);
    els.aiIndexStorage.textContent = bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(0, Math.round(bytes / 1024))} KB`;
  }
  if (els.aiIndexProgressBar) {
    const done = Number(status?.progress?.done || 0);
    const total = Number(status?.progress?.total || 0);
    els.aiIndexProgressBar.style.width = total ? `${Math.min(100, Math.round(done / total * 100))}%` : (status?.indexing ? "35%" : "0%");
  }
  if (els.aiIndexProgressText) {
    const done = Number(status?.progress?.done || 0);
    const total = Number(status?.progress?.total || 0);
    els.aiIndexProgressText.textContent = status?.indexing
      ? `正在更新索引 · ${done}/${total || "待计算"}`
      : `最近更新：${status?.indexedAt ? new Date(status.indexedAt).toLocaleString() : "尚未建立"}`;
  }
  if (els.aiSettingsStatus) {
    const model = status?.embeddingModel || "未设置向量模型";
    els.aiSettingsStatus.textContent = `${els.aiStatusBadge.textContent} · ${model}${hasError ? ` · ${hasError}` : ""}`;
  }
}

function saveAiHistory() {
  try {
    const compact = state.ai.messages.slice(-40).map((message) => ({
      role: message.role,
      content: String(message.content || "").slice(0, 12000),
      sources: (message.sources || []).slice(0, 8),
    }));
    localStorage.setItem(AI_HISTORY_KEY, JSON.stringify(compact));
  } catch {}
}

function loadAiHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(AI_HISTORY_KEY) || "[]");
    if (Array.isArray(parsed)) state.ai.messages = parsed.filter((item) => item && ["user", "assistant"].includes(item.role) && item.content);
  } catch {
    state.ai.messages = [];
  }
}

async function loadAiStatus() {
  try {
    const status = await api.get("/api/ai/status");
    setAiStatus(status);
    state.ai.settings = status;
    if (!state.ai.configDirty) {
      if (els.aiBaseUrl) els.aiBaseUrl.value = status.baseUrl || "http://127.0.0.1:11434";
      if (els.aiEmbeddingModel) els.aiEmbeddingModel.value = status.embeddingModel || "";
      if (els.aiChatModel) els.aiChatModel.value = status.chatModel || "";
      if (els.aiDeepseekApiKey) {
        els.aiDeepseekApiKey.value = "";
        els.aiDeepseekApiKey.placeholder = status.deepseekApiKeyConfigured
          ? "已配置，留空则保持不变"
          : "sk-...";
      }
      if (els.aiDeepseekBaseUrl) els.aiDeepseekBaseUrl.value = status.deepseekBaseUrl || "https://api.deepseek.com";
      if (els.aiDeepseekChatModel) els.aiDeepseekChatModel.value = status.deepseekChatModel || "deepseek-chat";
      setAiProvider(status.chatProvider === "deepseek" ? "deepseek" : "ollama");
    }
    clearTimeout(state.ai.statusTimer);
    if (status.indexing && (state.ai.open || !els.settingsModal.classList.contains("hidden"))) {
      state.ai.statusTimer = setTimeout(loadAiStatus, 900);
    }
  } catch (error) {
    if (els.aiSettingsStatus) els.aiSettingsStatus.textContent = error.message || "无法读取 AI 状态";
  }
}

function renderAiMessages() {
  if (!els.aiMessages) return;
  saveAiHistory();
  els.aiMessages.replaceChildren();
  if (!state.ai.messages.length) {
    const empty = document.createElement("div");
    empty.className = "ai-empty";
    empty.innerHTML = "<strong>查找存过但记不清位置的内容</strong><span>回答会列出原文来源；点击来源即可返回文档核对。</span>";
    els.aiMessages.append(empty);
    return;
  }
  for (const message of state.ai.messages) {
    const item = document.createElement("article");
    item.className = `ai-message ${message.role}`;
    const bubble = document.createElement("div");
    bubble.className = "ai-message-bubble";
    bubble.textContent = message.content;
    item.append(bubble);
    // 助手回复增加快捷操作：润色、续写、插入到文档。仅在编辑模式且当前有文档时显示。
    if (message.role === "assistant" && state.currentPath) {
      const actions = document.createElement("div");
      actions.className = "ai-message-actions";
      const polishBtn = document.createElement("button");
      polishBtn.type = "button";
      polishBtn.className = "ai-action-btn";
      polishBtn.textContent = "润色";
      polishBtn.title = "将此回答润色为更流畅的表达";
      polishBtn.addEventListener("click", () => runAiTransformOnText(message.content, "polish"));
      const continueBtn = document.createElement("button");
      continueBtn.type = "button";
      continueBtn.className = "ai-action-btn";
      continueBtn.textContent = "续写";
      continueBtn.title = "基于此回答继续扩展内容";
      continueBtn.addEventListener("click", () => runAiTransformOnText(message.content, "continue"));
      const insertBtn = document.createElement("button");
      insertBtn.type = "button";
      insertBtn.className = "ai-action-btn";
      insertBtn.textContent = "插入文档";
      insertBtn.title = "将此回答插入到当前编辑器光标位置";
      insertBtn.addEventListener("click", () => insertTextAtCursor(message.content));
      actions.append(polishBtn, continueBtn, insertBtn);
      item.append(actions);
    }
    if (message.sources?.length) {
      const sources = document.createElement("div");
      sources.className = "ai-sources";
      for (const source of message.sources) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ai-source";
        button.dataset.path = source.path;
        button.dataset.heading = source.heading || "";
        const title = document.createElement("span");
        title.className = "ai-source-title";
        title.textContent = `[${source.rank}] ${source.title || source.path}`;
        const meta = document.createElement("span");
        meta.className = "ai-source-meta";
        meta.textContent = `${source.heading || "正文"} · 第 ${source.startLine}-${source.endLine} 行`;
        const excerpt = document.createElement("span");
        excerpt.className = "ai-source-excerpt";
        excerpt.textContent = source.excerpt || "";
        button.append(title, meta, excerpt);
        sources.append(button);
      }
      item.append(sources);
    }
    els.aiMessages.append(item);
  }
  els.aiMessages.scrollTop = els.aiMessages.scrollHeight;
}

function toggleAiDrawer(open = !state.ai.open) {
  state.ai.open = open;
  els.aiDrawer?.classList.toggle("hidden", !open);
  els.aiBtn?.setAttribute("aria-pressed", String(open));
  els.aiBtn?.classList.toggle("active", open);
  if (open) {
    loadAiStatus();
    ensureAiIndexReady();
    els.aiQuestion?.focus();
  }
}

// 首次使用自动建立检索索引：rag 索引为空时关键词检索必然 0 段，知识库问答会永远
// 回答「检索到的文档中未包含相关内容」，而 UI 只有「关键词模式 · 0 段」徽标，用户无从得知
// 需要先到设置里点「重建索引」。重建是纯本地分块（不依赖 AI 配置）、幂等，
// 因此在打开问答面板这个明确意图动作上补建一次；会话内只尝试一次，不做后台轮询。
async function ensureAiIndexReady() {
  if (state.ai.autoIndexAttempted) return;
  state.ai.autoIndexAttempted = true;
  try {
    const status = await api.get("/api/ai/status");
    if (!status || status.indexing || Number(status.chunkCount || 0) > 0) return;
    showToast("首次使用，正在为本机文档建立检索索引，请稍候…");
    const result = await api.post("/api/ai/reindex", {});
    if (result && result.ok !== false) {
      showToast(`检索索引已就绪：${result.chunkCount} 段，可以继续提问`);
      loadAiStatus();
    }
  } catch (error) {
    console.warn("[AI] 自动建立检索索引失败:", error);
  }
}

async function jumpToAiSource(source) {
  if (!source?.path) return;
  toggleAiDrawer(false);
  setMode("view");
  await openDoc(source.path);
  requestAnimationFrame(() => {
    const target = [...els.markdownView.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .find((heading) => !source.heading || heading.textContent.trim() === source.heading.trim() || heading.textContent.includes(source.heading.trim()));
    scrollReaderToElement(target, "smooth");
  });
}

// 将指定文本以指定模式进行 AI 转换（润色/续写等），结果在转换弹窗中展示。
async function runAiTransformOnText(text, mode) {
  if (!text || !text.trim()) return showToast("没有可处理的内容");
  // 构造一个虚拟选区，让 runAiTransform 直接处理这段文本。
  state.ai.selection = { text: text.trim(), source: "editor", start: 0, end: 0, path: state.currentPath };
  await runAiTransform(mode);
}

// 在编辑器当前光标位置插入文本（用于 AI 回答快速插入）。
async function insertTextAtCursor(text) {
  if (!text || !state.currentPath) return;
  if (state.mode !== "edit") setMode("edit");
  const content = text.trim();
  if (!content) return;
  // AI 生成的 HTML/Mermaid 自动包裹为 fence block
  const finalContent = wrapAiContentForMarkdown(content);
  const cursorPos = els.editor.selectionStart ?? els.editor.value.length;
  const prefix = cursorPos > 0 && els.editor.value[cursorPos - 1] !== "\n" ? "\n\n" : "";
  const suffix = els.editor.value[cursorPos] && els.editor.value[cursorPos] !== "\n" ? "\n\n" : "";
  const insert = `${prefix}${finalContent}${suffix}`;
  if (await replaceEditorRange(insert, cursorPos, cursorPos, "end")) {
    showToast("已插入到当前光标位置");
  } else {
    showToast("插入失败，请重试");
  }
}

function positionAiInlineDialog() {
  if (!els.editorAiDialog) return;
  const view = els.editor.view;
  if (!view) return;
  const cursorPos = els.editor.selectionStart ?? 0;
  const parentEl = els.editorAiDialog.parentElement;
  if (!parentEl) return;
  const parentRect = parentEl.getBoundingClientRect();
  const editorEl = document.getElementById("editor");
  if (!editorEl) return;
  const editorRect = editorEl.getBoundingClientRect();
  const editorWidth = editorEl.clientWidth;
  try {
    const coords = view.coordsAtPos(cursorPos);
    if (coords) {
      const top = coords.top - parentRect.top + 4;
      const left = editorRect.left - parentRect.left + 4;
      els.editorAiDialog.style.top = `${top}px`;
      els.editorAiDialog.style.left = `${left}px`;
      els.editorAiDialog.style.width = `${Math.max(200, editorWidth - 8)}px`;
      return;
    }
  } catch (e) { }
  const lineHeight = 22;
  const valueUntilCursor = (els.editor.value || "").substring(0, cursorPos);
  const lineCount = valueUntilCursor.split("\n").length;
  const top = editorRect.top - parentRect.top + Math.max(0, (lineCount - 1) * lineHeight) + 4;
  const left = editorRect.left - parentRect.left + 4;
  els.editorAiDialog.style.top = `${top}px`;
  els.editorAiDialog.style.left = `${left}px`;
  els.editorAiDialog.style.width = `${editorWidth - 8}px`;
}

function openAiInlineDialog() {
  if (!els.editorAiDialog || !els.editorAiDialogInput) return;
  if (state.mode !== "edit" || !state.currentPath) return;
  // 允许在任意光标位置使用，不再强制空白行
  if (state.aiInline.visible) {
    closeAiInlineDialog();
    return;
  }
  state.aiInline.visible = true;
  els.editorAiDialog.classList.add("visible");
  els.editorAiDialog.setAttribute("aria-hidden", "false");
  els.editorAiDialogInput.value = "";
  positionAiInlineDialog();
  requestAnimationFrame(() => {
    els.editorAiDialogInput.focus();
    els.editorAiDialogInput.select();
  });
}

function closeAiInlineDialog() {
  state.aiInline.visible = false;
  state.aiInline.historyIndex = -1;
  els.editorAiDialog?.classList.remove("visible");
  els.editorAiDialog?.setAttribute("aria-hidden", "true");
  if (state.aiInline.inflight) {
    state.aiInline.inflight = false;
    els.editorAiDialogSubmit?.classList.remove("ai-inline-spinner");
    if (els.editorAiDialogSubmit) els.editorAiDialogSubmit.textContent = "↑";
  }
  els.editor.focus();
}

async function submitAiInlineDialog() {
  if (!els.editorAiDialogInput) return;
  const text = els.editorAiDialogInput.value.trim();
  if (!text || state.aiInline.inflight) return;
  state.aiInline.inflight = true;
  if (els.editorAiDialogSubmit) {
    els.editorAiDialogSubmit.classList.add("ai-inline-spinner");
    els.editorAiDialogSubmit.textContent = "";
  }
  els.editorAiDialogInput.value = text;
  if (!state.aiInline.history.length || state.aiInline.history[state.aiInline.history.length - 1] !== text) {
    state.aiInline.history.push(text);
    if (state.aiInline.history.length > 30) state.aiInline.history.shift();
  }
  state.aiInline.historyIndex = -1;
  try {
    // —— 增强上下文提取：不仅取前后 300 字符，还捕获光标附近的完整 Markdown fence / 代码块 / 标题块，
    //    让 AI 二次优化时能看到「上面刚生成的一大段 HTML/Mermaid/Chart/代码」，不会因超长 context 被截断。
    let context = "";
    try {
      const full = els.editor.value || "";
      const cursorPos = els.editor.selectionStart ?? full.length;

      function findFenceBounds(src, pos) {
        // 查找包含 pos 的 fence（```...```）边界；若 pos 不在 fence 内，尝试 pos 前面最接近的 fence
        const fences = [];
        const re = /^```[a-zA-Z0-9_+\-]*[\u0020\u0009]*$/gm;
        let m;
        const starts = [];
        while ((m = re.exec(src)) !== null) {
          // 判断开 fence 还是闭 fence：开 → 入栈，闭 → 出栈
          if (!starts.length || starts[starts.length - 1].line !== m.index) {
            starts.push({ line: m.index });
          } else {
            const openIdx = starts[starts.length - 1].line;
            fences.push([openIdx, re.lastIndex]);
            starts.pop();
          }
        }
        // 处理嵌套失败时未闭合的（简单忽略）
        let inside = null, nearestPrev = null;
        for (const [s, e] of fences) {
          if (pos >= s && pos <= e) inside = [s, e];
          if (e <= pos) nearestPrev = [s, e];
        }
        return { inside, nearestPrev };
      }

      // 1) 收集光标上方最近的 fence（如果在 800 字距离内），把 fence 完整正文放进来（上限 4000 字）
      const beforeShort = full.slice(Math.max(0, cursorPos - 600), cursorPos);
      const afterShort = full.slice(cursorPos, Math.min(full.length, cursorPos + 300));
      let nearbyBlocks = "";

      const bounds = findFenceBounds(full, cursorPos);
      // 光标在 fence 里
      if (bounds.inside) {
        const [s, e] = bounds.inside;
        const body = full.slice(s, Math.min(e, s + 4000));
        nearbyBlocks += `\n—— 当前光标所在代码块 ——\n${body}\n—— 结束 ——\n`;
      }
      // 光标不在 fence 里，找最近的上方 fence（距离 < 1000 字 + fence 长度 < 5000 字）
      if (!nearbyBlocks && bounds.nearestPrev) {
        const [s, e] = bounds.nearestPrev;
        if (cursorPos - e < 1000 && e - s < 5000) {
          const body = full.slice(s, Math.min(e, s + 4500));
          nearbyBlocks += `\n—— 光标上方最近的代码块 ——\n${body}\n—— 结束 ——\n`;
        }
      }

      // 2) 光标所在段落（从空行/标题上边界到下边界）—— 给普通文本/列表场景更多上下文
      let paraStart = cursorPos;
      while (paraStart > 0) {
        const ch = full[paraStart - 1];
        if (ch === "\n" && (paraStart === 1 || full[paraStart - 2] === "\n" || /^#{1,6}\s/.test(full.slice(paraStart, paraStart + 8)))) break;
        // 标题边界
        if (/^\n#{1,6}\s/.test(full.slice(paraStart - 1, paraStart + 8))) break;
        paraStart--;
      }
      let paraEnd = cursorPos;
      while (paraEnd < full.length) {
        const ch = full[paraEnd];
        if (ch === "\n" && (paraEnd === full.length - 1 || full[paraEnd + 1] === "\n" || /^#{1,6}\s/.test(full.slice(paraEnd + 1, paraEnd + 10)))) break;
        paraEnd++;
      }
      const para = full.slice(Math.max(paraStart, cursorPos - 3000), Math.min(paraEnd, cursorPos + 2000));

      context = (nearbyBlocks ? nearbyBlocks + "\n" : "") +
        (para ? `光标所在段落：${para}\n\n` : "") +
        `上文上下文：${beforeShort || "(无)"}\n[[CURSOR]]\n下文上下文：${afterShort || "(无)"}`;
    } catch (_) {}
    // 走 transform 的 inline-chat 模式：纯 chat（不做向量检索），让 AI 自由生成内容
    const result = await api.post("/api/ai/transform", {
      mode: "inline-chat",
      text: text,
      context: context,
    });
    const answer = result?.content || result?.answer;
    if (answer) {
      // 先确保光标可见 + 关闭对话框
      closeAiInlineDialog();
      // 逐字流式插入效果
      await insertTextStream(answer);
    } else if (result?.error) {
      showToast(result.error);
      closeAiInlineDialog();
    }
  } catch (err) {
    showToast("AI 调用失败：" + (err.message || err));
    closeAiInlineDialog();
  } finally {
    state.aiInline.inflight = false;
    if (els.editorAiDialogSubmit) {
      els.editorAiDialogSubmit.classList.remove("ai-inline-spinner");
      els.editorAiDialogSubmit.textContent = "↑";
    }
  }
}

// AI 内容插入：一次性块插入（避免逐字插入的脆弱性）
// 插入前先清洗控制字符（防止 AI 返回非法字节破坏 JSON/编辑器）
async function insertTextStream(text) {
  if (!text || !state.currentPath) return;
  // 清洗：去掉 < 0x20 的控制字符（保留 \t \n \r），以及 U+FFFE/U+FFFF 非法字符
  const content = String(text).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").trim();
  if (!content) return;
  // AI 生成的 HTML/Mermaid 自动包裹为 fence block，让 markdown-worker 以 iframe/图表方式渲染
  const finalContent = wrapAiContentForMarkdown(content);
  if (state.mode !== "edit") setMode("edit");
  const cursorPos = els.editor.selectionStart ?? els.editor.value.length;
  const prefix = cursorPos > 0 && els.editor.value[cursorPos - 1] !== "\n" ? "\n" : "";
  const insertFull = prefix + finalContent;
  try {
    const ok = await replaceEditorRange(insertFull, cursorPos, cursorPos, "end");
    if (!ok) {
      showToast("AI 内容插入失败，请重试");
      return;
    }
    // 滚动到光标位置
    els.editor.focus?.();
    showToast(`AI 已插入 ${content.length} 字`);
  } catch (err) {
    console.error("insertTextStream failed", err);
    showToast("插入中断：" + (err?.message || err));
  }
}

els.editorAiDialogInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    submitAiInlineDialog();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeAiInlineDialog();
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (!state.aiInline.history.length) return;
    const idx = state.aiInline.historyIndex === -1
      ? state.aiInline.history.length - 1
      : Math.max(0, state.aiInline.historyIndex - 1);
    state.aiInline.historyIndex = idx;
    els.editorAiDialogInput.value = state.aiInline.history[idx];
    els.editorAiDialogInput.setSelectionRange(els.editorAiDialogInput.value.length, els.editorAiDialogInput.value.length);
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (!state.aiInline.history.length) return;
    if (state.aiInline.historyIndex === -1) return;
    const idx = state.aiInline.historyIndex + 1;
    if (idx >= state.aiInline.history.length) {
      state.aiInline.historyIndex = -1;
      els.editorAiDialogInput.value = "";
    } else {
      state.aiInline.historyIndex = idx;
      els.editorAiDialogInput.value = state.aiInline.history[idx];
    }
    els.editorAiDialogInput.setSelectionRange(els.editorAiDialogInput.value.length, els.editorAiDialogInput.value.length);
    return;
  }
});

els.editorAiDialogSubmit?.addEventListener("click", () => {
  submitAiInlineDialog();
});

// ===== 编辑器关键字检索弹窗 =====
const _editorSearch = { selectedIndex: -1, results: [], debounceTimer: null };

function openEditorSearch() {
  if (!els.editorSearchPopup) return;
  els.editorSearchPopup.classList.remove("hidden");
  els.editorSearchPopup.setAttribute("aria-hidden", "false");
  els.editorSearchInput.value = "";
  if (els.editorSearchReplace) els.editorSearchReplace.value = "";
  els.editorSearchResults.innerHTML = "";
  els.editorSearchCount.textContent = "";
  _editorSearch.results = [];
  _editorSearch.selectedIndex = -1;
  requestAnimationFrame(() => els.editorSearchInput.focus());
}

function closeEditorSearch() {
  if (!els.editorSearchPopup) return;
  els.editorSearchPopup.classList.add("hidden");
  els.editorSearchPopup.setAttribute("aria-hidden", "true");
  if (_editorSearch.debounceTimer) {
    clearTimeout(_editorSearch.debounceTimer);
    _editorSearch.debounceTimer = null;
  }
  els.editor.focus();
}

function _escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function _highlightKeyword(text, keyword) {
  if (!keyword) return _escapeHtml(text);
  const lowerText = text.toLowerCase();
  const lowerKey = keyword.toLowerCase();
  let result = "";
  let lastIdx = 0;
  let idx = lowerText.indexOf(lowerKey);
  while (idx !== -1) {
    result += _escapeHtml(text.slice(lastIdx, idx));
    result += "<mark>" + _escapeHtml(text.slice(idx, idx + keyword.length)) + "</mark>";
    lastIdx = idx + keyword.length;
    idx = lowerText.indexOf(lowerKey, lastIdx);
  }
  result += _escapeHtml(text.slice(lastIdx));
  return result;
}

function _performEditorSearch(keyword) {
  if (!keyword) {
    _editorSearch.results = [];
    _editorSearch.selectedIndex = -1;
    els.editorSearchResults.innerHTML = "";
    els.editorSearchCount.textContent = "";
    return;
  }
  const doc = els.editor.view?.state?.doc;
  const results = [];
  if (doc) {
    const totalLines = doc.lines;
    const lowerKey = keyword.toLowerCase();
    for (let i = 1; i <= totalLines; i++) {
      const line = doc.line(i);
      if (line.text.toLowerCase().includes(lowerKey)) {
        const trimmed = line.text.trim();
        const preview = trimmed.length > 80 ? trimmed.slice(0, 80) + "…" : trimmed || "(空行)";
        results.push({ lineNum: i, text: line.text, preview });
      }
    }
  } else {
    const lines = els.editor.value.split("\n");
    const lowerKey = keyword.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(lowerKey)) {
        const trimmed = lines[i].trim();
        const preview = trimmed.length > 80 ? trimmed.slice(0, 80) + "…" : trimmed || "(空行)";
        results.push({ lineNum: i + 1, text: lines[i], preview });
      }
    }
  }
  _editorSearch.results = results;
  _editorSearch.selectedIndex = results.length > 0 ? 0 : -1;
  els.editorSearchCount.textContent = results.length > 0 ? `${results.length} 个匹配` : "无匹配";
  _renderEditorSearchResults(keyword);
}

function _renderEditorSearchResults(keyword) {
  const container = els.editorSearchResults;
  if (!container) return;
  if (_editorSearch.results.length === 0) {
    container.innerHTML = '<div style="text-align:center;padding:16px;font-size:13px;color:var(--muted,#999);">未找到匹配行</div>';
    return;
  }
  const items = _editorSearch.results.map((r, i) => {
    const cls = i === _editorSearch.selectedIndex ? "editor-search-item selected" : "editor-search-item";
    return `<div class="${cls}" data-line="${r.lineNum}" data-index="${i}">
      <span class="editor-search-item-line">${r.lineNum}</span>
      <span class="editor-search-item-text">${_highlightKeyword(r.preview, keyword)}</span>
    </div>`;
  }).join("");
  container.innerHTML = items;
  const selected = container.querySelector(".selected");
  if (selected) selected.scrollIntoView({ block: "nearest" });
}

function _jumpToSearchLine(lineNum) {
  if (!lineNum || lineNum < 1) return;
  els.editor.scrollToLine?.(lineNum);
}

els.editorSearchInput?.addEventListener("input", () => {
  if (_editorSearch.debounceTimer) clearTimeout(_editorSearch.debounceTimer);
  const keyword = els.editorSearchInput.value.trim();
  _editorSearch.debounceTimer = setTimeout(() => _performEditorSearch(keyword), 150);
});

els.editorSearchInput?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeEditorSearch();
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (_editorSearch.results.length === 0) return;
    _editorSearch.selectedIndex = (_editorSearch.selectedIndex + 1) % _editorSearch.results.length;
    _renderEditorSearchResults(els.editorSearchInput.value.trim());
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (_editorSearch.results.length === 0) return;
    _editorSearch.selectedIndex = _editorSearch.selectedIndex <= 0
      ? _editorSearch.results.length - 1
      : _editorSearch.selectedIndex - 1;
    _renderEditorSearchResults(els.editorSearchInput.value.trim());
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    if (_editorSearch.selectedIndex >= 0 && _editorSearch.results[_editorSearch.selectedIndex]) {
      _jumpToSearchLine(_editorSearch.results[_editorSearch.selectedIndex].lineNum);
    }
    return;
  }
});

els.editorSearchResults?.addEventListener("mousedown", (event) => {
  event.preventDefault();
});

els.editorSearchResults?.addEventListener("click", (event) => {
  const item = event.target.closest(".editor-search-item");
  if (!item) return;
  const lineNum = parseInt(item.dataset.line, 10);
  _jumpToSearchLine(lineNum);
});

els.editorSearchClose?.addEventListener("click", closeEditorSearch);

els.editorSearchReplaceAll?.addEventListener("mousedown", (event) => {
  event.preventDefault();
});

els.editorSearchReplaceAll?.addEventListener("click", () => {
  const keyword = els.editorSearchInput.value.trim();
  if (!keyword) return;
  const replacement = els.editorSearchReplace?.value ?? "";
  if (typeof els.editor.replaceAll !== "function") return;
  const count = els.editor.replaceAll(keyword, replacement);
  if (count > 0) {
    els.editorSearchCount.textContent = `已替换 ${count} 处`;
    _performEditorSearch(keyword);
    els.editor.dispatchEvent(new Event("input"));
  } else {
    els.editorSearchCount.textContent = "无匹配";
  }
});

els.editorSearchPopup?.addEventListener("mousedown", (event) => {
  event.stopPropagation();
});

document.addEventListener("mousedown", (event) => {
  if (!state.aiInline.visible) return;
  if (els.editorAiDialog && !els.editorAiDialog.contains(event.target)) {
    if (event.target === els.editor || els.editor?.contains?.(event.target)) {
      closeAiInlineDialog();
    }
  }
});

async function submitAiQuestion(event) {
  event?.preventDefault();
  const question = els.aiQuestion?.value.trim();
  if (!question || els.aiSendBtn?.disabled) return;
  state.ai.messages.push({ role: "user", content: question });
  if (state.ai.messages.length > 60) state.ai.messages = state.ai.messages.slice(-50);
  saveAiHistory();
  els.aiQuestion.value = "";
  renderAiMessages();
  els.aiSendBtn.disabled = true;
  els.aiSendBtn.textContent = "检索中...";
  try {
    const result = await api.post("/api/ai/query", {
      question,
      scope: els.aiScope?.value || "all",
      path: state.currentPath,
    });
    state.ai.messages.push({ role: "assistant", content: result.answer || "没有返回内容", sources: result.sources || [] });
    if (state.ai.messages.length > 60) state.ai.messages = state.ai.messages.slice(-50);
    saveAiHistory();
    if (result.warning) showToast(result.warning);
    setAiStatus({ ...(state.ai.status || {}), mode: result.retrievalMode === "hybrid" ? "hybrid" : "keyword", lastError: result.warning || "" });
  } catch (error) {
    state.ai.messages.push({ role: "assistant", content: `检索失败：${error.message || "未知错误"}` });
    saveAiHistory();
  } finally {
    els.aiSendBtn.disabled = false;
    els.aiSendBtn.textContent = "提问";
    renderAiMessages();
  }
}

function selectionNodeElement(node) {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
}

function getAiSelection() {
  if (!state.currentPath) return null;
  if (state.mode === "edit" && els.editor.hasFocus) {
    const start = els.editor.selectionStart ?? 0;
    const end = els.editor.selectionEnd ?? 0;
    if (end > start) return { text: els.editor.value.slice(start, end), start, end, source: "editor", path: state.currentPath };
  }
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return null;
  const anchor = selectionNodeElement(selection.anchorNode);
  const focus = selectionNodeElement(selection.focusNode);
  const root = state.mode === "view" ? els.markdownView : els.preview;
  if (!root?.contains(anchor) || !root.contains(focus)) return null;
  return { text: selection.toString().trim(), source: "reader", path: state.currentPath };
}

function refreshAiSelectionMenu() {
  // AI Transform 弹窗打开时，不要用 selectionchange 覆盖已保存的选区数据。
  // 否则点击弹窗按钮会让编辑器失焦 → getAiSelection() 返回 null → 之前保存的选区被清空。
  if (state.ai.transform && !els.aiTransformModal?.classList.contains("hidden")) return;
  // 问题1: 阅读模式（state.mode === "view"）下选中文本不弹 AI 菜单，
  // 避免遮挡阅读视线、打断复制操作；仅编辑模式下保留 AI 选区菜单
  if (state.mode === "view") {
    els.aiSelectionMenu?.classList.add("hidden");
    state.ai.selection = null;
    return;
  }
  const selection = getAiSelection();
  state.ai.selection = selection;
  if (!els.aiSelectionMenu) return;
  if (!selection || selection.text.length < 8) {
    els.aiSelectionMenu.classList.add("hidden");
    return;
  }
  els.aiSelectionMenu.classList.remove("hidden");
  if (selection.source === "editor") {
    els.aiSelectionMenu.style.left = "50%";
    els.aiSelectionMenu.style.transform = "translateX(-50%)";
    // 下移弹窗：避开顶部栏(58px)+编辑工具栏(46px)，不遮挡编辑工具栏和文档内容。
    let topPx = 116;
    try {
      const tb = els.editorToolbar?.getBoundingClientRect();
      if (tb && Number.isFinite(tb.bottom)) topPx = Math.max(96, Math.round(tb.bottom + 8));
    } catch (_) {}
    els.aiSelectionMenu.style.top = `${topPx}px`;
  } else {
    const range = window.getSelection().getRangeAt(0);
    const rect = range.getBoundingClientRect();
    els.aiSelectionMenu.style.left = `${Math.max(12, Math.min(window.innerWidth - 300, rect.left + rect.width / 2 - 120))}px`;
    els.aiSelectionMenu.style.top = `${Math.max(12, rect.top - 52)}px`;
    els.aiSelectionMenu.style.transform = "";
  }
}

let aiTransformRequestSeq = 0;

function closeAiTransformModal() {
  aiTransformRequestSeq += 1;
  els.aiTransformModal?.classList.add("hidden");
  state.ai.transform = null;
}

async function runAiTransform(mode, { preserveInstruction = false } = {}) {
  const requestId = ++aiTransformRequestSeq;
  // preserveInstruction=true（用户点了"生成结果"按钮）时，
  // 优先从 state.ai.transform 恢复选区数据，避免 selectionchange 事件已清空 state.ai.selection
  let selection;
  if (preserveInstruction && state.ai.transform) {
    selection = state.ai.transform;
  } else {
    selection = state.ai.selection || getAiSelection();
  }
  const isRewrite = mode === "rewrite";
  // 润色/翻译/续写/改写/注释/代码补全：都支持自定义 instruction
  const hasCustomInstruction = ["polish", "translate", "continue", "rewrite", "comment", "code"].includes(mode);
  // 代写、代码补全、生成注释模式允许无选区（基于上下文/光标位置生成），其余模式需选中文本。
  const allowEmpty = isRewrite || mode === "code" || mode === "comment";
  if (!allowEmpty && !selection?.text) return showToast("请先选中一段文本");
  state.ai.selection = selection || { source: "editor", text: "", start: 0, end: 0 };
  els.aiSelectionMenu?.classList.add("hidden");
  els.aiTransformModal?.classList.remove("hidden");
  // 双向翻译：标题根据源语言显示"英译中/中译英"，与后端 prompt 判定保持一致。
  function detectLanguageDirection(source) {
    const s = String(source || "");
    if (!s) return "zh2en";
    const cjkCount = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/g) || []).length;
    const letterCount = (s.match(/[A-Za-z]/g) || []).length;
    if (letterCount === 0 && cjkCount === 0) return "zh2en";
    const cjkRatio = cjkCount / Math.max(1, cjkCount + letterCount);
    return cjkRatio >= 0.3 ? "zh2en" : "en2zh";
  }
  let titleLabel = AI_TRANSFORM_LABELS[mode] || "结果";
  let directionForTranslate = null;
  // 翻译模式：显示目标语种下拉框，自动选中方向
  if (mode === "translate") {
    directionForTranslate = detectLanguageDirection(selection?.text || "");
    // 自动初始化：zh2en → "英语"，en2zh → "中文"（用户可自由修改为任意语种）
    if (els.aiTransformTargetLang && !els.aiTransformTargetLang.value) {
      els.aiTransformTargetLang.value = directionForTranslate === "zh2en" ? "英语" : "中文";
    }
    // 标题根据输入框内容动态生成
    const selectedTarget = (els.aiTransformTargetLang?.value || "").trim() || (directionForTranslate === "zh2en" ? "英语" : "中文");
    titleLabel = directionForTranslate === "zh2en" && selectedTarget === "英语" ? "中译英"
               : directionForTranslate === "en2zh" && selectedTarget === "中文" ? "英译中"
               : `译为${selectedTarget}`;
  }
  // 控制目标语种下拉框的显隐（仅翻译模式显示）
  if (els.aiTransformTargetLangWrap) els.aiTransformTargetLangWrap.classList.toggle("hidden", mode !== "translate");
  els.aiTransformTitle.textContent = `生成${titleLabel}`;
  // 翻译模式：目标语种输入框输入时实时更新标题
  if (mode === "translate" && els.aiTransformTargetLang) {
    els.aiTransformTargetLang.oninput = () => {
      const v = els.aiTransformTargetLang.value.trim();
      if (!v) return;
      els.aiTransformTitle.textContent = `生成译为${v}`;
    };
  } else if (els.aiTransformTargetLang) {
    els.aiTransformTargetLang.oninput = null;
  }
  // 显示 instruction 输入框（润色/翻译/续写/改写/注释/代码补全都需要）
  const instrWrap = document.querySelector("#aiTransformInstructionWrap");
  if (instrWrap) {
    instrWrap.classList.toggle("hidden", !hasCustomInstruction);
    // 给不同模式设置不同 placeholder
    const instrLabel = instrWrap.querySelector("label");
    const instrInput = instrWrap.querySelector("textarea, input");
    if (instrInput) {
      const placeholder = {
        rewrite: "写作要求（必填）：例如：写给 10 岁小朋友看的科普风格",
        polish: "润色要求（可选）：例如：改为更正式的学术风格 / 精简到 100 字",
        translate: "翻译要求（可选）：例如：保留原文格式 / 译法偏好",
        continue: "续写要求（可选）：例如：以故事形式展开 / 增加数据支撑",
        comment: "注释风格（可选）：例如：JSDoc / 行内中文注释",
        code: "补全要求（可选）：例如：返回一个带类型注解的异步函数",
      }[mode] || "额外要求（可选）";
      instrInput.placeholder = placeholder;
    }
    if (instrLabel) instrLabel.textContent = "自定义要求";
  }
  if (els.aiTransformInstruction && !preserveInstruction) els.aiTransformInstruction.value = "";
  // 有自定义要求输入框的模式：显示「生成」按钮，等用户点击后才生成
  // rewrite 模式：必填 instruction，空填时阻止生成
  if (els.aiTransformGenerateBtn) {
    els.aiTransformGenerateBtn.classList.toggle("hidden", !hasCustomInstruction);
    els.aiTransformGenerateBtn.disabled = isRewrite;
  }
  els.aiTransformCreateBtn.textContent = isRewrite ? "新建文档" : "新建摘要文档";
  // 存储 mode 到 state.ai.transform，让生成按钮能取到当前模式
  state.ai.transform = { mode, ...(selection || {}), result: "" };
  const sourceText = selection?.text || "";
  els.aiTransformSource.textContent = sourceText
    ? `${selection.source === "editor" ? "编辑器选区" : "阅读器选区"} · ${sourceText.length} 字`
    : (mode === "code" ? "代码补全：根据光标处上下文生成代码" : mode === "comment" ? "生成注释：为当前段落添加注释" : "代写模式：根据写作要求生成新文档");
  // 有自定义要求的模式：提示用户输入要求后点击生成
  // preserveInstruction=true 表示用户点了生成按钮，此时应显示"正在处理"
  if (hasCustomInstruction && !preserveInstruction) {
    els.aiTransformResult.value = "请在上方填写自定义要求后，点击「生成结果」按钮\n（不填写要求直接点击将使用默认方式生成）";
    els.aiTransformResult.disabled = true;
  } else {
    els.aiTransformResult.value = "正在处理选中文本…";
    els.aiTransformResult.disabled = true;
  }
  const canInsertFromEditor = selection?.source === "editor" || mode === "code" || mode === "comment" || isRewrite;
  els.aiTransformInsertBtn.disabled = !canInsertFromEditor;
  els.aiTransformCreateBtn.disabled = true;
  // 有自定义要求输入框的模式（polish/translate/continue/rewrite/comment/code）：
  // 首次打开时不立即生成，等用户点击「生成结果」按钮
  // preserveInstruction=true 表示用户点了生成按钮，应读取 instruction 并生成
  if (hasCustomInstruction && !preserveInstruction) {
    els.aiTransformResult.value = "请在上方填写自定义要求后，点击「生成结果」按钮";
    els.aiTransformResult.disabled = true;
    if (els.aiTransformGenerateBtn) {
      els.aiTransformGenerateBtn.disabled = false;
      els.aiTransformGenerateBtn.textContent = "生成结果";
    }
    return;
  }
  // 读取用户输入的自定义要求（preserveInstruction=true 时从输入框取值，空则用默认方式）
  const instruction = hasCustomInstruction ? (els.aiTransformInstruction?.value || "").trim() : "";
  try {
    const payload = { text: sourceText, mode };
    if (instruction) payload.instruction = instruction;
    // 翻译模式：direction 直接使用用户在输入框输入的目标语种
    if (mode === "translate") {
      const chosen = (els.aiTransformTargetLang?.value || "").trim();
      payload.direction = chosen || directionForTranslate || "英语";
    }
    // 代码补全/生成注释模式：无选区时，传入光标附近上下文作为生成依据。
    if ((mode === "code" || mode === "comment") && !sourceText && state.mode === "edit") {
      const para = currentEditorParagraph();
      if (para?.text) {
        payload.text = para.text;
        payload.context = els.editor.value.slice(Math.max(0, para.start - 400), para.start)
          + "[[CURSOR]]" + els.editor.value.slice(para.end, para.end + 400);
      }
    }
    const result = await api.post("/api/ai/transform", payload);
    if (requestId !== aiTransformRequestSeq) return;
    els.aiTransformResult.value = result.content || "";
    state.ai.transform = { ...(selection || {}), mode, result: result.content || "" };
    els.aiTransformCreateBtn.disabled = !result.content;
    if (result.warning) showToast(result.warning);
  } catch (error) {
    if (requestId !== aiTransformRequestSeq) return;
    els.aiTransformResult.value = "";
    showToast(error.message || "文本处理失败");
    closeAiTransformModal();
  } finally {
    if (requestId === aiTransformRequestSeq) {
      els.aiTransformResult.disabled = false;
      if (els.aiTransformGenerateBtn) els.aiTransformGenerateBtn.disabled = false;
    }
  }
}

async function insertAiTransform() {
  const transform = state.ai.transform;
  const rawContent = els.aiTransformResult.value.trim();
  if (!transform || !rawContent) return;
  const mode = transform.mode;
  const hasSelection = Boolean(transform.text);
  const isComment = mode === "comment";
  const isRewrite = mode === "rewrite";
  const range = hasSelection ? resolveAiEditorRange(transform) : null;
  if (hasSelection && !range) return showToast("原文已变化，请重新生成 AI 结果后再插入");
  if (hasSelection && !isComment && rawContent === els.editor.value.slice(range.start, range.end).trim()) {
    return showToast("AI 结果与原文相同，请重新生成后再插入");
  }
  // AI 生成的 HTML/Mermaid 自动包裹为 fence block，让 markdown-worker 以 iframe/图表方式渲染
  const content = wrapAiContentForMarkdown(rawContent);
  if (isComment && hasSelection) {
    const commentText = content.startsWith("\n>") ? content : `\n> ${content.split("\n").join("\n> ")}\n`;
    if (!await replaceEditorRange(commentText, range.end, range.end, "end")) {
      return showToast("注释未能写入编辑器，请重试");
    }
  } else if (hasSelection) {
    if (!await replaceEditorRange(content, range.start, range.end, "end")) {
      return showToast("AI 结果未能写入编辑器，请重试");
    }
  } else {
    const cursorPos = els.editor.selectionStart ?? els.editor.value.length;
    if (!await replaceEditorRange(content, cursorPos, cursorPos, "end")) {
      return showToast("AI 结果未能写入编辑器，请重试");
    }
  }
  closeAiTransformModal();
  showToast(isComment ? "注释已插入" : isRewrite ? "AI 代写内容已插入当前位置" : "AI 结果已插入当前位置");
}

async function createAiTransformDocument() {
  const transform = state.ai.transform;
  const content = els.aiTransformResult.value.trim();
  if (!transform || !content) return;
  // 代写模式可能无选区路径，回退到当前文档路径或活跃工作区。
  const basePath = transform.path || state.currentPath || "";
  const baseName = String(splitPathRef(basePath).relative.split("/").pop() || "文档").replace(/\.md$/i, "");
  const name = (els.aiTransformDocName.value.trim() || `${baseName}-${AI_TRANSFORM_LABELS[transform.mode] || "整理"}`).slice(0, 80);
  const parent = parentPathRef(basePath);
  els.aiTransformCreateBtn.disabled = true;
  try {
    const created = await api.post("/api/create-doc", { parent, name });
    const body = `# ${name}\n\n> 来源：${transform.path}\n> 处理方式：${AI_TRANSFORM_LABELS[transform.mode] || "AI"}\n\n${content}\n`;
    // origin: "ai" —— 正文由 AI 生成，写盘前需过工作区规则
    await api.post("/api/save", { path: created.path, content: body, origin: "ai" });
    closeAiTransformModal();
    await bootstrap(true);
    await openDoc(created.path);
    setMode("edit");
    showToast("已新建 AI 整理文档");
  } catch (error) {
    showToast(error.message || "新建文档失败");
  } finally {
    els.aiTransformCreateBtn.disabled = false;
  }
}

// ===== AI 智能编辑提示：光标停留分析并给出改写/注释/翻译建议 =====
const aiHintState = { timer: null, lastKey: "", lastShownAt: 0, inflight: false };

function aiEditHintEnabled() {
  // 仅在编辑模式且编辑器获得焦点（光标停留于编辑栏）时启用，避免阅读/图谱模式误触发。
  const editorFocused = Boolean(els.editor?.hasFocus)
    || Boolean(els.editor?.contains?.(document.activeElement));
  return localStorage.getItem("aiEditHint") === "1" && state.mode === "edit" && editorFocused;
}

function initAiEditHintSettings() {
  if (els.aiEditHintToggle) {
    els.aiEditHintToggle.checked = localStorage.getItem("aiEditHint") === "1";
    els.aiEditHintToggle.addEventListener("change", () => {
      localStorage.setItem("aiEditHint", els.aiEditHintToggle.checked ? "1" : "0");
      if (!els.aiEditHintToggle.checked) { clearAiEditHintTimer(); hideAiEditHintPopover(); }
    });
  }
  if (els.aiEditHintDelay) {
    const saved = parseFloat(localStorage.getItem("aiEditHintDelay"));
    if (Number.isFinite(saved)) els.aiEditHintDelay.value = String(saved);
    els.aiEditHintDelay.addEventListener("change", () => {
      // 最大等待时长 60s，允许长停留分析；最小 1s。
      const v = Math.min(60, Math.max(1, parseFloat(els.aiEditHintDelay.value) || 2.5));
      els.aiEditHintDelay.value = String(v);
      localStorage.setItem("aiEditHintDelay", String(v));
    });
  }
  // 点击提示弹窗时编辑器会先失焦，但弹窗按钮仍需完成 click 回写。
  // 只有真正离开编辑器和提示弹窗时才清理提示，避免按钮在 click 前被移除。
  els.editor?.addEventListener("blur", (event) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget && document.getElementById("aiEditHintPopover")?.contains(nextTarget)) return;
    clearAiEditHintTimer();
    hideAiEditHintPopover();
  });
}

function clearAiEditHintTimer() {
  if (aiHintState.timer) { clearTimeout(aiHintState.timer); aiHintState.timer = null; }
}

function scheduleAiEditHint() {
  clearAiEditHintTimer();
  if (!aiEditHintEnabled()) return;
  const delaySec = parseFloat(localStorage.getItem("aiEditHintDelay")) || 2.5;
  // 上限 60s，与设置面板最大值一致，支持长停留分析。
  const delay = Math.min(60000, Math.max(1000, delaySec * 1000));
  aiHintState.timer = setTimeout(requestAiEditHint, delay);
}

function currentEditorParagraph() {
  const value = els.editor.value;
  if (!value) return null;
  const pos = els.editor.selectionStart ?? 0;
  const before = value.slice(0, pos);
  const after = value.slice(pos);
  const lastBreak = before.lastIndexOf("\n\n");
  const paraStart = lastBreak === -1 ? 0 : lastBreak + 2;
  const nextBreak = after.indexOf("\n\n");
  const paraEnd = nextBreak === -1 ? value.length : pos + nextBreak;
  const text = value.slice(paraStart, paraEnd).trim();
  return text ? { text, start: paraStart, end: paraEnd } : null;
}

async function requestAiEditHint() {
  if (aiHintState.inflight || !aiEditHintEnabled()) return;
  const para = currentEditorParagraph();
  if (!para || para.text.length < 8) return;
  const requestPath = state.currentPath;
  const requestContent = els.editor.value;
  const key = `${requestPath}:${para.start}:${para.text}`;
  // 同一段落 5 分钟内不重复提示。
  if (key === aiHintState.lastKey && Date.now() - aiHintState.lastShownAt < 300000) return;
  aiHintState.inflight = true;
  try {
    const result = await api.post("/api/ai/transform", { text: para.text, mode: "hint" });
    if (!result || !result.content) return;
    if (result.answerMode === "local-fallback") {
      if (result.warning) showToast(result.warning);
      return;
    }
    const activeParagraph = currentEditorParagraph();
    if (!aiEditHintEnabled()
      || state.currentPath !== requestPath
      || els.editor.value !== requestContent
      || activeParagraph?.start !== para.start) return;
    let hint = null;
    let suggestion = "";
    try {
      const cleaned = result.content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const parsed = JSON.parse(cleaned);
      hint = parsed.hint || null;
      suggestion = parsed.suggestion || "";
    } catch (_) {
      hint = String(result.content).slice(0, 120);
      suggestion = String(result.content);
    }
    aiHintState.lastKey = key;
    aiHintState.lastShownAt = Date.now();
    showAiEditHintPopover({
      hint,
      suggestion,
      para: { ...para, path: requestPath, contentSnapshot: requestContent },
      warning: result.warning,
    });
  } catch (_) { /* AI 不可用时静默不弹 */ } finally {
    aiHintState.inflight = false;
  }
}

function showAiEditHintPopover({ hint, suggestion, para, warning }) {
  hideAiEditHintPopover();
  if (!hint) return;
  // 双向翻译：自动识别源语言方向，按钮文案显示"翻译为中文/英文"。
  function detectLanguageDirection(source) {
    const s = String(source || "");
    if (!s) return "zh2en";
    const cjkCount = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/g) || []).length;
    const letterCount = (s.match(/[A-Za-z]/g) || []).length;
    if (letterCount === 0 && cjkCount === 0) return "zh2en";
    const cjkRatio = cjkCount / Math.max(1, cjkCount + letterCount);
    return cjkRatio >= 0.3 ? "zh2en" : "en2zh";
  }
  const direction = detectLanguageDirection(para?.text || "");
  const translateLabel = direction === "zh2en" ? "翻译为英文" : "翻译为中文";
  const popover = document.createElement("div");
  popover.id = "aiEditHintPopover";
  popover.className = "ai-edit-hint-popover";
  popover.innerHTML = `<div class="ai-edit-hint-head"><strong>AI 编辑提示</strong><button type="button" class="ai-edit-hint-close" aria-label="关闭">×</button></div>
    <p class="ai-edit-hint-text">${escapeHtml(hint)}</p>
    <div class="ai-edit-hint-actions">
      <button type="button" data-hint-action="rewrite">采纳改写</button>
      <button type="button" data-hint-action="insert">插入注释</button>
      <button type="button" data-hint-action="translate">${translateLabel}</button>
    </div>`;
  document.body.appendChild(popover);
  const rect = els.editor.getBoundingClientRect();
  popover.style.top = `${Math.max(12, rect.top + 16)}px`;
  popover.style.right = `${Math.max(12, window.innerWidth - rect.right + 16)}px`;
  popover.querySelector(".ai-edit-hint-close").addEventListener("click", hideAiEditHintPopover);
  // WebView2/Chromium 可能在 pointerdown 阶段将焦点移到按钮，导致编辑器 blur。
  // 阻止按钮抢焦点，保留后续 click 事件，让编辑器回写稳定完成。
  popover.addEventListener("pointerdown", (event) => {
    if (event.target.closest("[data-hint-action], .ai-edit-hint-close")) event.preventDefault();
  });
  popover.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-hint-action]");
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const action = btn.dataset.hintAction;
    hideAiEditHintPopover();
    if (para.path && (state.currentPath !== para.path || els.editor.value !== para.contentSnapshot)) {
      showToast("文档已变化，请重新获取智能提示");
      return;
    }
    state.ai.selection = { source: "editor", text: para.text, start: para.start, end: para.end, path: para.path || state.currentPath };
    if (action === "rewrite") applyAiHintRewrite(suggestion, para);
    else if (action === "insert") insertAiHintComment(suggestion, para);
    else if (action === "translate") runAiTransform("translate");
  });
  if (warning) showToast(warning);
}

function resolveAiEditorRange(range) {
  const value = els.editor.value;
  const text = String(range?.text || "").trim();
  const clamp = (position) => Math.max(0, Math.min(value.length, Number(position) || 0));
  const start = clamp(range?.start);
  const end = Math.max(start, clamp(range?.end));

  if (!text || value.slice(start, end).trim() === text) return { start, end };

  let matchStart = -1;
  let nearestStart = -1;
  let nearestDistance = Number.POSITIVE_INFINITY;
  while ((matchStart = value.indexOf(text, matchStart + 1)) !== -1) {
    const distance = Math.abs(matchStart - start);
    if (distance < nearestDistance) {
      nearestStart = matchStart;
      nearestDistance = distance;
    }
  }
  return nearestStart === -1 ? null : { start: nearestStart, end: nearestStart + text.length };
}

async function applyAiHintRewrite(suggestion, para) {
  const replacement = String(suggestion || "").trim();
  if (!replacement) return showToast("本次提示没有可采纳的改写内容");
  const range = resolveAiEditorRange(para);
  if (!range) return showToast("原段落已变化，请重新获取智能提示");
  if (replacement === els.editor.value.slice(range.start, range.end).trim()) {
    return showToast("AI 没有生成不同内容，请重新获取提示或检查模型配置");
  }
  if (!await replaceEditorRange(replacement, range.start, range.end, "end")) {
    return showToast("改写内容未能写入编辑器，请重试");
  }
  showToast("已采纳 AI 改写并实时保存");
}

async function insertAiHintComment(suggestion, para) {
  if (!suggestion) return;
  const comment = `\n> ${String(suggestion).split("\n").join("\n> ")}\n`;
  const range = resolveAiEditorRange(para);
  if (!range) return showToast("原段落已变化，请重新获取智能提示");
  if (!await replaceEditorRange(comment, range.end, range.end, "end")) {
    return showToast("注释未能写入编辑器，请重试");
  }
  showToast("已插入 AI 注释并实时保存");
}

function hideAiEditHintPopover() {
  document.getElementById("aiEditHintPopover")?.remove();
}

async function loadAgentPolicyStatus() {
  if (!els.agentPolicyStatus) return;
  try {
    // activeWorkspaceId 在部分流程里是 "ws_xxx/子路径" 形式的文档引用，
    // 只取工作区段，否则后端按 id 找不到工作区会返回 404。
    const rawRef = String(state.activeWorkspaceId || state.defaultWorkspaceId || "");
    const workspaceId = rawRef.split("/")[0] || rawRef;
    if (!workspaceId) return;
    const resp = await api.get(`/api/agent/policy?workspaceId=${encodeURIComponent(workspaceId)}`);
    // 后端返回 { ok, workspaceId, policy }，这里兼容裸 policy 结构
    const policy = (resp && resp.policy) ? resp.policy : (resp || {});
    const exists = policy.exists === true;
    els.agentPolicyStatus.textContent = exists ? `规则已启用：${policy.writeMode}，最多 ${policy.maxFilesPerAction} 个文件/次` : "当前工作区尚未创建规则文件，将使用内置安全规则";
    els.createAgentPolicyBtn.textContent = exists ? "规则已存在" : "创建规则文件";
    els.createAgentPolicyBtn.disabled = exists;
  } catch (error) { els.agentPolicyStatus.textContent = error.message || "无法读取规则状态"; }
}

async function openFrontmatterPreview() {
  if (!state.currentPath) return showToast("请先打开一篇文档");
  try {
    const result = await api.post("/api/frontmatter/preview", { path: state.currentPath });
    state.ai.preview = result;
    els.frontmatterBefore.textContent = result.before;
    els.frontmatterAfter.textContent = result.after;
    els.applyFrontmatterBtn.disabled = !result.changed;
    els.frontmatterModal.classList.remove("hidden");
  } catch (error) { showToast(error.message || "无法生成预览"); }
}

async function applyFrontmatterPreview() {
  const preview = state.ai.preview;
  if (!preview || !preview.changed) return;
  els.applyFrontmatterBtn.disabled = true;
  try {
    await api.post("/api/frontmatter/apply", { path: preview.path, baseHash: preview.baseHash, confirmed: true });
    els.frontmatterModal.classList.add("hidden");
    await openDoc(preview.path);
    showToast("Frontmatter 已标准化，原文已备份");
  } catch (error) { showToast(error.message || "应用失败"); }
  finally { els.applyFrontmatterBtn.disabled = false; }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function setSidebarWidth(width) {
  const max = Math.max(360, Math.floor(window.innerWidth * 0.52));
  const next = clamp(Math.round(width), 240, max);
  document.documentElement.style.setProperty("--sidebar-width", `${next}px`);
  localStorage.setItem("docSidebarWidth", String(next));
}

function restoreSidebarWidth() {
  const saved = Number(localStorage.getItem("docSidebarWidth"));
  if (Number.isFinite(saved) && saved > 0) setSidebarWidth(saved);
}

function setSidebarCollapsed(collapsed) {
  state.sidebarCollapsed = collapsed;
  els.appShell.classList.toggle("sidebar-collapsed", collapsed);
  els.sidebarShowBtn.classList.toggle("active", !collapsed);
  els.sidebarShowBtn.textContent = collapsed ? "\u663e\u793a\u76ee\u5f55" : "\u76ee\u5f55";
  localStorage.setItem("docSidebarCollapsed", collapsed ? "1" : "0");
  if (collapsed) {
    clearRootDrop();
    endSidebarResize({ pointerId: state.sidebarResize?.pointerId });
  }
  if (state.mode === "graph") requestAnimationFrame(() => {
    resizeCanvas();
    scheduleGraphDraw();
  });
  // 目录折叠/展开改变 workspace 宽度，需重算编辑器分栏列宽，避免留白或未均分。
  requestAnimationFrame(() => {
    if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
  });
}

function restoreSidebarCollapsed() {
  setSidebarCollapsed(localStorage.getItem("docSidebarCollapsed") === "1");
}

function startSidebarResize(event) {
  if (state.sidebarCollapsed || window.matchMedia("(max-width: 860px)").matches) return;
  state.sidebarResize = { pointerId: event.pointerId };
  els.sidebarResizer.classList.add("dragging");
  document.body.classList.add("resizing-sidebar");
  els.sidebarResizer.setPointerCapture?.(event.pointerId);
  setSidebarWidth(event.clientX);
}

function moveSidebarResize(event) {
  if (!state.sidebarResize) return;
  event.preventDefault();
  setSidebarWidth(event.clientX);
}

function endSidebarResize(event) {
  if (!state.sidebarResize) return;
  state.sidebarResize = null;
  els.sidebarResizer.classList.remove("dragging");
  document.body.classList.remove("resizing-sidebar");
  try {
    if (event?.pointerId !== undefined) els.sidebarResizer.releasePointerCapture?.(event.pointerId);
  } catch {
    // Pointer capture can already be released when hiding the sidebar.
  }
}

function syncPreviewToEditor(preferCursor = true) {
  if (state.mode !== "edit") return;
  cancelAnimationFrame(state.syncPreviewScroll.frame);
  state.syncPreviewScroll.frame = requestAnimationFrame(() => {
    const previewMax = Math.max(0, els.preview.scrollHeight - els.preview.clientHeight);
    if (!previewMax) {
      els.preview.scrollTop = 0;
      return;
    }
    // CodeMirror 内容区带有底部留白（用于舒适编辑），不能直接用
    // scrollHeight 比例映射，否则编辑到中后段时预览会明显错位。
    const editorDom = els.editor.host || document.querySelector("#editor");
    const firstLine = editorDom?.querySelector(".cm-line");
    const lineHeight = Number.parseFloat(firstLine ? getComputedStyle(firstLine).lineHeight : "") || 27;
    const topPadding = Number.parseFloat(getComputedStyle(editorDom?.querySelector(".cm-content") || editorDom).paddingTop) || 26;
    const totalLines = Math.max(1, String(state.currentContent || els.editor.value || "").split(/\r?\n/).length);
    const visibleLines = Math.max(1, Math.floor(els.editor.clientHeight / lineHeight));
    const editorValue = String(state.currentContent || els.editor.value || "");
    const cursor = Number(els.editor.selectionEnd ?? 0);
    const cursorLine = editorValue.slice(0, Math.max(0, cursor)).split("\n").length - 1;
    const scrollLine = Math.floor(Math.max(0, els.editor.scrollTop - topPadding) / lineHeight);
    const currentLine = clamp(preferCursor && els.editor.hasFocus ? cursorLine : scrollLine, 0, Math.max(0, totalLines - 1));
    const anchors = state.previewAnchors || [];
    if (anchors.length >= 2) {
      let previous = anchors[0];
      let next = anchors[anchors.length - 1];
      for (let index = 1; index < anchors.length; index += 1) {
        if (anchors[index].line >= currentLine) {
          next = anchors[index];
          previous = anchors[index - 1];
          break;
        }
        previous = anchors[index];
      }
      const previousTop = previous.element.offsetTop;
      const nextTop = next.element.offsetTop;
      const span = Math.max(1, next.line - previous.line);
      const localRatio = clamp((currentLine - previous.line) / span, 0, 1);
      const anchoredTop = previousTop + (nextTop - previousTop) * localRatio;
      els.preview.scrollTop = Math.round(clamp(anchoredTop - els.preview.clientHeight * 0.12, 0, previewMax));
      state.syncPreviewScroll.ratio = clamp(els.preview.scrollTop / previewMax, 0, 1);
      return;
    }
    const ratio = clamp(currentLine / Math.max(1, totalLines - visibleLines), 0, 1);
    state.syncPreviewScroll.ratio = ratio;
    els.preview.scrollTop = Math.round(previewMax * ratio);
  });
}

function syncPreviewSourceAnchors(source) {
  const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
  const explicit = [...els.preview.querySelectorAll("[data-source-line]")]
    .map((element) => ({ element, line: Number(element.dataset.sourceLine) }))
    .filter((anchor) => Number.isFinite(anchor.line) && anchor.line >= 0)
    .sort((a, b) => a.line - b.line);
  if (explicit.length) {
    state.previewAnchors = explicit;
    return;
  }
  const normalize = (value) => String(value || "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[\s`*_~#>|{}()[\]]+/g, "")
    .toLowerCase();
  let cursor = 0;
  const anchors = [];
  [...els.preview.children].forEach((element) => {
    const text = normalize(element.textContent).slice(0, 180);
    if (!text) return;
    let found = -1;
    for (let index = cursor; index < lines.length; index += 1) {
      const line = normalize(lines[index]);
      if (line && (line.includes(text.slice(0, Math.min(80, text.length))) || text.includes(line.slice(0, Math.min(80, line.length))))) {
        found = index;
        break;
      }
    }
    if (found >= 0) {
      element.dataset.sourceLine = String(found);
      anchors.push({ element, line: found });
      cursor = found + 1;
    }
  });
  state.previewAnchors = anchors.sort((a, b) => a.line - b.line);
}

function attachImageDeleteButtons(root = els.preview) {
  if (!root) return;
  const images = root.querySelectorAll("img");
  images.forEach((img) => {
    if (img.dataset.deleteAttached) return;
    const src = img.getAttribute("src") || "";
    if (!src || src.startsWith("data:") || (!src.includes("source/") && !src.includes("ws-asset/"))) return;
    img.dataset.deleteAttached = "1";
    const parent = img.parentElement;
    if (!parent) return;
    parent.classList.add("image-delete-wrapper");
    if (parent.querySelector(".image-delete-btn")) return;
    const btn = document.createElement("button");
    btn.className = "image-delete-btn";
    btn.type = "button";
    btn.title = "删除该图片（同时清理磁盘文件）";
    btn.setAttribute("aria-label", "删除图片");
    btn.textContent = "×";
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await deleteImageFromDoc(src);
    });
    parent.appendChild(btn);
  });
  // 视频删除按钮
  const videos = root.querySelectorAll("video.auto-size-video");
  videos.forEach((video) => {
    if (video.dataset.deleteAttached) return;
    const src = video.getAttribute("src") || "";
    if (!src || (!src.includes("source/") && !src.includes("ws-asset/"))) return;
    video.dataset.deleteAttached = "1";
    const parent = video.parentElement;
    if (!parent) return;
    parent.classList.add("video-delete-wrapper");
    if (parent.querySelector(".video-delete-btn")) return;
    const btn = document.createElement("button");
    btn.className = "video-delete-btn";
    btn.type = "button";
    btn.title = "删除该视频（同时清理磁盘文件）";
    btn.setAttribute("aria-label", "删除视频");
    btn.textContent = "×";
    btn.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await deleteVideoFromDoc(src);
    });
    parent.appendChild(btn);
  });
}

async function deleteImageFromDoc(imageSrc) {
  if (!imageSrc) return;
  const confirmed = await customConfirm("确定删除该图片吗？\n\n将同时执行：\n1. 移除文档中的图片引用\n2. 删除磁盘上的图片文件以释放空间", { title: "删除图片", danger: true });
  if (!confirmed) return;
  const content = els.editor.value;
  const escapedSrc = imageSrc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\s*!\\[[^\\]]*\\]\\(${escapedSrc}\\)\\s*\\n?`, "g");
  const newContent = content.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
  if (newContent !== content) {
    els.editor.value = newContent;
    state.currentContent = newContent;
    recordUndo(newContent);
    setSaveStatus("\u672a\u4fdd\u5b58", true);
    schedulePreviewUpdate({ immediate: true, forceContent: newContent });
    scheduleAutoSave();
  }
  try {
    await api.post("/api/asset/delete", { path: imageSrc });
    showToast("图片已删除，磁盘文件已清理");
  } catch (error) {
    console.error(error);
    showToast("图片引用已移除，磁盘文件清理失败");
  }
}

async function deleteVideoFromDoc(videoSrc) {
  if (!videoSrc) return;
  const confirmed = await customConfirm("确定删除该视频吗？\n\n将同时执行：\n1. 移除文档中的视频引用\n2. 删除磁盘上的视频文件以释放空间", { title: "删除视频", danger: true });
  if (!confirmed) return;
  const content = els.editor.value;
  const escapedSrc = videoSrc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\s*!\\[[^\\]]*\\]\\(${escapedSrc}\\)\\s*\\n?`, "g");
  const newContent = content.replace(pattern, "\n").replace(/\n{3,}/g, "\n\n");
  if (newContent !== content) {
    els.editor.value = newContent;
    state.currentContent = newContent;
    recordUndo(newContent);
    setSaveStatus("\u672a\u4fdd\u5b58", true);
    schedulePreviewUpdate({ immediate: true, forceContent: newContent });
    scheduleAutoSave();
  }
  try {
    await api.post("/api/asset/delete", { path: videoSrc });
    showToast("视频已删除，磁盘文件已清理");
  } catch (error) {
    console.error(error);
    showToast("视频引用已移除，磁盘文件清理失败");
  }
}

function renderCurrentPreview() {
  return renderCurrentPreviewAsync();
}

// 数学公式渲染：动态加载 KaTeX 并渲染 .math-block / .math-inline
let _katexLoadingPromise = null;
function loadKatexAsync() {
  if (window.katex) return Promise.resolve(window.katex);
  if (_katexLoadingPromise) return _katexLoadingPromise;
  _katexLoadingPromise = new Promise((resolve, reject) => {
    // 先加载 CSS
    const link = document.createElement("link");
    link.rel = "stylesheet";
    // 同源自托管：katex.min.css 以相对路径引用 fonts/*.woff2，字体已一并镜像到 public/vendor/katex/。
    link.href = "/vendor/katex/katex.min.css?v=20261121-0c3ab9c5";
    document.head.appendChild(link);
    // 再加载 JS
    const script = document.createElement("script");
    script.src = "/vendor/katex/katex.min.js?v=20261121-0c3ab9c5";
    script.onload = () => resolve(window.katex);
    script.onerror = () => {
      _katexLoadingPromise = null;
      reject(new Error("KaTeX 本地资源加载失败"));
    };
    script.async = true;
    document.head.appendChild(script);
  });
  return _katexLoadingPromise;
}

// 渲染序号按容器记账（WeakMap）：沉浸模式同帧 N 个块并发时互不干扰；
// 旧实现用全局序号会误丢弃 N-1 个块的渲染，且后续不再自愈。
const _mathRenderSeqs = new WeakMap();
async function renderMathInPreview(container) {
  if (!container) return;
  const selector = ".math-block[data-math], .math-inline[data-math]";
  // querySelectorAll 不含容器自身；行内公式挂载钩子拿到的就是该元素，必须纳入。
  const mathElements = [
    ...(typeof container.matches === "function" && container.matches(selector) ? [container] : []),
    ...container.querySelectorAll(selector),
  ];
  if (!mathElements.length) return;
  ensureMathCacheCapacity(mathElements.length);
  const seq = (_mathRenderSeqs.get(container) || 0) + 1;
  _mathRenderSeqs.set(container, seq);
  const stale = () => _mathRenderSeqs.get(container) !== seq;
  // 仅主阅读/预览容器延迟；导出 stage 与沉浸块须完整渲染。
  const allowDefer = container === els.preview || container === els.markdownView;
  if (allowDefer && mathElements.length >= 16) document.body.classList.add("math-dense");
  const io = allowDefer && typeof IntersectionObserver !== "undefined" ? mathDeferredObserver(container) : null;
  if (io) {
    // 重建前补齐旧延迟项，避免永久空白。
    flushDeferredMath(container);
    io.disconnect();
  }
  const pending = [];
  mathElements.forEach((el) => {
    const math = decodeMathEntities(el.getAttribute("data-math") || "");
    const isBlock = el.classList.contains("math-block");
    setMathElementKey(el, math);
    const cached = katexCacheGet(math, isBlock);
    if (cached) {
      if (isBlock && cached.height > 0 && io && !mathNearViewport(el)) {
        // 等高占位：行号同步依赖真实 offsetTop。
        el.innerHTML = "";
        // border-box：minHeight 等于实测高度，不受站点 box-sizing 影响
        el.style.boxSizing = "border-box";
        el.style.minHeight = cached.height + "px";
        el.setAttribute("data-math-deferred", "1");
        io.observe(el);
        window.__mathPerfStats.deferred++;
      } else {
        fillMathElement(el, cached);
        if (isBlock && io) io.observe(el);
        // 元素尚未入文档导致没记到高度的，补齐后量一次，后续重建即可延迟。
        if (cached.height <= 0 && el.isConnected) {
          const h = el.getBoundingClientRect().height;
          if (h > 0) katexCachePut(math, isBlock, cached.html, h, cached.error);
        }
      }
      return;
    }
    pending.push({ el, math, isBlock });
  });
  if (!pending.length) return;
  try {
    const katex = await loadKatexAsync();
    if (stale()) return;
    if (!katex) throw new Error("KaTeX 库不可用");
    pending.forEach(({ el, math, isBlock }) => {
      try {
        katex.render(math, el, {
          throwOnError: false,
          displayMode: isBlock,
          // 同上：只输出视觉 HTML。
          output: "html",
          errorColor: "#ef4444",
        });
        const kx = el.querySelector(".katex");
        if (kx) { kx.setAttribute("role", "math"); kx.setAttribute("aria-label", math); }
        window.__mathPerfStats.rendered++;
        const height = el.isConnected ? el.getBoundingClientRect().height : 0;
        katexCachePut(math, isBlock, el.innerHTML, height);
        if (isBlock && io) {
          io.observe(el);
          if (height > 0 && !mathNearViewport(el)) {
            unloadMathElement(el);
            window.__mathPerfStats.deferred++;
          }
        }
      } catch (err) {
        el.textContent = math;
        el.style.color = "#ef4444";
        katexCachePut(math, isBlock, el.innerHTML, 0, true);
      }
    });
  } catch (err) {
    if (stale()) return;
    // KaTeX 加载失败，降级显示原始 LaTeX 源码
    pending.forEach(({ el, math }) => {
      el.textContent = math;
      el.style.fontFamily = "monospace";
      el.style.color = "#94a3b8";
    });
  }
}

// 需求12：Mermaid / Excalidraw 图表渲染
// 与公式渲染同理：渲染序号按容器记账，让沉浸模式下同帧并发的多个图表块各自生效。
// 旧实现用全局序号，四个图表同批挂载只出最后一个，其余永久停在「正在加载…」占位。
const _chartRenderSeqs = new WeakMap();

// mermaid 会把它生成的根 <svg> 的 id 设成调用时传入的 id，并在每次 render 结束时
// 按 `#id` 把「该 id 的元素」从文档里删掉（清理自己的临时容器）。
// 因此 id 一旦重复，后一次渲染就会把前一次已经写进正文的图表**从 DOM 里删掉** ——
// 表现正是「同批渲染的多个图表只剩最后一个，其余容器被清空」。
// 旧 id 是 `mermaid-svg-${Date.now()}-${i}-${seq}`：沉浸模式每个容器各自调用（i、seq 恒为 0/1），
// 同帧并发的调用会落在同一毫秒 → id 完全相同。改成全局自增，彻底避免碰撞。
let _mermaidRenderUid = 0;

// mermaid.render 本身**不是并发安全的**：它往 document.body 临时插一个带 id 的容器做测量，
// 并发调用时互相踩。实测 4 张图同帧渲染的后果是：1 张永久悬挂在「正在加载…」占位，
// 1 张量出 2412×512 的失真 viewBox（同一份 flowchart 正常应是 282×334）。
// 沉浸模式每个块各自触发渲染、天然并发，因此这里用一条全局串行链把真正的 render 排成队。
let _mermaidRenderChain = Promise.resolve();
// ⚠️ 页面隐藏期间（启动窗口尚未 show、最小化、或合成器停摆把页面判定为不可见），
// getBBox 对所有文本返回 0 尺寸 —— mermaid 的自测量整体塌缩，mindmap / flowchart
// 布局会被压成一条线（实测 viewBox 321×419 → 20×20，节点挤在一条近竖直线上）。
// 渲染前先等页面可见，最多 3s；超时放行（后台任务不能永久阻塞，
// 塌缩兜底由 mermaidMeasurementDegenerate + 重渲染负责）。
function waitUntilChartsPageVisible(timeoutMs = 3000) {
  return new Promise((resolve) => {
    try {
      if (document.visibilityState === "visible") return resolve(true);
      const timer = setTimeout(done, timeoutMs);
      function done() {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", done);
        resolve(document.visibilityState === "visible");
      }
      document.addEventListener("visibilitychange", done);
    } catch (_) {
      resolve(true);
    }
  });
}
function renderMermaidSerialized(mermaid, id, rawDef, timeoutMs = 12000) {
  const task = _mermaidRenderChain.then(
    () =>
      new Promise((resolve, reject) => {
        let settled = false;
        // 兜底超时：万一张图卡死，也不能把后面的图永久堵在队里
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error("Mermaid 渲染超时"));
        }, timeoutMs);
        Promise.resolve()
          .then(() => waitUntilChartsPageVisible())
          .then(() => mermaid.render(id, rawDef))
          .then(
            (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } },
            (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } },
          );
      }),
  );
  // 成败都要让链条继续，否则一次失败会永久堵死后续所有渲染
  _mermaidRenderChain = task.then(() => {}, () => {});
  return task;
}
let _mermaidInitialized = false;
let _mermaidLoadingPromise = null;
function loadMermaidAsync() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (_mermaidLoadingPromise) return _mermaidLoadingPromise;
  _mermaidLoadingPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    // 同源自托管：与云端共用 public/vendor/mermaid/mermaid.min.js（npm 固定 11.12.2）。
    // 原先指向 cdn.jsdelivr.net，国内常见线路 TLS 握手被重置，所有 Mermaid 图表会
    // 一起降级成「库加载失败」。query 缓存破坏沿用桌面端统一戳，由 npm run stamp 维护。
    script.src = "/vendor/mermaid/mermaid.min.js?v=20261121-0c3ab9c5";
    script.onload = () => resolve(window.mermaid);
    script.onerror = () => {
      _mermaidLoadingPromise = null;
      reject(new Error("Mermaid 本地库加载失败"));
    };
    script.async = true;
    document.head.appendChild(script);
  });
  return _mermaidLoadingPromise;
}
// 渲染后修正 viewBox：既要补足被裁切的内容，也必须夹住异常膨胀，否则图表会被
// 钉在一张巨大的空白画布里（点击放大后图钉在角落、怎么放大都放不大）。
//
// 旧实现「只扩不缩」有三个致命点：
//   ① x1=min(vb[0], b.x-pad) / x2=max(...)：只要有一个元素落在负坐标或远处，
//      viewBox 就被撑大且永不收回；
//   ② 防呆阈值 20 倍过于宽松，6 倍这种程度的膨胀完全放行——而那已经足以毁掉预览；
//   ③ 只处理「内容 > viewBox」（裁切方向），完全不管「内容 < viewBox」（膨胀方向）。
// 现在改为双向夹紧：内容包围盒是唯一权威，raw 只作裁切方向的夹紧上限。
const MERMAID_MAX_GROW = 1.35;  // 相比原始 viewBox 最多外扩 35%（仅用于补裁切时的上限）
function rawViewBoxOf(svgEl) {
  try {
    const raw = svgEl.getAttribute("data-mt-raw-viewbox") || svgEl.getAttribute("viewBox") || "";
    const vb = raw.split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every((n) => isFinite(n)) && vb[2] > 0 && vb[3] > 0) return vb;
  } catch (_) {}
  return null;
}
// 渲染完成后立刻调用：留存 mermaid 自己算出的 viewBox，供后续修正与序列化对照。
// 必须紧跟在插入 DOM 之后（在 fixMermaidViewBox 改写之前）执行一次。
function markRawViewBox(svgEl) {
  try {
    if (!svgEl || svgEl.getAttribute("data-mt-raw-viewbox")) return;
    const raw = svgEl.getAttribute("viewBox") || "";
    const vb = raw.split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every((n) => isFinite(n)) && vb[2] > 0 && vb[3] > 0) {
      svgEl.setAttribute("data-mt-raw-viewbox", raw);
    }
  } catch (_) {}
}
// 可见内容包围盒：排除 .chart-zoom-hint 之类的非图形兄弟节点，只量 svg 内的图形。
// getBBox 只统计已渲染的图形元素，display:none 的隐藏内容（gantt 会塞数万像素）不计入。
function visibleBBoxOf(svgEl) {
  try {
    const b = svgEl.getBBox();
    if (isFinite(b.x) && isFinite(b.y) && b.width > 0 && b.height > 0) return b;
  } catch (_) {}
  return null;
}
// 计算「紧扣内容」的 viewBox —— 本函数是修复「图钉在角落 / 放大后放不大」的核心。
//
// 三条设计铁律（旧实现全部违反）：
//   ① 内容包围盒是唯一权威。raw（mermaid 原始 viewBox）只作为「裁切方向的夹紧上限」，
//      绝不能与内容取并集——否则 raw 一旦被异常撑大，并集会把它原样带回（越修越大）。
//   ② 结果必须紧紧包住内容（留白有界），保证点开预览时图占满画布、真正可放大。
//   ③ 非有限值/零面积/坐标越界一律拒绝，退回原状，绝不产生 NaN viewBox。
function fitViewBoxToContent(svgEl) {
  const content = visibleBBoxOf(svgEl);
  if (!content) return null;
  const cx1 = content.x;
  const cy1 = content.y;
  const cx2 = content.x + content.width;
  const cy2 = content.y + content.height;
  if (![cx1, cy1, cx2, cy2].every((n) => isFinite(n))) return null;
  const contentW = cx2 - cx1;
  const contentH = cy2 - cy1;
  if (!(contentW > 0) || !(contentH > 0)) return null;

  // 留白：只按内容尺寸取比例（不再设固定像素下限，避免小图被撑出大块空白）。
  // 上限 12px 防止大图拿到夸张边距；比例 3%。
  const pad = Math.min(12, Math.min(contentW, contentH) * 0.03);
  let fx1 = cx1 - pad;
  let fy1 = cy1 - pad;
  let fw = contentW + pad * 2;
  let fh = contentH + pad * 2;

  // 裁切方向的安全上限：与原始 viewBox 相比最多外扩 MERMAID_MAX_GROW 倍。
  // 内容只是略微溢出时正常补边；一旦触发上限，说明 getBBox 很可能不可信
  // （gantt 的隐藏内容会报出数万像素），此时放弃「贴合内容」，直接沿用
  // mermaid 原始 viewBox —— 它至少是已知可用的，绝不会把图推到空白区域。
  const raw = rawViewBoxOf(svgEl);
  if (raw) {
    const maxW = raw[2] * MERMAID_MAX_GROW;
    const maxH = raw[3] * MERMAID_MAX_GROW;
    const overW = fw > maxW;
    const overH = fh > maxH;
    if (overW || overH) {
      return `${raw[0]} ${raw[1]} ${raw[2]} ${raw[3]}`;
    }
  }
  if (!(fw > 0) || !(fh > 0) || ![fx1, fy1].every((n) => isFinite(n))) return null;
  return `${fx1} ${fy1} ${fw} ${fh}`;
}
function fixMermaidViewBox(svgEl) {
  try {
    if (!svgEl || !svgEl.getBBox) return;
    const fitted = fitViewBoxToContent(svgEl);
    if (!fitted) return;
    if (svgEl.getAttribute("viewBox") !== fitted) svgEl.setAttribute("viewBox", fitted);
  } catch (_) {}
}
// 检测 mermaid 自测量塌缩：页面隐藏时 getBBox 对文本返回 0 尺寸 → mermaid 自报
// viewBox 塌成 20×20 量级，但节点文本按自然字号渲染，真实内容远大于此。
// 实测比值 6.9×/9.75×；正常渲染内容与自报 viewBox 基本一致（≈1×）。
// 双向均超 3× 才判塌缩（单向溢出是「裁切」场景，由 fitViewBoxToContent 的
// MERMAID_MAX_GROW 上限负责，两者职责不重叠）。
function mermaidMeasurementDegenerate(svgEl) {
  try {
    const raw = rawViewBoxOf(svgEl);
    if (!raw || !(raw[2] > 0) || !(raw[3] > 0)) return false;
    const b = visibleBBoxOf(svgEl);
    if (!b) return false;
    return b.width > raw[2] * 3 && b.height > raw[3] * 3;
  } catch (_) {
    return false;
  }
}
// 图表的「自然呈现宽度」= 修正后 viewBox 的宽度（紧贴内容、已双向夹紧）。
//
// 为什么需要它：mermaid 会给自己算一个 max-width，但那是失真的自测量 ——
// 中文 4 节点流程图实测自报 ~2078px，真实内容只有 266px。页面 CSS 直接把 SVG
// 拉到 width:100%（版心 922px）后，图被放大 3.27×，标签字号相当于正文的 3 倍，
// 再被 70vh 容器截断 → 一块图占掉大半屏，彻底破坏文档版式。
// 现在以自然宽度为 max-width 上限：图小于版心就按原尺寸居中呈现（不放大），
// 图宽于版心才等比收缩（不横向溢出）。
function naturalSvgWidth(svgEl) {
  try {
    const vb = String(svgEl.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb.every((n) => isFinite(n)) && vb[2] > 0) return vb[2];
  } catch (_) {}
  return 0;
}
// 序列化前用「紧扣内容」的 viewBox，确保放大预览的固有尺寸 = 图表本体尺寸，
// 而不是被异常撑大的画布尺寸（这是“图钉在角落 / 放大后仍放不大”的直接原因）。
function tightViewBoxForSerialize(svgEl) {
  const fitted = fitViewBoxToContent(svgEl);
  if (fitted) return fitted.split(/[\s,]+/).map(Number);
  const b = visibleBBoxOf(svgEl);
  if (b) return [b.x, b.y, b.width, b.height];
  return rawViewBoxOf(svgEl);
}
async function renderChartsInPreview(container) {
  if (!container) return;
  // Mermaid 渲染
  const mermaidBlocks = container.querySelectorAll(".chart-block.mermaid-block");
  if (mermaidBlocks.length) {
    // 先显示加载占位
    mermaidBlocks.forEach((block) => {
      const containerDiv = block.querySelector(".mermaid-container");
      if (containerDiv && !containerDiv.innerHTML) {
        containerDiv.innerHTML = `<div class="chart-placeholder">正在加载 Mermaid 图表库…</div>`;
      }
    });
    try {
      const mermaid = await loadMermaidAsync();
      if (!mermaid) throw new Error("Mermaid 库不可用");
      if (!_mermaidInitialized) {
        mermaid.initialize({ startOnLoad: false, theme: "default", securityLevel: "loose" });
        _mermaidInitialized = true;
      }
      // 等字体就绪再渲染：mermaid 对中文标签的自测量依赖实际字体度量，
      // 字体未加载完就渲染会得到明显偏大/偏小的 viewBox（同一张图两次渲染结果不一致的根源）。
      try {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
      } catch (_) {}
      const seq = (_chartRenderSeqs.get(container) || 0) + 1;
      _chartRenderSeqs.set(container, seq);
      const isCurrent = () => _chartRenderSeqs.get(container) === seq;
      for (let i = 0; i < mermaidBlocks.length; i++) {
        const block = mermaidBlocks[i];
        const sourcePre = block.querySelector(".mermaid-source");
        const containerDiv = block.querySelector(".mermaid-container");
        if (!sourcePre || !containerDiv) continue;
        const rawDef = sourcePre.textContent || "";
        const id = `mermaid-svg-${++_mermaidRenderUid}`;
        try {
          const { svg } = await renderMermaidSerialized(mermaid, id, rawDef);
          if (isCurrent()) {
            containerDiv.innerHTML = svg;
            const _svgForFix = containerDiv.querySelector("svg");
            // 先留存 mermaid 原始 viewBox（供夹紧与序列化对照），再做修正
            if (_svgForFix) markRawViewBox(_svgForFix);
            if (_svgForFix) fixMermaidViewBox(_svgForFix);
            // 自测量塌缩兜底：页面隐藏期间渲染的图布局已毁（节点被压成一条线）。
            // 现在页面已可见，重渲染一次换回正确布局（renderMermaidSerialized 内部
            // 已等页面可见）；若二次仍塌缩则保留现状，避免死循环。
            if (_svgForFix && mermaidMeasurementDegenerate(_svgForFix)) {
              const retryId = `mermaid-svg-${++_mermaidRenderUid}`;
              const retry = await renderMermaidSerialized(mermaid, retryId, rawDef);
              if (isCurrent() && retry?.svg) {
                containerDiv.innerHTML = retry.svg;
                const _svgRetry = containerDiv.querySelector("svg");
                if (_svgRetry) {
                  markRawViewBox(_svgRetry);
                  fixMermaidViewBox(_svgRetry);
                }
              }
            }
            // 添加点击放大提示
            if (!block.querySelector(".chart-zoom-hint")) {
              const hint = document.createElement("div");
              hint.className = "chart-zoom-hint";
              hint.textContent = "点击图表可放大查看";
              block.appendChild(hint);
            }
            // SVG 渲染后修复：确保 SVG 正确缩放，集显上可能尺寸不对
            const svgEl = containerDiv.querySelector("svg");
            if (svgEl) {
              svgEl.style.cursor = "zoom-in";
              // 强制移除 SVG 上的固定 width/height 属性，让 CSS 控制缩放
              // （集显上 SVG 的 getBBox 可能返回不正确的值，导致图表溢出）
              svgEl.removeAttribute("width");
              svgEl.removeAttribute("height");
              // 以自然尺寸（修正后 viewBox 宽）为上限，不再无脑拉满版心 ——
              // 小图放大到 3 倍既失真又截断，是「图表过大影响排版」的直接原因。
              const naturalW = naturalSvgWidth(svgEl);
              svgEl.style.width = "100%";
              if (naturalW > 0) svgEl.style.maxWidth = `${Math.round(naturalW)}px`;
              svgEl.style.height = "auto";
              svgEl.style.display = "block";
              svgEl.style.margin = "0 auto";

              // 检测是否需要滚动提示
              requestAnimationFrame(() => {
                const svgHeight = svgEl.getBoundingClientRect().height;
                const containerHeight = containerDiv.clientHeight;
                if (svgHeight > containerHeight + 5) {
                  // SVG 比容器高，添加底部滚动提示
                  if (!block.querySelector(".chart-scroll-hint")) {
                    const scrollHint = document.createElement("div");
                    scrollHint.className = "chart-scroll-hint";
                    scrollHint.textContent = "↓ 滚动查看完整图表 / 点击放大";
                    block.appendChild(scrollHint);
                  }
                }
              });

              // 添加点击放大：SVG → data URL → 图片预览
              svgEl.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                try {
                  // 序列化前克隆并恢复固有尺寸：页面内的 SVG 已被移除 width/height（交由 CSS 自适应），
                  // 直接序列化会得到无固有尺寸的 SVG，独立加载时按默认 300×150 渲染导致图表被裁切。
                  const clone = svgEl.cloneNode(true);
                  // 关键：不能盲信当前 viewBox。运行时若被异常 getBBox 撑大（mermaid 中文标签
                  // 自测量不稳定），宽高就会变成「一张大白纸」的尺寸——放大后图钉在角落、
                  // 怎么放大都放不大。这里改用「紧扣可见内容」的 viewBox 作为固有尺寸。
                  const vb = tightViewBoxForSerialize(svgEl);
                  if (vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
                    clone.setAttribute("viewBox", `${vb[0]} ${vb[1]} ${vb[2]} ${vb[3]}`);
                    clone.setAttribute("width", String(Math.ceil(vb[2])));
                    clone.setAttribute("height", String(Math.ceil(vb[3])));
                  } else {
                    try {
                      const bbox = svgEl.getBBox();
                      if (bbox.width > 0 && bbox.height > 0) {
                        clone.setAttribute("width", String(Math.ceil(bbox.width)));
                        clone.setAttribute("height", String(Math.ceil(bbox.height)));
                      }
                    } catch (_) {}
                  }
                  // 去掉页面内联样式（width:100%/height:auto/max-width 等），保证独立完整
                  clone.removeAttribute("style");
                  clone.removeAttribute("data-mt-raw-viewbox");
                  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
                  // Mermaid SVG 背景透明：预览弹窗是黑色底，透明会透出黑色导致图表难以辨认，
                  // 序列化时铺一层白色背景（图表本身是浅色主题）。
                  const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                  bgRect.setAttribute("width", "100%");
                  bgRect.setAttribute("height", "100%");
                  bgRect.setAttribute("fill", "#ffffff");
                  clone.insertBefore(bgRect, clone.firstChild);
                  const raw = new XMLSerializer().serializeToString(clone);
                  const dataUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(raw);
                  openImagePreview(dataUrl, "Mermaid 图表");
                } catch (err) {
                  console.warn("SVG 转 data URL 失败", err);
                }
              });
            }
          }
        } catch (err) {
          if (isCurrent()) {
            containerDiv.innerHTML = `<div class="chart-error">Mermaid 渲染失败: ${escapeHtml(err?.message || String(err))}</div>`;
          }
        }
      }
    } catch (outerErr) {
      // Mermaid 库加载失败，降级显示源码 + 错误提示
      mermaidBlocks.forEach((block) => {
        const containerDiv = block.querySelector(".mermaid-container");
        if (containerDiv) {
          containerDiv.innerHTML = `<div class="chart-error">Mermaid 图表库未加载（本地资源缺失）。图表源码仍可在编辑模式查看。</div>`;
        }
      });
    }
  }
  // Excalidraw 渲染：Canvas 缩略图预览 + 双击打开绘图编辑器
  const excalidrawBlocks = container.querySelectorAll(".chart-block.excalidraw-block");
  if (excalidrawBlocks.length) {
    excalidrawBlocks.forEach((block) => {
      const sourcePre = block.querySelector(".excalidraw-source");
      const containerDiv = block.querySelector(".excalidraw-container");
      if (!sourcePre || !containerDiv) return;
      const rawText = sourcePre.textContent || "";
      try {
        const data = JSON.parse(rawText);
        // 先渲染一个 Canvas 缩略图，让用户看到实际绘图
        const canvasId = "exc-" + Math.random().toString(36).slice(2, 10);
        containerDiv.innerHTML = `<div class="excalidraw-preview" style="cursor:pointer;text-align:center;padding:8px;"><canvas id="${canvasId}" width="480" height="320" style="max-width:100%;border:1px dashed #d1d5db;border-radius:6px;background:#fff;"></canvas><p class="excalidraw-hint" style="margin:6px 0 0;color:#6b7280;font-size:12px;">Excalidraw 绘图 · 单击放大 · 双击编辑</p></div>`;
        renderExcalidrawThumb(data, canvasId);
        // 单击 → 放大预览
        const excCanvas = containerDiv.querySelector(`#${canvasId}`);
        if (excCanvas) {
          excCanvas.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            try {
              const dataUrl = excCanvas.toDataURL("image/png");
              openImagePreview(dataUrl, "Excalidraw 绘图");
            } catch (_) {}
          });
        }
        // 双击 → 打开绘图编辑器，保存后更新代码块
        containerDiv.querySelector(".excalidraw-preview")?.addEventListener("dblclick", async (e) => {
          e.stopPropagation();
          const json = await openDrawEditor(data);
          if (!json) return;
          const newBlock = `\n\`\`\`excalidraw\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`;
          replaceFencedBlockInEditor("excalidraw", rawText, newBlock);
        });
      } catch (_) {
        containerDiv.innerHTML = `<div class="chart-error">Excalidraw 数据格式错误</div>`;
      }
    });
  }

  // html-inline iframe 图表：添加全屏放大按钮
  decorateHtmlInlineBlocks(container);
}

/* 为内嵌网页 iframe 挂「放大」按钮。
 * Markdown 里用户自写的 HTML 围栏块（.html-inline-block）与本机 HTML 文档预览
 * （.html-doc-block）共用同一套按钮与全屏浮层，避免两处各写一份。 */
function decorateHtmlInlineBlocks(container) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  installHtmlFrameAutoHeight();
  container.querySelectorAll(".html-inline-block, .html-doc-block").forEach((block) => {
    if (block.querySelector(".html-inline-fullscreen-btn")) return;
    const iframe = block.querySelector("iframe.html-inline-frame");
    if (!iframe) return;
    const btn = document.createElement("button");
    btn.className = "html-inline-fullscreen-btn";
    btn.type = "button";
    btn.textContent = "放大";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const overlay = document.createElement("div");
      overlay.className = "html-inline-fullscreen-overlay";
      const closeBtn = document.createElement("button");
      closeBtn.className = "html-inline-fullscreen-close";
      closeBtn.textContent = "×";
      const prevOverflow = document.body.style.overflow;
      // 统一收尾：点 ×、点遮罩、按 ESC 三条路径都必须恢复 body 滚动，
      // 否则「放大」一次之后整页就再也滚不动了（曾只在 ESC 分支里恢复）。
      const cleanup = () => {
        overlay.remove();
        document.body.style.overflow = prevOverflow;
        document.removeEventListener("keydown", escHandler);
      };
      closeBtn.addEventListener("click", cleanup);
      overlay.addEventListener("click", (ev) => {
        if (ev.target === overlay) cleanup();
      });
      const fullIframe = document.createElement("iframe");
      fullIframe.srcdoc = iframe.srcdoc || iframe.getAttribute("srcdoc") || "";
      // 全屏帧沿用同一沙箱：不允许借「放大」绕过限制。
      // 注意 sandbox="" 必须原样保留（那是最严格档），不能因为「空值」回退到放宽策略。
      const inheritedSandbox = iframe.getAttribute("sandbox");
      fullIframe.setAttribute(
        "sandbox",
        inheritedSandbox === null ? HTML_DOC_SANDBOX : inheritedSandbox,
      );
      overlay.appendChild(fullIframe);
      overlay.appendChild(closeBtn);
      document.body.appendChild(overlay);
      document.body.style.overflow = "hidden";
      const escHandler = (ev) => {
        if (ev.key === "Escape") cleanup();
      };
      document.addEventListener("keydown", escHandler);
    });
    block.appendChild(btn);
  });
}

// ── Excalidraw JSON → Canvas 缩略图渲染 ────────────────────
function renderExcalidrawThumb(data, canvasId) {
  const canvas = document.getElementById(canvasId);
  if (!canvas || !data?.elements?.length) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;

  // 计算所有元素的 bbox
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const el of data.elements) {
    if (el.isDeleted) continue;
    let bx, by, bw, bh;
    if (el.type === "ellipse" || el.type === "diamond") {
      bx = el.x - el.width / 2; by = el.y - el.height / 2;
      bw = el.width; bh = el.height;
    } else if (el.points) {
      const xs = el.points.map(p => el.x + p[0]);
      const ys = el.points.map(p => el.y + p[1]);
      bx = Math.min(...xs); by = Math.min(...ys);
      bw = Math.max(...xs) - bx; bh = Math.max(...ys) - by;
    } else {
      bx = el.x; by = el.y; bw = el.width; bh = el.height;
    }
    minX = Math.min(minX, bx); minY = Math.min(minY, by);
    maxX = Math.max(maxX, bx + bw); maxY = Math.max(maxY, by + bh);
  }
  // 空画布兜底
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 400; maxY = 300; }
  const contentW = maxX - minX, contentH = maxY - minY;
  const pad = 20;
  const scale = Math.min((w - pad * 2) / (contentW || 1), (h - pad * 2) / (contentH || 1), 1.5);
  const offsetX = pad + (w - pad * 2 - contentW * scale) / 2 - minX * scale;
  const offsetY = pad + (h - pad * 2 - contentH * scale) / 2 - minY * scale;

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);

  for (const el of data.elements) {
    if (el.isDeleted) continue;
    ctx.save();
    ctx.lineWidth = el.strokeWidth || 2;
    ctx.strokeStyle = el.strokeColor || "#000000";
    ctx.fillStyle = el.backgroundColor && el.backgroundColor !== "transparent" ? el.backgroundColor : "transparent";
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    switch (el.type) {
      case "rectangle": {
        const r = el.roundness?.type === 3 ? 4 : 0;
        ctx.beginPath();
        ctx.roundRect(el.x, el.y, el.width, el.height, r);
        if (ctx.fillStyle !== "transparent") ctx.fill();
        ctx.stroke();
        break;
      }
      case "ellipse": {
        ctx.beginPath();
        ctx.ellipse(el.x, el.y, el.width / 2, el.height / 2, 0, 0, Math.PI * 2);
        if (ctx.fillStyle !== "transparent") ctx.fill();
        ctx.stroke();
        break;
      }
      case "diamond": {
        ctx.beginPath();
        ctx.moveTo(el.x, el.y - el.height / 2);
        ctx.lineTo(el.x + el.width / 2, el.y);
        ctx.lineTo(el.x, el.y + el.height / 2);
        ctx.lineTo(el.x - el.width / 2, el.y);
        ctx.closePath();
        if (ctx.fillStyle !== "transparent") ctx.fill();
        ctx.stroke();
        break;
      }
      case "line":
      case "arrow": {
        ctx.beginPath();
        const pts = el.points || [[0, 0], [el.width, el.height]];
        ctx.moveTo(el.x + pts[0][0], el.y + pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(el.x + pts[i][0], el.y + pts[i][1]);
        ctx.stroke();
        if (el.type === "arrow" && el.endArrowhead === "arrow" && pts.length >= 2) {
          const ex = el.x + pts[pts.length - 1][0], ey = el.y + pts[pts.length - 1][1];
          const sx = el.x + pts[pts.length - 2][0], sy = el.y + pts[pts.length - 2][1];
          const angle = Math.atan2(ey - sy, ex - sx);
          const sz = 12 / scale;
          ctx.fillStyle = el.strokeColor || "#000";
          ctx.beginPath();
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - sz * Math.cos(angle - Math.PI / 6), ey - sz * Math.sin(angle - Math.PI / 6));
          ctx.lineTo(ex - sz * Math.cos(angle + Math.PI / 6), ey - sz * Math.sin(angle + Math.PI / 6));
          ctx.closePath();
          ctx.fill();
        }
        break;
      }
      case "freedraw": {
        if (!el.points || el.points.length < 2) break;
        ctx.beginPath();
        for (let i = 0; i < el.points.length; i++) {
          const px = el.x + el.points[i][0], py = el.y + el.points[i][1];
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
        break;
      }
      case "text": {
        ctx.font = `${el.fontSize || 20}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.fillStyle = el.strokeColor || "#000";
        ctx.textBaseline = "top";
        ctx.fillText(el.text || "", el.x, el.y);
        break;
      }
    }
    ctx.restore();
  }
  ctx.restore();
}

// 降低全量替换 innerHTML 造成的视觉抖动：先微降不透明度，rAF 写回内容后恢复，
// 用淡入掩盖 DOM 重建瞬间，避免心流编辑被打断。
// 保留滚动位置：innerHTML 重建会重置 scrollTop，导致表格操作等增量编辑后预览跳至文档尾部。
let _previewSwapScheduled = false;
function swapPreviewHtml(html) {
  document.body.classList.remove("math-dense");
  const preview = els.preview;
  if (!preview) return;
  const savedScroll = preview.scrollTop;
  preview.style.opacity = "0.75";
  let finalHtml = html;
  try { if (typeof applySpellCheckHighlight === "function") finalHtml = applySpellCheckHighlight(html, state.currentContent); } catch (_) {}
  preview.innerHTML = finalHtml;
  preview.scrollTop = savedScroll;
  renderChartsInPreview(preview);
  renderMathInPreview(preview);
  // 后处理：把 Markdown 中的 JSON 代码块替换为树形视图
  processJsonCodeBlocks(preview);
  // 问题4: 编辑模式分屏预览的代码块也调用高亮
  highlightCodeBlocks(preview);
  if (_previewSwapScheduled) return;
  _previewSwapScheduled = true;
  requestAnimationFrame(() => {
    _previewSwapScheduled = false;
    if (els.preview) els.preview.style.opacity = "";
  });
}

function renderCurrentPreviewNow(content = state.currentContent) {
  if (!state.previewVisible || state.mode !== "edit") return;
  const nextContent = String(content || els.editor.value || state.currentContent || "");
  // HTML 文档：按网页渲染（内容指纹未变时内部直接复用，不重跑脚本）
  if (!state.currentIsMarkdown && canPreviewAsHtml()) {
    renderHtmlPreview(els.preview, nextContent);
    renderOutlineItems([]);
    els.preview.classList.remove("preview-pending");
    state.previewLastContent = nextContent;
    syncPreviewToEditor();
    return;
  }
  // JSON 文件：直接渲染树形视图，不走 Markdown 渲染
  if (!state.currentIsMarkdown && canPreviewAsJson()) {
    const jsonTree = renderJsonTree(nextContent);
    els.preview.replaceChildren();
    if (jsonTree) {
      els.preview.appendChild(jsonTree);
    } else {
      renderCodePreview(els.preview, nextContent, (state.currentPath || "").split(".").pop()?.toLowerCase() || "txt");
    }
    renderOutlineItems([]);
    els.preview.classList.remove("preview-pending");
    state.previewLastContent = nextContent;
    syncPreviewToEditor();
    return;
  }
  swapPreviewHtml(cachedRenderMarkdown(nextContent, { editTools: true }));
  syncPreviewSourceAnchors(nextContent);
  attachImageDeleteButtons();
  els.preview.classList.remove("preview-pending");
  state.previewLastContent = nextContent;
  syncPreviewToEditor();
}

async function renderCurrentPreviewAsync(content = state.currentContent, seq = ++state.previewRenderSeq) {
  if (!state.previewVisible || state.mode !== "edit") return;
  content = String(content || els.editor.value || state.currentContent || "");
  if (state.previewLastContent === content) {
    els.preview.classList.remove("preview-pending");
    syncPreviewToEditor();
    return;
  }
  // HTML 内容：渲染为沙箱 iframe（不走 Markdown 渲染）
  if (!state.currentIsMarkdown && canPreviewAsHtml()) {
    renderHtmlPreview(els.preview, content);
    renderOutlineItems([]);
    els.preview.classList.remove("preview-pending");
    state.previewLastContent = content;
    syncPreviewToEditor();
    return;
  }
  // JSON 内容：渲染为 bejson 风格树形视图
  if (!state.currentIsMarkdown && canPreviewAsJson()) {
    const jsonTree = renderJsonTree(content);
    if (jsonTree) {
      els.preview.replaceChildren();
      els.preview.appendChild(jsonTree);
      renderOutlineItems([]);
      els.preview.classList.remove("preview-pending");
      state.previewLastContent = content;
      syncPreviewToEditor();
      return;
    }
    // JSON 解析失败：降级到代码高亮
    els.preview.replaceChildren();
    renderCodePreview(els.preview, content, (state.currentPath || "").split(".").pop()?.toLowerCase() || "txt");
    els.preview.classList.remove("preview-pending");
    state.previewLastContent = content;
    syncPreviewToEditor();
    return;
  }
  // Markdown 内容：渲染为 HTML
  try {
    const html = cachedRenderMarkdown(content, { editTools: true });
    if (seq !== state.previewRenderSeq || content !== state.currentContent) return;
    swapPreviewHtml(html);
    syncPreviewSourceAnchors(content);
    attachImageDeleteButtons();
  } catch (error) {
    console.error(error);
    if (seq !== state.previewRenderSeq || content !== state.currentContent) return;
    swapPreviewHtml(cachedRenderMarkdown(content, { editTools: true }));
    syncPreviewSourceAnchors(content);
    attachImageDeleteButtons();
  }
  els.preview.classList.remove("preview-pending");
  state.previewLastContent = content;
  syncPreviewToEditor();
}

let previewRafScheduled = false;
function queuePreviewRender(content, seq) {
  state.previewPending = { content, seq };
  if (previewRafScheduled) return;
  previewRafScheduled = true;
  requestAnimationFrame(() => {
    previewRafScheduled = false;
    const pending = state.previewPending;
    state.previewPending = null;
    if (!pending) return;
    renderCurrentPreviewAsync(pending.content, pending.seq);
  });
}

function schedulePreviewUpdate({ immediate = false, forceContent = state.currentContent } = {}) {
  clearTimeout(state.previewTimer);
  if (!state.previewVisible || state.mode !== "edit") return;
  const content = String(forceContent || els.editor.value || state.currentContent || "");
  const length = content.length;
  const wait = immediate ? 0 : state.largeDocument ? LARGE_PREVIEW_DELAY : length > 500000 ? 420 : length > 100000 ? 240 : 120;
  const nextSeq = ++state.previewRenderSeq;
  els.preview.classList.toggle("preview-pending", state.previewLastContent !== content);
  if (wait === 0) {
    queuePreviewRender(content, nextSeq);
  } else {
    state.previewTimer = setTimeout(() => {
      queuePreviewRender(content, nextSeq);
    }, wait);
  }
  scheduleEditorOutlineUpdate(content);
}

/**
 * 在编辑器源码里找到并替换指定内容的围栏代码块。
 * @param {string} lang 代码块语言（如 "excalidraw"）
 * @param {string} oldContent 要匹配替换的代码块内容（不含围栏标记）
 * @param {string} newBlock 新的完整围栏代码块（含前后 ``` 标记和换行）
 */
function replaceFencedBlockInEditor(lang, oldContent, newBlock) {
  const source = els.editor.value || "";
  // 匹配 ```lang ... ``` 代码块，内容精确匹配 oldContent
  const escaped = oldContent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\r?\n/g, "\\r?\\n");
  const re = new RegExp(`\\n?\\\`\\\`\\\`${lang}\\r?\\n${escaped}\\r?\\n\\\`\\\`\\\`\\n?`, "m");
  const match = re.exec(source);
  if (!match) {
    showToast("未在编辑器中找到对应的 Excalidraw 代码块，请手动粘贴");
    return;
  }
  const newValue = source.slice(0, match.index) + newBlock + source.slice(match.index + match[0].length);
  try {
    const view = els.editor.view;
    if (view && view.dispatch) {
      view.dispatch({
        changes: { from: match.index, to: match.index + match[0].length, insert: newBlock },
        scrollIntoView: true,
      });
      els.editor.value = newValue;
    } else {
      els.editor.value = newValue;
    }
  } catch (_) {
    els.editor.value = newValue;
  }
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
  schedulePreviewUpdate({ immediate: true });
}

function setPreviewVisible(visible, { automatic = false } = {}) {
  // 非 Markdown 文档不支持预览，避免按 Markdown 语法解析引起卡顿或错位
  // 例外：JSON（树形视图）与 HTML（沙箱网页）有各自的渲染分支
  if (visible && state.currentPath && !state.currentIsMarkdown && !canPreviewAsJson() && !canPreviewAsHtml()) {
    visible = false;
    state.previewAutoHidden = true;
  }
  state.previewVisible = Boolean(visible);
  if (!automatic) state.previewAutoHidden = false;
  else state.previewAutoHidden = !state.previewVisible;
  // 切换预览栏会重排 grid 列宽，记录编辑器视口并在布局稳定后恢复，避免编辑位置跳动。
  const keepViewport = state.mode === "edit" && !state.editorHidden;
  const savedScroll = keepViewport ? els.editor.scrollTop : null;
  const savedSel = keepViewport ? [els.editor.selectionStart, els.editor.selectionEnd] : null;
  els.editorBody.classList.toggle("preview-hidden", !state.previewVisible);
  els.editorPanel.classList.toggle("preview-hidden", !state.previewVisible);
  els.previewToggleBtn.textContent = state.previewVisible
    ? "\u9690\u85cf\u9884\u89c8"
    : state.largeDocument ? "\u663e\u793a\u9884\u89c8\uff08\u5927\u6587\u6863\uff09" : ((!state.currentIsMarkdown && !canPreviewAsHtml()) ? "\u9884\u89c8\u4e0d\u53ef\u7528" : "\u663e\u793a\u9884\u89c8");
  els.previewToggleBtn.setAttribute("aria-pressed", String(state.previewVisible));
  els.previewToggleBtn.disabled = !state.currentIsMarkdown && !canPreviewAsJson() && !canPreviewAsHtml() && !!state.currentPath;
  if (state.previewVisible) {
    if (state.largeDocument) schedulePreviewUpdate();
    else requestAnimationFrame(() => schedulePreviewUpdate({ immediate: true }));
  } else {
    clearTimeout(state.previewTimer);
    els.preview.classList.remove("preview-pending");
  }
  // 切换预览可见性后重算 grid 列宽，避免编辑栏未占满或右侧留白。
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
      if (keepViewport) {
        try { if (savedScroll !== null) els.editor.scrollTop = savedScroll; } catch (_) {}
        if (savedSel) { try { els.editor.setSelectionRange(savedSel[0], savedSel[1]); } catch (_) {} }
        els.editor.view?.requestMeasure?.();
      }
    });
  });
}

function setEditorVisible(visible) {
  // ▸ 两个方向（显示/隐藏）切换前都按「比例」保存预览栏 & 大纲栏的滚动位置。
  //   比例 0..1 与容器宽度/高度无直接关联，切换 editor-hidden 导致 scrollHeight
  //   变化时仍然能映射到正确的相对位置，不会出现"向上偏移"抖动。
  const previewRatio = (() => {
    if (!state.previewVisible || !els.preview) return null;
    const max = Math.max(0, els.preview.scrollHeight - els.preview.clientHeight);
    return max <= 0 ? 0 : clamp(els.preview.scrollTop / max, 0, 1);
  })();
  const outlineRatio = (() => {
    if (!els.editorOutline) return null;
    const max = Math.max(0, els.editorOutline.scrollHeight - els.editorOutline.clientHeight);
    return max <= 0 ? 0 : clamp(els.editorOutline.scrollTop / max, 0, 1);
  })();

  state.editorHidden = !visible;
  els.editorPanel.classList.toggle("editor-hidden", state.editorHidden);
  els.editorHideBtn.textContent = state.editorHidden ? "显示编辑器" : "隐藏编辑器";
  els.editorHideBtn.setAttribute("aria-pressed", String(state.editorHidden));

  // ▸ 不区分方向：显示/隐藏 两种切换都会改变布局宽度，都需要等布局稳定后恢复。
  //   三帧 requestAnimationFrame：保证 CSS 过渡（若有）+ 浏览器 reflow/relayout 完全完成，
  //   避免"看起来稳定了但 scrollHeight 还在变化"导致恢复值不准。
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
        if (els.editor?.view?.requestMeasure) els.editor.view.requestMeasure();
        try {
          if (state.previewVisible && previewRatio != null && els.preview) {
            const max = Math.max(0, els.preview.scrollHeight - els.preview.clientHeight);
            els.preview.scrollTop = Math.round(max * previewRatio);
            state.syncPreviewScroll.ratio = max > 0 ? clamp(els.preview.scrollTop / max, 0, 1) : 0;
          }
          if (outlineRatio != null && els.editorOutline) {
            const max = Math.max(0, els.editorOutline.scrollHeight - els.editorOutline.clientHeight);
            els.editorOutline.scrollTop = Math.round(max * outlineRatio);
          }
        } catch (_) {}
      });
    });
  });
}

// 低 GPU 模式：移除所有 backdrop-filter 和大范围 box-shadow，节省 GPU 合成层
// v2.3.12 起同时切换 WebView2 MemoryUsageTargetLevel（LOW/NORMAL）：
// 运行时会削减解码图片缓存、光栅 tile 缓存与 GPU 纹理缓存——这是真正
// 能看到显存/内存下降的杠杆（CSS 削减只作用于合成层本身）。
function setLowGpuMode(enabled) {
  state.lowGpuMode = Boolean(enabled);
  document.body.classList.toggle("low-gpu-mode", state.lowGpuMode);
  if (els.lowGpuToggle) els.lowGpuToggle.checked = state.lowGpuMode;
  try {
    localStorage.setItem("lowGpuMode", String(state.lowGpuMode));
  } catch (_) {}
  // 同步到 WebView2 运行时（桌面端）；云端页无 /api 后端，静默失败
  try {
    fetchOrInvoke("POST", "/api/memory/target", { low: state.lowGpuMode }).catch(() => {});
  } catch (_) {}
  // 强制重排以应用新样式
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (state.mode === "view" && state.currentContent) {
        void renderReaderContent(state.currentContent);
      }
    });
  });
}

function setImmersiveEditing(enabled) {
  if (enabled && !state.currentPath) return showToast("请先打开一篇文档");
  const wasImmersive = state.immersive;
  state.immersive = Boolean(enabled);
  state.lightweight = state.immersive;
  els.appShell.classList.toggle("immersive", state.immersive);
  document.body.classList.toggle("immersive-editing", state.immersive);
  document.body.classList.toggle("lightweight-editor", state.lightweight);
  els.focusModeBtn.textContent = state.immersive ? "退出沉浸" : "⚡ 沉浸";
  els.focusModeBtn.setAttribute("aria-pressed", String(state.immersive));
  if (state.immersive) {
    if (!wasImmersive) {
      state.previewBeforeImmersive = state.previewVisible;
      state.outlineBeforeImmersive = state.editorOutlineVisible;
    }
    if (state.mode !== "edit") setMode("edit");
    setEditorOutlineVisible(false, { persist: false });
    setPreviewVisible(false);
    // 轻量模式：终止 Markdown Worker，清除待渲染队列，释放内存
    if (state.markdownWorker) {
      state.markdownWorkerPending.forEach((p) => p.reject(new Error("轻量模式终止")));
      state.markdownWorkerPending.clear();
      state.markdownWorker.terminate();
      state.markdownWorker = null;
      state.markdownWorkerFailed = false;
      state.markdownWorkerFailedUntil = 0;
    }
    if (state.previewTimer) {
      clearTimeout(state.previewTimer);
      state.previewTimer = 0;
    }
    // 开启所见即所得渲染：光标所在块保持源码，其余块渲染为最终效果。
    // 仅对 Markdown 语义有效：html / 代码 / JSON 文档仍可进入沉浸（界面照旧精简），
    // 但不启用块级渲染 —— 否则会把源码按 Markdown 语义误解析，反而看不清原文。
    try { els.editor.setWysiwygEnabled?.(state.immersive && state.currentIsMarkdown); } catch (_) {}
    requestAnimationFrame(() => els.editor.focus());
  } else if (wasImmersive) {
    // 退出沉浸：先关掉所见即所得渲染，再恢复完整功能。
    try { els.editor.setWysiwygEnabled?.(false); } catch (_) {}
    setEditorOutlineVisible(true);
    setPreviewVisible(true);
    // 重建 Markdown Worker 并刷新预览
    if (state.currentPath && state.currentIsMarkdown) {
      ensureMarkdownWorker();
      requestAnimationFrame(() => schedulePreviewUpdate({ immediate: true }));
    }
    requestAnimationFrame(() => els.editor.focus());
  }
}

async function saveCurrentDoc({ refreshTree = false, keepEditorState = true, renderAfterSave = true, origin = undefined } = {}) {
  if (!state.currentPath) return false;
  const content = els.editor.value;
  if (!refreshTree && content === state.lastSavedContent) return true;
  
  const selectionStart = keepEditorState ? els.editor.selectionStart : 0;
  const selectionEnd = keepEditorState ? els.editor.selectionEnd : 0;
  const scrollTop = keepEditorState ? els.editor.scrollTop : 0;
  
  const seq = ++state.saveSeq;
  setSaveStatus("\u4fdd\u5b58\u4e2d", true);
  try {
    // 保留文件当前编码落盘：打开时识别出的真实编码（gb18030/big5/utf-8-bom 等）原样带回，
    // 否则后端默认按 UTF-8 写盘，GBK 等老文件一保存就被静默转码。
    // utf-8 / utf-8-lossy / 空不传（后端默认 UTF-8；lossy 是解码失败的兜底形态，重编码无意义）。
    // 编码识别与重编码使用同一套编解码器（decode_bytes_smart ↔ encode_text_for），同编解码往返无损。
    const preserveEncoding = state.currentEncoding && !/^(utf-8|utf-8-lossy)?$/i.test(state.currentEncoding)
      ? state.currentEncoding
      : undefined;
    const result = await api.post("/api/save", { path: state.currentPath, content, baseHash: state.currentVersion || "", origin, encoding: preserveEncoding });
    // currentVersion 更新必须在 seq 检查之后：连续保存时旧请求晚返回会用旧 hash 覆盖新 hash，
    // 导致后续保存的 baseHash 不对，可能引发冲突或覆盖他人修改。
    if (seq !== state.saveSeq) return true;
    // Issue 2: 冲突响应——外部编辑器（如 Notepad）修改了同一文件，磁盘 hash 与 baseHash 不一致
    if (result && result.conflict) {
      const choice = await customConfirm(
        "文件已被外部编辑器修改。保存将覆盖外部修改的内容。\n\n选择「确定」= 用当前编辑器内容覆盖磁盘文件\n选择「取消」= 放弃保存并重新加载磁盘文件（外部修改优先）",
        { title: "保存冲突", confirmText: "覆盖保存", cancelText: "重新加载", danger: true }
      );
      if (choice) {
        // 强制保存：不带 baseHash 跳过冲突检测
        const forceResult = await api.post("/api/save", { path: state.currentPath, content, baseHash: "", origin });
        if (seq !== state.saveSeq) return true;
        if (forceResult && typeof forceResult.contentSha256 === "string" && forceResult.contentSha256) {
          state.currentVersion = forceResult.contentSha256;
          _externalChangeNotified = false;
        }
      } else {
        // 用户选择重新加载：放弃当前编辑，从磁盘重新加载（带 force=1 绕过 cache）
        setSaveStatus("已重新加载", false);
        await openDoc(state.currentPath, { forceReload: true });
        return false;
      }
    } else if (!result || typeof result.contentSha256 !== "string" || !result.contentSha256) {
      // 服务端应返回 contentSha256 用于乐观锁；缺失时视为保存成功但跳过版本号更新，
      // 兼容旧服务端（仅返回 {ok, path}），同时记录警告便于排查
      console.warn("[文档异常] stage=保存-返回校验 服务端未返回 contentSha256，跳过版本号更新");
      // 保存成功但无 hash：不更新 currentVersion，下次保存 baseHash 为空字符串，
      // 仅乐观锁检查可能失效，不影响基本保存功能
    } else {
      state.currentVersion = result.contentSha256;
      // 后端返回实际落盘编码（规范化标签），同步到状态栏基准：保证下一次保存继续按同一编码落盘
      if (result.encoding) state.currentEncoding = result.encoding;
      // 保存成功后重置外部修改通知状态，下次轮询以新 hash 为基准
      _externalChangeNotified = false;
    }
  } catch (e) {
    const errorMessage = e?.response?.data?.error || e?.message || "保存失败";
    setSaveStatus("保存失败", false);
    showToast(errorMessage);
    return false;
  }
  const editorUnchanged = els.editor.value === content;
  const latestContent = els.editor.value;
  state.currentContent = editorUnchanged ? content : latestContent;
  updateLargeDocumentState(state.currentContent);
  state.lastSavedContent = content;
  clearDraft(state.currentPath);
  if (renderAfterSave && editorUnchanged && state.mode === "view") {
    await renderReaderContent(content);
  } else if (renderAfterSave && editorUnchanged && state.previewVisible) {
    schedulePreviewUpdate({ immediate: true, forceContent: content });
  } else if (editorUnchanged) {
    state.previewLastContent = "";
  }
  state.graphReady = false;
  setSaveStatus(refreshTree ? "\u5df2\u4fdd\u5b58" : "\u5df2\u81ea\u52a8\u4fdd\u5b58", false);
  if (refreshTree) {
    const path = state.currentPath;
    await bootstrap(true);
    // Refresh the tree metadata without reopening the document. Reopening
    // rebuilt the editor content and caused caret/scroll jumps after Ctrl+S.
    if (state.currentPath === path) syncTreeSelectionState();
  }
  
  if (keepEditorState && editorUnchanged) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        els.editor.focus();
        els.editor.setSelectionRange(selectionStart, selectionEnd);
        els.editor.scrollTop = scrollTop;
      });
    });
  }
  
  return true;
}

function clearAutoSaveTimers() {
  clearTimeout(state.autoSave.idleTimer);
  clearTimeout(state.autoSave.maxTimer);
  if (state.autoSave.idleCallback && typeof cancelIdleCallback === "function") {
    cancelIdleCallback(state.autoSave.idleCallback);
  }
  state.autoSave.idleTimer = 0;
  state.autoSave.maxTimer = 0;
  state.autoSave.idleCallback = 0;
}

function getAutoSaveDelays(content = els.editor.value || "") {
  const length = String(content || "").length;
  if (length > 500000) return { idle: 6500, max: 26000 };
  if (length > 120000) return { idle: 4800, max: 22000 };
  if (length > 40000) return { idle: 3600, max: 18000 };
  return { idle: 2600, max: 14000 };
}

function requestAutoSaveRun(timeout = 3000) {
  if (typeof requestIdleCallback === "function") {
    state.autoSave.idleCallback = requestIdleCallback(() => {
      state.autoSave.idleCallback = 0;
      void runAutoSave();
    }, { timeout });
    return;
  }
  void runAutoSave();
}

async function runAutoSave() {
  clearAutoSaveTimers();
  if (state.autoSave.composing || state.mode !== "edit" || !state.currentPath) return;
  if (state.autoSave.inFlight) {
    state.autoSave.pending = true;
    return;
  }
  if (els.editor.value === state.lastSavedContent) return;
  // 安全检查：如果编辑器内容包含的 frontmatter title/头部文本 与当前文档路径明显不匹配
  // （例如当前路径=湖南移动MC.md，但编辑器frontmatter title=青海移动MR622-CK），跳过保存。
  // 仅当编辑器内容与state.currentContent/草稿的SHA一致或用户确认手动编辑过才保存。
  const _safeEditorVal = String(els.editor.value || "");
  const _safeCurrent = String(state.currentContent || state.lastSavedContent || "");
  if (_safeCurrent && _safeCurrent.length > 16 && _safeEditorVal.length > 16) {
    const _shortCurr = _safeCurrent.slice(0, 64);
    const _shortEdit = _safeEditorVal.slice(0, 64);
    if (_shortCurr !== _shortEdit && els.editor.value.length === state.lastSavedContent.length) {
      // 长度相同但前64字节不同 — 很可能是编辑器错位未同步，拒绝保存
      console.warn("[runAutoSave] skipped: editor head mismatch vs currentContent (likely unsynced editor). state.currentPath=", state.currentPath);
      return;
    }
  }
  state.autoSave.inFlight = true;
  try {
    await saveCurrentDoc({ keepEditorState: false, renderAfterSave: false });
  } catch (error) {
    setSaveStatus("\u4fdd\u5b58\u5931\u8d25", true);
    console.error(error);
  } finally {
    state.autoSave.inFlight = false;
    if (state.autoSave.pending || els.editor.value !== state.lastSavedContent) {
      state.autoSave.pending = false;
      scheduleAutoSave();
    }
  }
}

function scheduleAutoSave() {
  clearTimeout(state.autoSave.idleTimer);
  if (state.autoSave.idleCallback && typeof cancelIdleCallback === "function") {
    cancelIdleCallback(state.autoSave.idleCallback);
    state.autoSave.idleCallback = 0;
  }
  const { idle, max } = getAutoSaveDelays(els.editor.value);
  state.autoSave.idleTimer = setTimeout(() => requestAutoSaveRun(2800), idle);
  if (!state.autoSave.maxTimer) state.autoSave.maxTimer = setTimeout(() => requestAutoSaveRun(1200), max);
}

// 文档数据安全异常统一处理：记录上下文 + 提示用户，禁止静默吞掉
function logDocError(stage, error, docPath) {
  const path = docPath || state.currentPath || "(unknown)";
  const msg = error?.message || String(error);
  console.error(`[文档异常] stage=${stage} path=${path}`, error);
  showToast(`文档处理异常（${stage}）：${msg}`);
}

// 草稿保存：将未保存的编辑内容暂存到 localStorage，防止意外关闭丢失
let draftSaveTimer = 0;
function saveDraft() {
  if (!state.currentPath || state.mode !== "edit") return;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    try {
      const content = els.editor.value;
      if (content !== state.lastSavedContent) {
        localStorage.setItem("draft:" + state.currentPath, content);
      } else {
        localStorage.removeItem("draft:" + state.currentPath);
      }
      // Issue 1: 同时保存编辑位置
      saveDraftState(state.currentPath);
    } catch (e) {
      // 草稿保存失败（如 localStorage 满）：必须提示用户，否则编辑内容可能在崩溃时丢失
      logDocError("草稿保存", e);
    }
  }, 800);
}

// 同步保存草稿（无防抖）：用于切换文档前立即持久化旧文档编辑，
// 避免 800ms 防抖窗口内切换导致旧文档未保存内容丢失。
function saveDraftNow() {
  clearTimeout(draftSaveTimer);
  if (!state.currentPath || state.mode !== "edit") return;
  try {
    const content = els.editor.value;
    if (content !== state.lastSavedContent) {
      localStorage.setItem("draft:" + state.currentPath, content);
    } else {
      localStorage.removeItem("draft:" + state.currentPath);
    }
    // Issue 1: 同时保存编辑位置（光标+滚动），切换回来时可恢复
    saveDraftState(state.currentPath);
  } catch (e) {
    logDocError("切换前草稿保存", e);
  }
}

function restoreDraft(docPath) {
  try {
    const draft = localStorage.getItem("draft:" + docPath);
    if (draft != null) return draft;
  } catch (e) {
    // 草稿读取失败：不阻断打开流程，但必须提示用户草稿可能存在但无法恢复
    logDocError("草稿恢复", e, docPath);
  }
  return null;
}

function clearDraft(docPath) {
  try { localStorage.removeItem("draft:" + docPath); }
  catch (e) { logDocError("草稿清理", e, docPath); }
  clearDraftState(docPath);
}

// === Issue 1: 保留编辑位置（光标 + 滚动）===
// 切换文档时将当前编辑位置保存到 localStorage，切回来时恢复，避免每次切换都从头开始。
// 独立 key draftState: 与 draft: 内容草稿分开，互不干扰。
function saveDraftState(docPath) {
  if (!docPath) return;
  try {
    const st = {
      s: els.editor.selectionStart ?? 0,  // cursor start
      e: els.editor.selectionEnd ?? 0,    // cursor end
      et: els.editor.scrollTop ?? 0,       // editor scroll
      rt: els.markdownView?.scrollTop ?? 0, // reader scroll
      ts: Date.now(),
    };
    localStorage.setItem("draftState:" + docPath, JSON.stringify(st));
  } catch (_) { /* localStorage 满 or editor 不可用，忽略 */ }
}

function restoreDraftState(docPath) {
  try {
    const raw = localStorage.getItem("draftState:" + docPath);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return null;
}

function clearDraftState(docPath) {
  try { localStorage.removeItem("draftState:" + docPath); }
  catch (_) {}
}

// === 问题2: 外部保存新文件到工作区目录后，软件内文件树自动刷新 ===
// 后端无文件系统监听（notify/watcher），只有 bootstrap(refresh=true) 触发 /api/tree?refresh=1
// → refresh_cache() 全量扫描。前端策略：页面恢复可见 + 窗口聚焦时节流刷新（距上次 >15s），
// 加 60s 低频定时兜底，覆盖用户长时间停留时的外部变更。
let _treeRefreshLastTs = 0;
let _treeRefreshInFlight = false;
let _treeRefreshInterval = 0;

async function refreshTreeThrottled(reason = "") {
  const now = Date.now();
  if (_treeRefreshInFlight) return;
  if (now - _treeRefreshLastTs < 15000) return;  // 节流 15s
  _treeRefreshInFlight = true;
  _treeRefreshLastTs = now;
  try {
    await bootstrap(true);  // refresh=true → /api/tree?refresh=1 → 后端 refresh_cache()
    // 刷新后若当前打开的文档仍存在于新树中，保持选中态；bootstrap 内部已处理 syncTreeSelectionState
  } catch (e) {
    console.warn("[refreshTreeThrottled] reason=" + reason, e);
  } finally {
    _treeRefreshInFlight = false;
  }
}

function startTreeRefreshInterval() {
  if (_treeRefreshInterval) return;
  _treeRefreshInterval = setInterval(() => {
    if (document.hidden) return;  // 页面隐藏时不刷新，避免无谓 IO
    refreshTreeThrottled("interval-60s");
  }, 60000);
}

function stopTreeRefreshInterval() {
  if (_treeRefreshInterval) {
    clearInterval(_treeRefreshInterval);
    _treeRefreshInterval = 0;
  }
}

// === Issue 2: 外部修改检测——每 5s 轮询当前文档磁盘 hash，与加载时 hash 不同则提示用户 ===
let _externalCheckTimer = 0;
let _externalChangeNotified = false;  // 防止同一外部修改反复 Toast

function clearExternalCheck() {
  clearTimeout(_externalCheckTimer);
  _externalCheckTimer = 0;
  _externalChangeNotified = false;
}

function scheduleExternalCheck() {
  clearTimeout(_externalCheckTimer);
  if (!state.currentPath) return;
  _externalCheckTimer = setTimeout(async () => {
    if (!state.currentPath) return;
    // 用户正在保存中（inFlight）或正在编辑有草稿时不轮询（避免与自动保存冲突检测打架）
    if (state.autoSave?.inFlight) { scheduleExternalCheck(); return; }
    try {
      const result = await api.get(`/api/doc-check?path=${encodeURIComponent(state.currentPath)}`);
      if (!result || !result.sha256) { scheduleExternalCheck(); return; }
      // 打开时的 contentSha256 = state.currentVersion；若磁盘 hash 不同 = 外部已修改
      if (state.currentVersion && result.sha256 !== state.currentVersion && !_externalChangeNotified) {
        _externalChangeNotified = true;
        showToast({
          message: "文件已被外部编辑器修改，点击「重新加载」加载最新内容",
          title: "外部修改",
          kind: "warn",
          duration: 12000,
          canClose: true,
          actions: [
            {
              label: "重新加载",
              primary: true,
              onClick: () => {
                // 重新加载文档（丢弃当前编辑内容，外部修改优先）
                // 但如果用户有未保存草稿，提示一下
                // 注意：必须带 forceReload=true 绕过后端 cache，否则 openDoc 命中内存 cache 返回旧 content，
                // 用户点「重新加载」看不到磁盘上外部编辑器刚修改的内容
                const hasDraft = els.editor.value !== state.lastSavedContent;
                if (hasDraft) {
                  // 不直接 reload，提示用户先保存或放弃
                  customConfirm("当前有未保存的编辑内容，重新加载将丢失这些内容。是否继续？", { title: "确认重新加载", danger: true })
                    .then((ok) => { if (ok) openDoc(state.currentPath, { forceReload: true }); });
                } else {
                  openDoc(state.currentPath, { forceReload: true });
                }
                return false; // 保持 toast 不自动关闭
              },
              dismissAfter: 200,
            },
            {
              label: "忽略",
              onClick: () => { _externalChangeNotified = true; return false; },
              dismissAfter: 200,
            },
          ],
        });
      } else if (state.currentVersion && result.sha256 === state.currentVersion) {
        // 文件恢复一致（如外部编辑器保存后又撤销），重置通知状态
        _externalChangeNotified = false;
      }
    } catch (_) { /* 轮询失败静默，下次再试 */ }
    scheduleExternalCheck();
  }, 5000);
}

async function normalizeAllToMarkdown() {
  els.normalizeProgress.classList.remove("hidden");
  els.normalizeStatus.textContent = "\u6b63\u5728\u626b\u63cf docs \u76ee\u5f55...";
  els.normalizeMdBtn.disabled = true;
  try {
    const result = await api.post("/api/normalize-md", {});
    await bootstrap(true);
    state.graphReady = false;
    els.normalizeStatus.textContent = result.changed
      ? `\u5df2\u5904\u7406 ${result.changed} \u4e2a\u6587\u4ef6`
      : "\u6ca1\u6709\u9700\u8981\u8f6c\u6362\u7684\u6587\u4ef6";
  } catch (error) {
    els.normalizeStatus.textContent = error.message || "\u5904\u7406\u5931\u8d25";
  } finally {
    els.normalizeProgress.classList.add("hidden");
    els.normalizeMdBtn.disabled = false;
  }
}

function closeSemanticTagsModal() {
  els.semanticTagsModal.classList.add("hidden");
  state.semanticTagPreview = null;
}

async function previewSemanticTags() {
  els.semanticTagsPreview.textContent = "正在分析全库语义，请稍候...";
  els.applySemanticTagsBtn.disabled = true;
  try {
    const result = await api.post("/api/semantic-tags", {
      maxTags: Number(els.semanticTagsMax.value || 3),
      apply: false,
    });
    state.semanticTagPreview = result;
    if (!result.changed) {
      els.semanticTagsPreview.textContent = `已检查 ${result.total || 0} 篇文档，没有发现高置信度的新标签。`;
      return;
    }
    const rows = (result.changes || []).map((item) => `<div class="tag-preview-row"><span class="tag-preview-name">${escapeHtml(item.title || item.path)}</span><span class="tag-preview-tags">${escapeHtml((item.before || []).join(" · ") || "无")} → ${escapeHtml((item.after || []).join(" · "))}</span></div>`).join("");
    els.semanticTagsPreview.innerHTML = `<strong>将为 ${result.changed} / ${result.total} 篇文档更新标签</strong>${rows}${result.changed > 60 ? `<div class="muted">其余 ${result.changed - 60} 篇将在应用时一并处理。</div>` : ""}`;
    els.applySemanticTagsBtn.disabled = false;
  } catch (error) {
    els.semanticTagsPreview.textContent = error.message || "语义分析失败";
  }
}

function openSemanticTagsModal() {
  els.semanticTagsModal.classList.remove("hidden");
  previewSemanticTags();
}

async function applySemanticTags() {
  if (!state.semanticTagPreview?.changed) return;
  els.applySemanticTagsBtn.disabled = true;
  els.semanticTagsPreview.textContent = "正在写入标签...";
  try {
    const result = await api.post("/api/semantic-tags", {
      maxTags: Number(els.semanticTagsMax.value || 3),
      apply: true,
    });
    closeSemanticTagsModal();
    els.semanticTagsStatus.textContent = `已为 ${result.applied || 0} 篇文档适配标签`;
    state.graphReady = false;
    await bootstrap(true);
    showToast(`智能标签已应用：${result.applied || 0} 篇文档`);
  } catch (error) {
    els.semanticTagsPreview.textContent = error.message || "标签应用失败";
    els.applySemanticTagsBtn.disabled = false;
  }
}

// escapeHtml 已从 path-utils.js 导入，此处不再重复定义
// 在文本中按 token 命中位置包裹 <mark>（先 escape 再高亮，安全）
function highlightTokens(text, tokens) {
  const safe = escapeHtml(text);
  if (!tokens || !tokens.length) return safe;
  // 按 token 长度降序，避免短 token 先匹配破坏长 token
  const sorted = [...new Set(tokens)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!sorted.length) return safe;
  const escaped = sorted.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  try {
    const re = new RegExp(`(${escaped.join("|")})`, "gi");
    return safe.replace(re, '<mark class="search-hit">$1</mark>');
  } catch {
    return safe;
  }
}

// 渲染单条搜索结果为 DOM 节点
function renderSearchItem(item, query) {
  const fileByPath = state.flatFilesByPath;
  const file = fileByPath.get(item.path) || item;
  const button = document.createElement("button");
  button.className = "search-item";
  button.dataset.path = item.path;
  button.dataset.query = query;
  const title = document.createElement("strong");
  title.innerHTML = highlightTokens(displayName(file), item.matchedTokens);
  const snippet = document.createElement("span");
  const snippetText = item.snippet || displayRelativePath(item.path);
  snippet.innerHTML = highlightTokens(snippetText, item.matchedTokens);
  button.append(title, snippet);
  return button;
}

async function runSearch() {
  const seq = ++state.searchSeq;
  const query = els.searchInput.value.trim();
  els.searchResults.classList.toggle("hidden", !query);
  hideSearchHistory();
  if (!query) {
    els.searchResults.innerHTML = "";
    state.searchTotal = 0;
    state.searchOffset = 0;
    return;
  }
  state.searchOffset = 0;
  state.searchLastQuery = query;
  const limit = state.searchLimit;
  const res = await api.get(`/api/search?q=${encodeURIComponent(query)}&offset=0&limit=${limit}`);
  if (seq !== state.searchSeq) return;
  const results = res.results || [];
  state.searchTotal = res.total || results.length;
  const fragment = document.createDocumentFragment();
  if (results.length) {
    for (const item of results) fragment.appendChild(renderSearchItem(item, query));
    if (state.searchTotal > results.length) {
      const more = document.createElement("button");
      more.className = "search-item search-load-more";
      more.type = "button";
      const title = document.createElement("strong");
      title.textContent = `加载更多（已显示 ${results.length} / ${state.searchTotal}）`;
      more.appendChild(title);
      more.addEventListener("click", loadMoreSearch);
      fragment.appendChild(more);
    }
  } else {
    const empty = document.createElement("div");
    empty.className = "search-item";
    const title = document.createElement("strong");
    title.textContent = text.emptyResult;
    const detail = document.createElement("span");
    detail.textContent = text.retryKeyword;
    empty.append(title, detail);
    fragment.appendChild(empty);
  }
  els.searchResults.replaceChildren(fragment);
}

async function loadMoreSearch() {
  const query = state.searchLastQuery;
  if (!query) return;
  const seq = state.searchSeq;
  const offset = state.searchOffset + state.searchLimit;
  const limit = state.searchLimit;
  const res = await api.get(`/api/search?q=${encodeURIComponent(query)}&offset=${offset}&limit=${limit}`);
  if (seq !== state.searchSeq) return;
  const results = res.results || [];
  if (!results.length) return;
  state.searchOffset = offset;
  // 移除旧的「加载更多」按钮
  const oldMore = els.searchResults.querySelector(".search-load-more");
  if (oldMore) oldMore.remove();
  const fragment = document.createDocumentFragment();
  for (const item of results) fragment.appendChild(renderSearchItem(item, query));
  const shown = state.searchOffset + results.length;
  if (state.searchTotal > shown) {
    const more = document.createElement("button");
    more.className = "search-item search-load-more";
    more.type = "button";
    const title = document.createElement("strong");
    title.textContent = `加载更多（已显示 ${shown} / ${state.searchTotal}）`;
    more.appendChild(title);
    more.addEventListener("click", loadMoreSearch);
    fragment.appendChild(more);
  }
  els.searchResults.appendChild(fragment);
}

// ── 搜索历史 ──────────────────────────────────────────────
function loadSearchHistory() {
  try {
    state.searchHistory = JSON.parse(localStorage.getItem("searchHistory") || "[]");
  } catch {
    state.searchHistory = [];
  }
}

function pushSearchHistory(query) {
  const q = String(query || "").trim();
  if (!q) return;
  const arr = state.searchHistory.filter((x) => x !== q);
  arr.unshift(q);
  state.searchHistory = arr.slice(0, 20);
  try { localStorage.setItem("searchHistory", JSON.stringify(state.searchHistory)); } catch {}
}

function showSearchHistory() {
  const dropdown = els.searchHistoryDropdown;
  if (!dropdown) return;
  if (!state.searchHistory.length || els.searchInput.value.trim()) {
    dropdown.classList.add("hidden");
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const term of state.searchHistory.slice(0, 10)) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "search-history-item";
    item.textContent = term;
    item.addEventListener("click", () => {
      els.searchInput.value = term;
      hideSearchHistory();
      runSearch();
    });
    fragment.appendChild(item);
  }
  if (state.searchHistory.length) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "search-history-clear";
    clear.textContent = "清空历史";
    clear.addEventListener("click", () => {
      state.searchHistory = [];
      try { localStorage.removeItem("searchHistory"); } catch {}
      hideSearchHistory();
    });
    fragment.appendChild(clear);
  }
  dropdown.replaceChildren(fragment);
  dropdown.classList.remove("hidden");
}

function hideSearchHistory() {
  if (els.searchHistoryDropdown) els.searchHistoryDropdown.classList.add("hidden");
}

function currentParent() {
  if (state.selectedFolder) return state.selectedFolder;
  if (!state.currentPath || !state.currentPath.includes("/")) return "";
  const parts = state.currentPath.split("/");
  return parts.slice(0, -1).join("/");
}

function openCreateModal(mode) {
  state.createMode = mode;
  state.createSubmitting = false;
  els.createTitle.textContent = mode === "folder" ? text.newFolder : text.newDoc;
  els.createName.value = "";

  const visible = state.workspaces.filter((ws) => ws.visible).slice(0, 2);
  const parent = currentParent();
  const active = state.activeWorkspaceId && visible.find((ws) => ws.id === state.activeWorkspaceId);
  const targetWorkspaceId = active
    ? active.id
    : (parent
      ? (splitWorkspaceRef(parent).id || state.defaultWorkspaceId)
      : state.defaultWorkspaceId);
  const defaultName = visible.find((ws) => ws.id === targetWorkspaceId)?.name
    || visible[0]?.name
    || "默认 docs";

  if (visible.length <= 1) {
    els.createSummary.textContent = parent
      ? `保存到 ${defaultName} / ${parent.replace(/^.*?:/, "") || "根目录"}`
      : `保存到 ${defaultName} 根目录`;
    els.createWorkspaceRow.classList.add("hidden");
  } else {
    els.createSummary.textContent = parent ? "在以下工作路径创建" : "选择创建位置";
    els.createWorkspaceRow.classList.remove("hidden");
    els.createWorkspaceChoices.innerHTML = visible
      .map((ws) => `<button type="button" data-id="${escapeHtml(ws.id)}" class="${ws.id === targetWorkspaceId ? "active" : ""}">${escapeHtml(compactName(ws.name, 26))}</button>`)
      .join("");
    els.createWorkspaceChoices.dataset.selected = targetWorkspaceId;
    els.createWorkspaceChoices.querySelectorAll("button").forEach((button) => {
      button.addEventListener("click", () => {
        els.createWorkspaceChoices.querySelectorAll("button").forEach((item) => item.classList.remove("active"));
        button.classList.add("active");
        els.createWorkspaceChoices.dataset.selected = button.dataset.id;
      });
    });
  }

  els.createModal.classList.remove("hidden");
  els.createName.focus();
}

function closeCreateModal() {
  els.createModal.classList.add("hidden");
}

async function submitCreate(event) {
  event.preventDefault();
  const name = els.createName.value.trim();
  if (!name) return;

  // 防止重复提交
  if (state.createSubmitting) return;
  state.createSubmitting = true;

  const visible = state.workspaces.filter((ws) => ws.visible).slice(0, 2);
  let parent = currentParent();

  // 如果没有选中文件夹，但有 activeWorkspaceId，则使用 activeWorkspaceId 作为根路径
  if (!parent && state.activeWorkspaceId && visible.find((ws) => ws.id === state.activeWorkspaceId)) {
    parent = `${state.activeWorkspaceId}:`;
  }

  // 如果仍然没有 parent，使用默认工作区或下拉选择的工作区
  if (!parent) {
    const selectedWorkspaceId = visible.length > 1 ? els.createWorkspaceChoices.dataset.selected : state.defaultWorkspaceId;
    parent = `${selectedWorkspaceId || state.defaultWorkspaceId}:`;
  }

  try {
    const isFolder = state.createMode === "folder";
    const endpoint = isFolder ? "/api/create-folder" : "/api/create-doc";
    const created = await api.post(endpoint, { parent, name });
    await bootstrap(true);
    // 立即关闭新建弹窗，避免 openDoc/setMode 耗时或抛错导致弹窗残留
    closeCreateModal();
    if (!isFolder && created.path) {
      await openDoc(created.path);
      if (state.mode !== "edit") setMode("edit");
      requestAnimationFrame(() => {
        els.editor.focus?.();
        try {
          const len = els.editor.value?.length || 0;
          els.editor.setSelectionRange?.(len, len);
        } catch (_) {}
      });
      showToast("新建文档成功，已进入编辑模式");
      return;
    }
    if (isFolder && created.path) {
      state.selectedFolder = created.path;
      state.folderExplicit = true;
      state.expandedFolders.add(created.path);
      renderTree(state.tree);
      showToast("新建文件夹成功");
      return;
    }
  } catch (error) {
    // 出错时也确保弹窗关闭，避免卡死
    closeCreateModal();
    let message = error.message || "创建失败";
    try {
      const parsed = JSON.parse(message);
      message = parsed.error || message;
    } catch (ignored) {}
    // 中文友好提示
    if (message.includes("already exists") || message.includes("already")) {
      message = state.createMode === "folder" ? "同名文件夹已存在" : "同名文档已存在";
    } else if (message.includes("Workspace not found")) {
      message = "工作路径未找到，请先添加";
    } else if (message.includes("EPERM") || message.includes("EACCES")) {
      message = "没有写入权限，请检查工作路径的访问权限";
    }
    showToast(message);
  } finally {
    state.createSubmitting = false;
  }
}

function selectedDeletePath() {
  return state.folderExplicit ? state.selectedFolder : state.currentPath || state.selectedFolder;
}

async function deleteSelected() {
  const target = selectedDeletePath();
  if (!target) return;
  state.deleteTarget = target;
  els.deleteTarget.textContent = target;
  els.deleteModal.classList.remove("hidden");
}

function closeDeleteModal() {
  state.deleteTarget = "";
  els.deleteModal.classList.add("hidden");
}

async function confirmDeleteSelected() {
  const target = state.deleteTarget;
  if (!target) return;
  const paths = target.includes("|") ? target.split("|") : [target];
  try {
    await api.post("/api/delete", { path: paths.length > 1 ? paths : paths[0] });
    // 调用删除API后统一清理：从 recentDocs 移除被删文档，刷新顶部栏+编辑栏+最近打开，
    // 若当前编辑文档被删则自动跳到最近下一篇或展示备用预览页。
    await handleDocsClosed(paths);
    await bootstrap(true);
    closeDeleteModal();
    showToast(`已删除 ${paths.length} 项`);
  } catch (error) {
    let message = error.message || "删除失败";
    try {
      const parsed = JSON.parse(message);
      message = parsed.error || message;
    } catch (ignored) {}
    if (message.includes("not found") || message.includes("Target not found")) message = "目标文件不存在";
    showToast(message);
    closeDeleteModal();
  }
}

function deleteTreeItem(path) {
  if (!path) return;
  state.deleteTarget = path;
  els.deleteTarget.textContent = path;
  els.deleteModal.classList.remove("hidden");
}

async function renameCurrentDoc() {
  if (!state.currentPath) return showToast("请先打开一篇文档");
  // 重命名前先保存未提交的编辑，避免重命名后丢失草稿内容
  if (state.mode === "edit" && els.editor.value !== state.lastSavedContent) {
    const saved = await saveCurrentDoc({ keepEditorState: true, renderAfterSave: false });
    if (!saved) return;
  }
  await renameTreeItem(state.currentPath);
}

async function renameTreeItem(path) {
  if (!path) return;
  const currentName = displayNameFromPath(path);
  const newName = await customPrompt("重命名为：", currentName, { title: "重命名" });
  if (!newName || newName.trim() === currentName) return;
  try {
    const response = await api.post("/api/rename", {
      path,
      newName: newName.trim()
    });
    state.graphReady = false;
    await bootstrap(true);
    if (response?.newPath) {
      // 移除旧路径的最近文档记录，避免顶部栏残留旧文档名
      removeRecentDoc(path);
      openDoc(response.newPath);
    }
    showToast("重命名成功");
  } catch (error) {
    showToast(error.message || "重命名失败");
  }
}

function displayNameFromPath(path) {
  const ref = splitPathRef(path);
  const parts = (ref.relative || "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function closeSearchWhenIdle(event) {
  if (event.target.closest(".search-box") || event.target.closest("#searchResults") || event.target.closest("#searchHistoryDropdown")) return;
  els.searchResults.classList.add("hidden");
  hideSearchHistory();
}

function resizeCanvas() {
  const rect = els.canvas.getBoundingClientRect();
  const deviceRatio = window.devicePixelRatio || 1;
  const area = Math.max(1, rect.width * rect.height);
  const pixelBudget = state.graphView.visibleNodes.length > 1200 ? 2200000 : 3000000;
  const ratio = clamp(Math.min(deviceRatio, 1.5, Math.sqrt(pixelBudget / area)), 1, 1.5);
  els.canvas.width = Math.max(1, Math.floor(rect.width * ratio));
  els.canvas.height = Math.max(1, Math.floor(rect.height * ratio));
  els.canvas.getContext("2d").setTransform(ratio, 0, 0, ratio, 0, 0);
}

function releaseGraphCanvas() {
  if (state.graphView.frame) cancelAnimationFrame(state.graphView.frame);
  state.graphView.frame = 0;
  // 清理渐进涌现状态，避免图谱关闭后 timer 还挂着
  if (state.graphView.emergeTimer) {
    clearTimeout(state.graphView.emergeTimer);
    state.graphView.emergeTimer = 0;
  }
  state.graphView.emergeQueue = [];
  state.graphView.emergeActive = false;
  els.canvas.width = 1;
  els.canvas.height = 1;
  els.canvas.getContext("2d").setTransform(1, 0, 0, 1, 0, 0);
}

async function initGraph(force = false) {
  if (!state.graphReady || force) {
    const graph = await api.get("/api/graph");
    state.graphSource = graph;
    state.graphLayouts.clear();
    state.graphLayoutPromises.clear();
    const layoutSeq = ++state.graphLayoutSeq;
    const layout = await getGraphLayoutForMode();
    if (layoutSeq !== state.graphLayoutSeq) return;
    state.graph = layout;
    state.graphReady = true;
    state.graphView.fitted = false;
  }
  resizeCanvas();
  refreshGraphView(!state.graphView.fitted);
  startGraphSimulation();
}

function graphModeName() {
  if (state.graphView.showTags && state.graphView.showKeywords) return "混合脉络";
  if (state.graphView.showTags) return "标签脉络";
  if (state.graphView.showKeywords) return "语义脉络";
  return "双链脉络";
}

function scheduleGraphWorkerIdle() {
  if (state.graphWorkerIdleTimer) clearTimeout(state.graphWorkerIdleTimer);
  state.graphWorkerIdleTimer = setTimeout(() => {
    if (state.graphWorkerPending.size === 0 && state.graphWorker) {
      state.graphWorker.terminate();
      state.graphWorker = null;
    }
    state.graphWorkerIdleTimer = 0;
  }, 60000);
}

function ensureGraphWorker() {
  // Graph Worker 失败后进入 5 秒冷却期，过期后允许重建，避免图谱布局永久退回主线程
  if (state.graphWorker || typeof Worker === "undefined") return state.graphWorker;
  if (state.graphWorkerFailed && Date.now() < state.graphWorkerFailedUntil) return null;
  state.graphWorkerFailed = false;
  try {
    const worker = new Worker(GRAPH_WORKER_URL);
    worker.onmessage = (event) => {
      const { id, layout, error } = event.data || {};
      const pending = state.graphWorkerPending.get(id);
      if (!pending) return;
      state.graphWorkerPending.delete(id);
      if (error) pending.reject(new Error(error));
      else pending.resolve(layout);
      scheduleGraphWorkerIdle();
    };
    worker.onerror = (event) => {
      state.graphWorkerFailed = true;
      state.graphWorkerFailedUntil = Date.now() + 5000;
      for (const pending of state.graphWorkerPending.values()) pending.reject(event.error || new Error("Graph worker unavailable"));
      state.graphWorkerPending.clear();
      worker.terminate();
      state.graphWorker = null;
      if (state.graphWorkerIdleTimer) { clearTimeout(state.graphWorkerIdleTimer); state.graphWorkerIdleTimer = 0; }
    };
    state.graphWorker = worker;
  } catch {
    state.graphWorkerFailed = true;
    state.graphWorkerFailedUntil = Date.now() + 5000;
  }
  return state.graphWorker;
}

function layoutGraphInWorker(graph) {
  const worker = ensureGraphWorker();
  if (!worker) return Promise.resolve(layoutGraph(graph));
  const id = ++state.graphWorkerSeq;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      state.graphWorkerPending.delete(id);
      reject(new Error("Graph worker timeout"));
    }, 20000);
    state.graphWorkerPending.set(id, {
      resolve: (layout) => { clearTimeout(timeout); resolve(layout); scheduleGraphWorkerIdle(); },
      reject: (error) => { clearTimeout(timeout); reject(error); scheduleGraphWorkerIdle(); },
    });
    try {
      worker.postMessage({ id, graph });
    } catch (error) {
      clearTimeout(timeout);
      state.graphWorkerPending.delete(id);
      reject(error);
    }
  }).catch(() => layoutGraph(graph));
}

async function getGraphLayoutForMode() {
  const view = state.graphView;
  const key = `${Number(view.showTags)}${Number(view.showKeywords)}${Number(view.showMissing)}${Number(view.showOrphans)}`;
  if (state.graphLayouts.has(key)) return state.graphLayouts.get(key);
  if (state.graphLayoutPromises.has(key)) return state.graphLayoutPromises.get(key);
  const source = state.graphSource || { nodes: [], edges: [], stats: {} };
  const allowedTypes = new Set(["link"]);
  if (view.showTags) allowedTypes.add("tag");
  if (view.showKeywords) allowedTypes.add("keyword");
  if (view.showMissing) allowedTypes.add("missing");
  const edges = source.edges.filter((edge) => allowedTypes.has(edge.type)).map((edge) => ({ ...edge }));
  const attached = new Set();
  edges.forEach((edge) => {
    attached.add(edge.source);
    attached.add(edge.target);
  });
  const nodes = source.nodes
    .filter((node) => {
      if (node.kind === "tag" && !view.showTags) return false;
      if (node.kind === "keyword" && !view.showKeywords) return false;
      if (node.kind === "missing" && !view.showMissing) return false;
      if (node.kind === "doc") return attached.has(node.id) || view.showOrphans;
      return attached.has(node.id);
    })
    .map((node) => ({ ...node, modeOrphan: node.kind === "doc" && !attached.has(node.id) }));
  const promise = layoutGraphInWorker({ nodes, edges, stats: source.stats || {} }).then((layout) => {
    if (state.graphSource === source) state.graphLayouts.set(key, layout);
    if (state.graphLayoutPromises.get(key) === promise) state.graphLayoutPromises.delete(key);
    return layout;
  }).catch((error) => {
    if (state.graphLayoutPromises.get(key) === promise) state.graphLayoutPromises.delete(key);
    throw error;
  });
  state.graphLayoutPromises.set(key, promise);
  return promise;
}

async function applyGraphModeLayout() {
  if (!state.graphSource) return;
  const layoutSeq = ++state.graphLayoutSeq;
  state.graph = await getGraphLayoutForMode();
  if (layoutSeq !== state.graphLayoutSeq) return;
  state.graphView.fitted = false;
  refreshGraphView(true);
}

function graphHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295;
}

function graphEdgeStrength(edge) {
  const typeWeight = edge.type === "link" ? 9 : edge.type === "missing" ? 7 : edge.type === "tag" ? 4 : 2;
  return typeWeight * (1 + Math.log2(1 + Math.max(1, edge.weight || 1)) * 0.24);
}

function buildNeuralBackbone(nodes, edges) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const adjacency = new Map(nodes.map((node) => [node.id, []]));
  const centrality = new Map(nodes.map((node) => [node.id, 0]));
  edges.forEach((edge, index) => {
    edge.layoutIndex = index;
    edge.backbone = false;
    const strength = graphEdgeStrength(edge);
    adjacency.get(edge.source)?.push({ id: edge.target, edge, strength });
    adjacency.get(edge.target)?.push({ id: edge.source, edge, strength });
    centrality.set(edge.source, (centrality.get(edge.source) || 0) + strength);
    centrality.set(edge.target, (centrality.get(edge.target) || 0) + strength);
  });

  for (let pass = 0; pass < 4; pass += 1) {
    const next = new Map();
    let max = 1;
    for (const node of nodes) {
      const neighbors = adjacency.get(node.id) || [];
      const propagated = neighbors.reduce((sum, item) => sum + (centrality.get(item.id) || 0) * item.strength * 0.025, 0);
      const score = (centrality.get(node.id) || 0) * 0.72 + propagated;
      next.set(node.id, score);
      max = Math.max(max, score);
    }
    for (const node of nodes) centrality.set(node.id, next.get(node.id) / max);
  }
  nodes.forEach((node) => { node.centrality = centrality.get(node.id) || 0; });

  const parent = new Map(nodes.map((node) => [node.id, node.id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(id) !== id) {
      const next = parent.get(id);
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return false;
    parent.set(rootB, rootA);
    return true;
  };
  [...edges]
    .sort((a, b) => graphEdgeStrength(b) - graphEdgeStrength(a)
      || (centrality.get(b.source) || 0) + (centrality.get(b.target) || 0)
      - (centrality.get(a.source) || 0) - (centrality.get(a.target) || 0))
    .forEach((edge) => {
      if (union(edge.source, edge.target)) edge.backbone = true;
    });

  const tree = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges.filter((item) => item.backbone)) {
    tree.get(edge.source)?.push(edge.target);
    tree.get(edge.target)?.push(edge.source);
  }
  const componentNodes = new Map();
  for (const node of nodes) {
    const root = find(node.id);
    if (!componentNodes.has(root)) componentNodes.set(root, []);
    componentNodes.get(root).push(node);
  }
  const components = [...componentNodes.values()].sort((a, b) => b.length - a.length);
  const isolated = components.filter((component) => component.length === 1);
  const connected = components.filter((component) => component.length > 1);

  connected.forEach((component) => {
    const componentIds = new Set(component.map((node) => node.id));
    // 计算组件内文档的时间范围，用于"最新文档居中"的偏好打分。
    const docNodes = component.filter((node) => node.kind === "doc" && node.modified);
    const newestMtime = docNodes.length ? Math.max(...docNodes.map((node) => node.modified)) : 0;
    const oldestMtime = docNodes.length ? Math.min(...docNodes.map((node) => node.modified)) : 0;
    const timeSpan = Math.max(1, newestMtime - oldestMtime);
    const root = [...component].sort((a, b) => {
      const docBiasA = a.kind === "doc" ? 0.18 : 0;
      const docBiasB = b.kind === "doc" ? 0.18 : 0;
      // 最新文档获得额外加分，使其更可能成为中心节点。
      const recencyA = a.kind === "doc" && a.modified ? (a.modified - oldestMtime) / timeSpan * 0.22 : 0;
      const recencyB = b.kind === "doc" && b.modified ? (b.modified - oldestMtime) / timeSpan * 0.22 : 0;
      return b.centrality + docBiasB + recencyB - a.centrality - docBiasA - recencyA;
    })[0];
    root.layoutRoot = true;
    const children = new Map(component.map((node) => [node.id, []]));
    const depth = new Map([[root.id, 0]]);
    const queue = [root.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const id = queue[cursor];
      for (const neighbor of tree.get(id) || []) {
        if (!componentIds.has(neighbor) || depth.has(neighbor)) continue;
        depth.set(neighbor, depth.get(id) + 1);
        children.get(id).push(neighbor);
        queue.push(neighbor);
      }
    }
    const subtree = new Map();
    const measure = (id) => {
      const childIds = children.get(id) || [];
      const size = childIds.length ? childIds.reduce((sum, child) => sum + measure(child), 0) : 1;
      subtree.set(id, size);
      return size;
    };
    measure(root.id);
    const maxLayer = new Map();
    depth.forEach((value) => maxLayer.set(value, (maxLayer.get(value) || 0) + 1));
    const ringRadius = new Map([...maxLayer].map(([level, count]) => [level, Math.max(level * 106, count * 23 / (Math.PI * 2))]));
    root.x = 0;
    root.y = 0;
    const place = (id, startAngle, endAngle) => {
      let angle = startAngle;
      const total = Math.max(1, subtree.get(id) || 1);
      for (const childId of children.get(id) || []) {
        const portion = (endAngle - startAngle) * (subtree.get(childId) || 1) / total;
        const childAngle = angle + portion / 2;
        const level = depth.get(childId) || 1;
        const radius = ringRadius.get(level) || level * 106;
        const child = byId.get(childId);
        child.x = Math.cos(childAngle) * radius;
        child.y = Math.sin(childAngle) * radius;
        place(childId, angle, angle + portion);
        angle += portion;
      }
    };
    place(root.id, -Math.PI, Math.PI);
    const extent = Math.max(120, ...component.map((node) => Math.hypot(node.x || 0, node.y || 0) + 38));
    component.layoutRadius = extent;
  });

  const mainRadius = connected[0]?.layoutRadius || 100;
  connected.forEach((component, index) => {
    if (index === 0) return;
    const angle = index * 2.399963;
    const distance = mainRadius + component.layoutRadius + 90 + Math.sqrt(index) * 55;
    const offsetX = Math.cos(angle) * distance;
    const offsetY = Math.sin(angle) * distance;
    component.forEach((node) => { node.x += offsetX; node.y += offsetY; });
  });
  const outerRadius = mainRadius + 150 + Math.sqrt(isolated.length) * 24;
  isolated.forEach((component, index) => {
    const node = component[0];
    const angle = -Math.PI / 2 + index * 2.399963;
    const radius = outerRadius + (index % 3) * 34;
    node.x = Math.cos(angle) * radius;
    node.y = Math.sin(angle) * radius;
  });
}

function layoutGraph(graph) {
  const nodes = graph.nodes.map((node) => ({
    ...node,
    label: node.label || node.id.split("/").pop(),
    vx: 0,
    vy: 0,
  }));
  buildNeuralBackbone(nodes, graph.edges);
  nodes.forEach((node) => {
    node.targetX = node.x;
    node.targetY = node.y;
  });

  const byId = new Map(nodes.map((node, index) => [node.id, { node, index }]));
  const springs = graph.edges
    .map((edge) => ({ edge, a: byId.get(edge.source)?.index, b: byId.get(edge.target)?.index }))
    .filter((item) => item.a !== undefined && item.b !== undefined);
  const iterations = nodes.length < 120 ? 72 : nodes.length < 420 ? 44 : nodes.length < 800 ? 24 : 12;
  const fx = new Float64Array(nodes.length);
  const fy = new Float64Array(nodes.length);
  const cellSize = 96;

  for (let step = 0; step < iterations; step += 1) {
    fx.fill(0);
    fy.fill(0);
    const grid = new Map();
    nodes.forEach((node, index) => {
      const key = `${Math.floor(node.x / cellSize)},${Math.floor(node.y / cellSize)}`;
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(index);
    });

    nodes.forEach((node, index) => {
      const cx = Math.floor(node.x / cellSize);
      const cy = Math.floor(node.y / cellSize);
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (const otherIndex of grid.get(`${cx + ox},${cy + oy}`) || []) {
            if (otherIndex <= index) continue;
            const other = nodes[otherIndex];
            let dx = other.x - node.x;
            let dy = other.y - node.y;
            let distanceSq = dx * dx + dy * dy;
            if (distanceSq < 1) {
              dx = 0.5 - graphHash(`${node.id}:${other.id}`);
              dy = 0.5 - graphHash(`${other.id}:${node.id}`);
              distanceSq = dx * dx + dy * dy;
            }
            if (distanceSq > 26000) continue;
            const distance = Math.sqrt(distanceSq);
            const force = 1120 / (distanceSq + 90);
            const pushX = (dx / distance) * force;
            const pushY = (dy / distance) * force;
            fx[index] -= pushX;
            fy[index] -= pushY;
            fx[otherIndex] += pushX;
            fy[otherIndex] += pushY;
          }
        }
      }
    });

    for (const spring of springs) {
      const a = nodes[spring.a];
      const b = nodes[spring.b];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distance = Math.max(1, Math.hypot(dx, dy));
      const desired = spring.edge.type === "tag" ? 72 : spring.edge.type === "keyword" ? 88 : 104;
      const strength = spring.edge.backbone ? (spring.edge.type === "link" ? 0.02 : 0.014) : 0.0014;
      const pull = (distance - desired) * strength * Math.min(2, 0.7 + spring.edge.weight * 0.18);
      const pullX = (dx / distance) * pull;
      const pullY = (dy / distance) * pull;
      fx[spring.a] += pullX;
      fy[spring.a] += pullY;
      fx[spring.b] -= pullX;
      fy[spring.b] -= pullY;
    }

    nodes.forEach((node, index) => {
      const attraction = node.layoutRoot ? 0.12 : 0.028;
      fx[index] += (node.targetX - node.x) * attraction;
      fy[index] += (node.targetY - node.y) * attraction;
      node.vx = (node.vx + fx[index]) * 0.72;
      node.vy = (node.vy + fy[index]) * 0.72;
      const speed = Math.max(1, Math.hypot(node.vx, node.vy));
      const limit = Math.min(9, speed);
      node.x += (node.vx / speed) * limit;
      node.y += (node.vy / speed) * limit;
    });
  }

  return { nodes, edges: graph.edges, stats: graph.stats || {} };
}

function refreshGraphView(refit = false) {
  const view = state.graphView;
  // 清理上一轮渐进涌现状态：模式切换/搜索/过滤变化时重新计算
  if (view.emergeTimer) {
    clearTimeout(view.emergeTimer);
    view.emergeTimer = 0;
  }
  view.emergeQueue = [];
  view.emergeActive = false;
  const kindAllowed = (node) => {
    if (node.kind === "tag" && !view.showTags) return false;
    if (node.kind === "keyword" && !view.showKeywords) return false;
    if (node.kind === "doc" && (node.orphan || node.modeOrphan) && !view.showOrphans) return false;
    if (node.kind === "missing" && !view.showMissing) return false;
    return true;
  };
  let nodes = state.graph.nodes.filter(kindAllowed);
  let nodeIds = new Set(nodes.map((node) => node.id));
  let edges = state.graph.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));

  if (view.scope === "local" && state.currentPath && nodeIds.has(state.currentPath)) {
    const adjacency = new Map(nodes.map((node) => [node.id, []]));
    for (const edge of edges) {
      adjacency.get(edge.source)?.push(edge.target);
      adjacency.get(edge.target)?.push(edge.source);
    }
    const visible = new Set([state.currentPath]);
    let frontier = [state.currentPath];
    for (let depth = 0; depth < view.depth; depth += 1) {
      const next = [];
      for (const id of frontier) {
        for (const neighbor of adjacency.get(id) || []) {
          if (visible.has(neighbor)) continue;
          visible.add(neighbor);
          next.push(neighbor);
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
    nodes = nodes.filter((node) => visible.has(node.id));
    nodeIds = visible;
    edges = edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
  }

  const attached = new Set();
  for (const edge of edges) {
    attached.add(edge.source);
    attached.add(edge.target);
  }
  nodes = nodes.filter((node) => node.kind === "doc" || attached.has(node.id));
  nodeIds = new Set(nodes.map((node) => node.id));
  edges = edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));

  // 渐进涌现：节点数 > 240 时分批加载，减少一次性渲染卡顿
  // 按 degree 降序排序，骨干节点（高度数）先显示，普通节点分批涌现
  const EMERGE_THRESHOLD = 240;
  if (nodes.length > EMERGE_THRESHOLD) {
    // 按 degree 降序排，骨干先显示
    const sorted = [...nodes].sort((a, b) => (b.degree - a.degree) || (b.weight - a.weight));
    const initialCount = Math.min(120, sorted.length);  // 首批骨干节点
    const initialNodes = sorted.slice(0, initialCount);
    const remaining = sorted.slice(initialCount);
    const initialIds = new Set(initialNodes.map((n) => n.id));
    const initialEdges = edges.filter((e) => initialIds.has(e.source) && initialIds.has(e.target));
    view.visibleNodes = initialNodes;
    view.visibleEdges = initialEdges;
    view.simulationCache = null;
    view.emergeQueue = remaining;
    view.emergeActive = true;
  } else {
    view.visibleNodes = nodes;
    view.visibleEdges = edges;
    view.simulationCache = null;
    view.emergeQueue = [];
    view.emergeActive = false;
  }
  // Visible graph arrays define the lifetime of all simulation caches. A
  // filter/scope change gets a fresh cache; ordinary frames and pointer moves
  // keep reusing the same indexes, springs, force buffers and spatial buckets.
  const docCount = nodes.filter((node) => node.kind === "doc").length;
  const backboneCount = edges.filter((edge) => edge.backbone).length;
  const totalDocs = state.graph.stats?.documents || docCount;
  const docLabel = docCount === totalDocs ? `${docCount}` : `${docCount}/${totalDocs}`;
  const pruned = state.graph.stats?.pruned ? " · 已裁剪" : "";
  els.graphStats.textContent = `${graphModeName()} · ${docLabel} 篇文档 · ${backboneCount} 条主干 · ${edges.length} 条关联${pruned}`;
  resizeCanvas();
  if (refit || !view.fitted) fitGraphView();
  else scheduleGraphDraw();
  // 启动分批涌现调度（节点少时 emergeQueue 为空，立即结束）
  if (view.emergeActive) scheduleEmergeBatch();
}

// 渐进涌现：从 emergeQueue 取一批节点添加到 visibleNodes，触发物理模拟涌现到合适位置
function scheduleEmergeBatch() {
  const view = state.graphView;
  if (view.emergeTimer) clearTimeout(view.emergeTimer);
  if (!view.emergeActive || !view.emergeQueue.length) {
    view.emergeActive = false;
    return;
  }
  view.emergeTimer = setTimeout(emergeNextBatch, 120);
}

function emergeNextBatch() {
  const view = state.graphView;
  if (!view.emergeActive || !view.emergeQueue.length) {
    view.emergeActive = false;
    return;
  }
  // 用户正在交互（hover/drag）时暂停涌现，避免干扰
  if (view.hoveredId || state.graphDrag) {
    view.emergeTimer = setTimeout(emergeNextBatch, 200);
    return;
  }
  const batch = view.emergeQueue.splice(0, view.emergeBatchSize);
  if (!batch.length) {
    view.emergeActive = false;
    return;
  }
  // 新节点初始位置设在视口中心，让它们从中心涌现到外圈
  const rect = els.canvas.getBoundingClientRect();
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  for (const node of batch) {
    if (node.x === undefined || node.y === undefined) {
      // 在中心附近随机偏移，避免全部重叠在同一点
      const angle = Math.random() * Math.PI * 2;
      const r = 20 + Math.random() * 40;
      node.x = (cx + Math.cos(angle) * r - view.tx) / view.scale;
      node.y = (cy + Math.sin(angle) * r - view.ty) / view.scale;
    }
  }
  view.visibleNodes = view.visibleNodes.concat(batch);
  // 重新过滤 edges，把新节点相关的边也加入
  const visibleIds = new Set(view.visibleNodes.map((n) => n.id));
  view.visibleEdges = state.graph.edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
  view.simulationCache = null;  // 节点数变了，缓存失效
  // 触发轻量物理模拟涌现：chainUntil 让 simulation 运行 1.2s 把新节点推开
  view.chainUntil = performance.now() + 1200;
  startGraphSimulation();
  resizeCanvas();
  scheduleGraphDraw();
  // 更新统计显示
  const docCount = view.visibleNodes.filter((n) => n.kind === "doc").length;
  const totalDocs = state.graph.stats?.documents || docCount;
  const docLabel = docCount === totalDocs ? `${docCount}` : `${docCount}/${totalDocs}`;
  const pruned = state.graph.stats?.pruned ? " · 已裁剪" : "";
  els.graphStats.textContent = `${graphModeName()} · ${docLabel} 篇文档 · ${view.visibleEdges.filter((e) => e.backbone).length} 条主干 · ${view.visibleEdges.length} 条关联${pruned}`;
  // 调度下一批
  if (view.emergeQueue.length) {
    scheduleEmergeBatch();
  } else {
    view.emergeActive = false;
  }
}

function graphPoint(node) {
  const view = state.graphView;
  return { x: node.x * view.scale + view.tx, y: node.y * view.scale + view.ty };
}

function constrainGraphPan() {
  const nodes = state.graphView.visibleNodes;
  const rect = els.canvas.getBoundingClientRect();
  if (!nodes.length || !rect.width || !rect.height) return;
  const view = state.graphView;
  const minX = Math.min(...nodes.map((node) => node.x)) * view.scale;
  const maxX = Math.max(...nodes.map((node) => node.x)) * view.scale;
  const minY = Math.min(...nodes.map((node) => node.y)) * view.scale;
  const maxY = Math.max(...nodes.map((node) => node.y)) * view.scale;
  const marginX = Math.min(180, rect.width * 0.24);
  const marginY = Math.min(150, rect.height * 0.24);
  view.tx = clamp(view.tx, marginX - maxX, rect.width - marginX - minX);
  view.ty = clamp(view.ty, marginY - maxY, rect.height - marginY - minY);
}

function screenToGraph(clientX, clientY) {
  const rect = els.canvas.getBoundingClientRect();
  const view = state.graphView;
  return {
    x: (clientX - rect.left - view.tx) / view.scale,
    y: (clientY - rect.top - view.ty) / view.scale,
  };
}

function fitGraphView() {
  const nodes = state.graphView.visibleNodes;
  const rect = els.canvas.getBoundingClientRect();
  if (!nodes.length || !rect.width || !rect.height) return scheduleGraphDraw();
  const minX = Math.min(...nodes.map((node) => node.x));
  const maxX = Math.max(...nodes.map((node) => node.x));
  const minY = Math.min(...nodes.map((node) => node.y));
  const maxY = Math.max(...nodes.map((node) => node.y));
  const padding = Math.min(110, Math.max(54, Math.min(rect.width, rect.height) * 0.14));
  const scale = Math.min(
    (rect.width - padding * 2) / Math.max(120, maxX - minX),
    (rect.height - padding * 2) / Math.max(120, maxY - minY),
    1.65,
  );
  state.graphView.scale = clamp(scale, 0.12, 2.8);
  state.graphView.tx = rect.width / 2 - ((minX + maxX) / 2) * state.graphView.scale;
  state.graphView.ty = rect.height / 2 - ((minY + maxY) / 2) * state.graphView.scale;
  state.graphView.fitted = true;
  scheduleGraphDraw();
}

function zoomGraph(factor, clientX, clientY) {
  const rect = els.canvas.getBoundingClientRect();
  const px = clientX === undefined ? rect.left + rect.width / 2 : clientX;
  const py = clientY === undefined ? rect.top + rect.height / 2 : clientY;
  const before = screenToGraph(px, py);
  state.graphView.scale = clamp(state.graphView.scale * factor, 0.12, 4);
  state.graphView.tx = px - rect.left - before.x * state.graphView.scale;
  state.graphView.ty = py - rect.top - before.y * state.graphView.scale;
  state.graphView.fitted = true;
  scheduleGraphDraw();
}

function getGraphPalette() {
  const style = getComputedStyle(document.body);
  const color = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  return {
    text: color("--graph-text", "#263244"),
    muted: color("--graph-muted", "#7a8798"),
    edge: color("--graph-edge", "rgba(100, 116, 139, .32)"),
    link: color("--graph-link", "#14b8a6"),
    doc: color("--graph-doc", "#ffffff"),
    docBorder: color("--graph-doc-border", "#94a3b8"),
    tag: color("--graph-tag", "#f59e0b"),
    keyword: color("--graph-keyword", "#8b5cf6"),
    missing: color("--graph-missing", "#ef6a6a"),
    active: color("--graph-active", "#10b981"),
    labelBg: color("--graph-label-bg", "rgba(255,255,255,.86)"),
  };
}

function graphNodeRadius(node) {
  const base = node.kind === "doc" ? 5.5 : node.kind === "tag" ? 5 : node.kind === "keyword" ? 4.5 : 4;
  return base + Math.min(8, Math.sqrt(Math.max(0, node.degree || node.weight || 1)) * 1.45);
}

function graphGridKey(cellX, cellY) {
  // Graph coordinates remain several orders of magnitude below this stride,
  // so a number key is both collision-free in practice and allocation-free.
  return cellX * 131071 + cellY;
}

const EMPTY_GRAPH_BUCKET = [];

function getGraphSimulationCache(nodes = state.graphView.visibleNodes, edges = state.graphView.visibleEdges) {
  const previous = state.graphView.simulationCache;
  if (previous?.nodes === nodes && previous?.edges === edges) return previous;

  const nodeIndex = new Map();
  const nodeById = new Map();
  nodes.forEach((node, index) => {
    nodeIndex.set(node.id, index);
    nodeById.set(node.id, node);
  });
  const springs = [];
  const adjacency = Array.from({ length: nodes.length }, () => []);
  const neighborSets = Array.from({ length: nodes.length }, () => new Set());
  for (const edge of edges) {
    const a = nodeIndex.get(edge.source);
    const b = nodeIndex.get(edge.target);
    if (a === undefined || b === undefined) continue;
    springs.push({ edge, a, b });
    adjacency[a].push({ index: b, edge });
    adjacency[b].push({ index: a, edge });
    neighborSets[a].add(b);
    neighborSets[b].add(a);
  }

  const cache = {
    nodes,
    edges,
    nodeIndex,
    nodeById,
    springs,
    adjacency,
    neighborSets,
    fx: new Float64Array(nodes.length),
    fy: new Float64Array(nodes.length),
    phases: Float64Array.from(nodes, (node) => graphHash(node.id) * Math.PI * 2),
    radii: Float64Array.from(nodes, graphNodeRadius),
    forceGrid: new Map(),
    forceBuckets: [],
    forceCellX: new Int32Array(nodes.length),
    forceCellY: new Int32Array(nodes.length),
    collisionGrid: new Map(),
    collisionBuckets: [],
    collisionCellX: new Int32Array(nodes.length),
    collisionCellY: new Int32Array(nodes.length),
    visitMarks: new Uint32Array(nodes.length),
    visitToken: 0,
    frontierA: [],
    frontierB: [],
    connected: new Set(),
    matches: new Set(),
    matchQuery: null,
    maxEnergy: 0,
  };
  state.graphView.simulationCache = cache;
  return cache;
}

function fillGraphSpatialGrid(grid, buckets, cellX, cellY, nodes, cellSize) {
  grid.clear();
  let bucketCount = 0;
  nodes.forEach((node, index) => {
    const x = Math.floor(node.x / cellSize);
    const y = Math.floor(node.y / cellSize);
    cellX[index] = x;
    cellY[index] = y;
    const key = graphGridKey(x, y);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = buckets[bucketCount] || [];
      buckets[bucketCount] = bucket;
      bucketCount += 1;
      bucket.length = 0;
      grid.set(key, bucket);
    }
    bucket.push(index);
  });
  return grid;
}

function relaxGraphCollisions(pinnedNode = null, passes = 2) {
  const nodes = state.graphView.visibleNodes;
  if (nodes.length < 2) return false;
  const cache = getGraphSimulationCache(nodes, state.graphView.visibleEdges);
  const scale = clamp(state.graphView.scale, 0.55, 1.25);
  let moved = false;
  for (let pass = 0; pass < passes; pass += 1) {
    const cellSize = 54 / scale;
    const grid = fillGraphSpatialGrid(
      cache.collisionGrid,
      cache.collisionBuckets,
      cache.collisionCellX,
      cache.collisionCellY,
      nodes,
      cellSize,
    );
    nodes.forEach((node, index) => {
      const cx = cache.collisionCellX[index];
      const cy = cache.collisionCellY[index];
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (const otherIndex of grid.get(graphGridKey(cx + ox, cy + oy)) || EMPTY_GRAPH_BUCKET) {
            if (otherIndex <= index) continue;
            const other = nodes[otherIndex];
            let dx = other.x - node.x;
            let dy = other.y - node.y;
            let distance = Math.hypot(dx, dy);
            if (distance < 0.01) {
              const angle = graphHash(`${node.id}|${other.id}`) * Math.PI * 2;
              dx = Math.cos(angle);
              dy = Math.sin(angle);
              distance = 1;
            }
            const minimum = (cache.radii[index] + cache.radii[otherIndex] + 13) / scale;
            if (distance >= minimum) continue;
            const overlap = minimum - distance;
            const ux = dx / distance;
            const uy = dy / distance;
            if (node === pinnedNode) {
              other.x += ux * overlap;
              other.y += uy * overlap;
            } else if (other === pinnedNode) {
              node.x -= ux * overlap;
              node.y -= uy * overlap;
            } else {
              node.x -= ux * overlap * 0.5;
              node.y -= uy * overlap * 0.5;
              other.x += ux * overlap * 0.5;
              other.y += uy * overlap * 0.5;
            }
            moved = true;
          }
        }
      }
    });
  }
  return moved;
}

function animateGraphRelaxation(frames = 12) {
  if (state.graphView.dynamic) {
    startGraphSimulation();
    return;
  }
  if (state.graphView.relaxFrame) cancelAnimationFrame(state.graphView.relaxFrame);
  const settle = (remaining) => {
    state.graphView.relaxFrame = 0;
    if (!relaxGraphCollisions(null, remaining > 5 ? 2 : 1) || remaining <= 1) {
      scheduleGraphDraw();
      return;
    }
    scheduleGraphDraw();
    state.graphView.relaxFrame = requestAnimationFrame(() => settle(remaining - 1));
  };
  state.graphView.relaxFrame = requestAnimationFrame(() => settle(frames));
}

function startGraphRebound() {
  if (state.graphView.reboundAnimation) cancelAnimationFrame(state.graphView.reboundAnimation);
  state.graphView.reboundAnimation = 0;
  // 拖拽结束后不再用固定时长插值覆盖节点轨迹，而是交由 runGraphSimulation
  // 以引力 + 回弹力规则沿物理轨迹缓慢复原至平衡位置（target）。reboundUntil
  // 维持较长的回弹窗口，配合压低的 returnStrength 呈现舒缓的自然复原。
  state.graphView.reboundUntil = performance.now() + 3600;
  startGraphSimulation();
}

function exciteGraphNode(source, dragDx = 0, dragDy = 0) {
  const nodes = state.graphView.visibleNodes;
  const cache = getGraphSimulationCache(nodes, state.graphView.visibleEdges);
  const sourceIndex = cache.nodeIndex.get(source.id);
  if (sourceIndex === undefined) return;
  // Keep a short-lived wave alive after every pointer move.  This is
  // intentionally independent from the persistent "dynamic" toggle: a
  // deliberate drag should always produce a visible chain response.
  state.graphView.chainUntil = performance.now() + 2200;
  source.vx = dragDx * 1.15;
  source.vy = dragDy * 1.15;
  source.energy = 1;
  cache.visitToken = (cache.visitToken + 1) >>> 0;
  if (!cache.visitToken) {
    cache.visitMarks.fill(0);
    cache.visitToken = 1;
  }
  cache.visitMarks[sourceIndex] = cache.visitToken;
  let frontier = cache.frontierA;
  let next = cache.frontierB;
  frontier.length = 0;
  next.length = 0;
  frontier.push(sourceIndex);
  for (let depth = 1; depth <= 3; depth += 1) {
    next.length = 0;
    for (const itemIndex of frontier) {
      const item = nodes[itemIndex];
      for (const relation of cache.adjacency[itemIndex]) {
        const targetIndex = relation.index;
        if (cache.visitMarks[targetIndex] === cache.visitToken) continue;
        cache.visitMarks[targetIndex] = cache.visitToken;
        const target = nodes[targetIndex];
        const dx = item.x - target.x;
        const dy = item.y - target.y;
        const distance = Math.max(1, Math.hypot(dx, dy));
        const edgePower = relation.edge.backbone ? 0.8 : 0.22;
        const falloff = edgePower / depth;
        // Transfer part of the pointer displacement immediately.  Forces
        // alone only create a delayed pull, which looks like a static line
        // while the source is pinned during the drag.
        const transfer = relation.edge.backbone
          ? ([0.8, 0.42, 0.2][depth - 1] || 0.12)
          : ([0.58, 0.3, 0.14][depth - 1] || 0.08);
        target.x += dragDx * transfer;
        target.y += dragDy * transfer;
        target.vx += (dx / distance) * falloff + dragDx * (0.42 / depth);
        target.vy += (dy / distance) * falloff + dragDy * (0.42 / depth);
        target.energy = Math.max(target.energy || 0, 1 / (depth * 1.15));
        next.push(targetIndex);
      }
    }
    const previous = frontier;
    frontier = next;
    next = previous;
    if (!frontier.length) break;
  }
  startGraphSimulation();
}

function graphMotionReduced() {
  // 用户显式开启动态时优先用户偏好，否则遵循系统减少动画设置。
  // 集成显卡笔记本常被系统自动标记为 reduce，导致图谱无动态，这里让用户能强制启用。
  if (state.graphView.dynamic && localStorage.getItem("graphDynamicOverride") === "1") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function stopGraphSimulation() {
  if (state.graphView.simulationFrame) cancelAnimationFrame(state.graphView.simulationFrame);
  if (state.graphView.simulationTimer) clearTimeout(state.graphView.simulationTimer);
  state.graphView.simulationFrame = 0;
  state.graphView.simulationTimer = 0;
  state.graphView.simulationLastTime = 0;
}

function graphSimulationInterval(now, cache) {
  const count = cache.nodes.length;
  const urgent = Boolean(state.graphDrag) || now < state.graphView.chainUntil || now < state.graphView.reboundUntil;
  if (urgent) return count > 900 ? 48 : count > 500 ? 42 : 36;
  if (state.graphView.hoveredId || cache.maxEnergy > 0.08) return count > 900 ? 64 : count > 500 ? 54 : 48;
  return count > 900 ? 120 : count > 500 ? 100 : count > 250 ? 84 : 70;
}

function queueGraphSimulation(delay = 0) {
  if (state.graphView.simulationFrame || state.graphView.simulationTimer) return;
  if (delay <= 12) {
    state.graphView.simulationFrame = requestAnimationFrame(runGraphSimulation);
    return;
  }
  state.graphView.simulationTimer = window.setTimeout(() => {
    state.graphView.simulationTimer = 0;
    state.graphView.simulationFrame = requestAnimationFrame(runGraphSimulation);
  }, Math.max(0, delay - 8));
}

function startGraphSimulation() {
  const now = performance.now();
  if ((!state.graphView.dynamic && now > state.graphView.chainUntil && now > state.graphView.reboundUntil) || graphMotionReduced()) return;
  if (state.mode !== "graph" || document.hidden || !state.graphView.pageActive) return;
  if (state.graphView.lastInteraction && now - state.graphView.lastInteraction > 10000 && !state.graphDrag && !state.graphView.hoveredId) {
    stopGraphSimulation();
    return;
  }
  const urgent = Boolean(state.graphDrag) || now < state.graphView.chainUntil || now < state.graphView.reboundUntil;
  if (urgent && state.graphView.simulationTimer) {
    clearTimeout(state.graphView.simulationTimer);
    state.graphView.simulationTimer = 0;
  }
  if (!state.graphView.simulationLastTime) state.graphView.simulationLastTime = now;
  queueGraphSimulation(urgent ? 0 : graphSimulationInterval(now, getGraphSimulationCache()));
}

function runGraphSimulation(timestamp) {
  state.graphView.simulationFrame = 0;
  const temporaryChain = timestamp < state.graphView.chainUntil;
  const rebound = timestamp < state.graphView.reboundUntil;
  if ((!state.graphView.dynamic && !temporaryChain && !rebound) || state.mode !== "graph" || document.hidden || !state.graphView.pageActive || graphMotionReduced()) return;
  const nodes = state.graphView.visibleNodes;
  if (!nodes.length) return;
  const cache = getGraphSimulationCache(nodes, state.graphView.visibleEdges);
  const frameBudget = graphSimulationInterval(timestamp, cache);
  const elapsed = timestamp - state.graphView.simulationLastTime;
  if (elapsed < frameBudget) {
    queueGraphSimulation(frameBudget - elapsed);
    return;
  }
  state.graphView.simulationLastTime = timestamp;
  state.graphView.motionTime = timestamp;
  const dt = clamp(elapsed / 33.333, 0.55, 1.8);
  const fx = cache.fx;
  const fy = cache.fy;
  fx.fill(0);
  fy.fill(0);
  const cellSize = 155;
  const grid = fillGraphSpatialGrid(
    cache.forceGrid,
    cache.forceBuckets,
    cache.forceCellX,
    cache.forceCellY,
    nodes,
    cellSize,
  );
  nodes.forEach((node, index) => {
    const cx = cache.forceCellX[index];
    const cy = cache.forceCellY[index];
    for (let ox = -1; ox <= 1; ox += 1) {
      for (let oy = -1; oy <= 1; oy += 1) {
        for (const otherIndex of grid.get(graphGridKey(cx + ox, cy + oy)) || EMPTY_GRAPH_BUCKET) {
          if (otherIndex <= index) continue;
          const other = nodes[otherIndex];
          let dx = other.x - node.x;
          let dy = other.y - node.y;
          let distanceSq = dx * dx + dy * dy;
          if (distanceSq < 1) {
            const angle = graphHash(`${node.id}|${other.id}`) * Math.PI * 2;
            dx = Math.cos(angle);
            dy = Math.sin(angle);
            distanceSq = 1;
          }
          if (distanceSq > 42000) continue;
          const distance = Math.sqrt(distanceSq);
          // 联系紧密（有直接链接）的节点对减弱排斥，让引力把它们聚拢；
          // 联系松散的节点对增强排斥，使无关节点彼此散开、层级清晰。
          const repelScale = (cache.neighborSets[index].has(otherIndex) ? 0.4 : 1.25) * state.graphView.physics.repulsion;
          const force = (24 / (1 + distanceSq / 900)) * repelScale;
          const pushX = (dx / distance) * force;
          const pushY = (dy / distance) * force;
          fx[index] -= pushX;
          fy[index] -= pushY;
          fx[otherIndex] += pushX;
          fy[otherIndex] += pushY;
        }
      }
    }
  });
  for (const spring of cache.springs) {
    const { edge, a: aIndex, b: bIndex } = spring;
    const a = nodes[aIndex];
    const b = nodes[bIndex];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    const desired = edge.type === "tag" ? 74 : edge.type === "keyword" ? 88 : 104;
    // 有链接的文档对引力更强，强关联聚集成核心集群，松散连接只维持弱牵引。
    const strength = (edge.backbone ? 0.052 : 0.008) * state.graphView.physics.attraction;
    const pull = clamp((distance - desired) * strength, -5, 5);
    const pullX = (dx / distance) * pull;
    const pullY = (dy / distance) * pull;
    fx[aIndex] += pullX;
    fy[aIndex] += pullY;
    fx[bIndex] -= pullX;
    fy[bIndex] -= pullY;
  }
  const pinned = state.graphDrag?.type === "node" ? state.graphDrag.node : null;
  let maxEnergy = 0;
  nodes.forEach((node, index) => {
    if (node === pinned) {
      node.vx = 0;
      node.vy = 0;
      node.energy = 1;
      maxEnergy = 1;
      return;
    }
    const phase = cache.phases[index];
    // 游离呼吸幅度收束到自然和谐区间，避免长时间观察时的晃动疲劳。
    const drift = (node.layoutRoot ? 0.014 : 0.034) * state.graphView.physics.breathing;
    fx[index] += Math.sin(timestamp * 0.00047 + phase) * drift;
    fy[index] += Math.cos(timestamp * 0.00039 + phase * 1.31) * drift;
    // 拖拽复原期以引力规则缓慢拉回平衡位置（target），轨迹由物理自然产生，
    // 而非固定时长插值；强度刻意压低以呈现"缓慢复原"的舒缓感。
    const returnStrength = (rebound
      ? (node.layoutRoot ? 0.02 : 0.014)
      : (node.layoutRoot ? 0.006 : 0.0014)) * state.graphView.physics.restore;
    fx[index] += (node.targetX - node.x) * returnStrength;
    fy[index] += (node.targetY - node.y) * returnStrength;
    node.vx = (node.vx + fx[index] * dt) * 0.86;
    node.vy = (node.vy + fy[index] * dt) * 0.86;
    node.energy = Math.max(0, (node.energy || 0) * 0.95);
    maxEnergy = Math.max(maxEnergy, node.energy);
    const speed = Math.max(0.001, Math.hypot(node.vx, node.vy));
    const limit = Math.min(node.layoutRoot ? 1.0 : 2.0, speed);
    node.x += (node.vx / speed) * limit * dt;
    node.y += (node.vy / speed) * limit * dt;
  });
  cache.maxEnergy = maxEnergy;
  relaxGraphCollisions(pinned, 1);
  scheduleGraphDraw();
  queueGraphSimulation(graphSimulationInterval(timestamp, cache));
}

function scheduleGraphDraw() {
  if (state.graphView.frame) return;
  state.graphView.frame = requestAnimationFrame(() => {
    state.graphView.frame = 0;
    drawGraph();
  });
}

function drawGraph() {
  if (state.mode !== "graph") return;
  const ctx = els.canvas.getContext("2d");
  const rect = els.canvas.getBoundingClientRect();
  // Clear the complete backing store in physical pixels. Clearing with the
  // DPR transform still active can leave a stale strip after browser zoom or
  // a resize, which looks like the network was rendered twice at the bottom.
  const ratio = rect.width > 0 ? els.canvas.width / rect.width : 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const nodes = state.graphView.visibleNodes;
  const crowdedGraph = nodes.length > 280;
  const denseGraph = nodes.length > 600;
  const edgeOpacityScale = denseGraph ? 0.52 : crowdedGraph ? 0.72 : 1;
  const glowScale = denseGraph ? 0.22 : crowdedGraph ? 0.48 : 1;
  if (!nodes.length) {
    ctx.fillStyle = getGraphPalette().muted;
    ctx.font = `500 13px ${getComputedStyle(document.body).fontFamily}`;
    ctx.fillText(text.noGraph, 24, 32);
    return;
  }

  const palette = getGraphPalette();
  const view = state.graphView;
  const point = graphPoint;
  const cache = getGraphSimulationCache(nodes, view.visibleEdges);
  const byId = cache.nodeById;
  const focusId = view.hoveredId;
  const connected = cache.connected;
  connected.clear();
  if (focusId) connected.add(focusId);
  if (focusId) {
    for (const edge of view.visibleEdges) {
      if (edge.source === focusId) connected.add(edge.target);
      if (edge.target === focusId) connected.add(edge.source);
    }
  }
  const query = view.query.trim().toLowerCase();
  const matches = cache.matches;
  if (cache.matchQuery !== query) {
    cache.matchQuery = query;
    matches.clear();
    if (query) {
      for (const node of nodes) {
        if (`${node.label} ${node.group}`.toLowerCase().includes(query)) matches.add(node.id);
      }
    }
  }

  ctx.lineCap = "round";
  for (const edge of view.visibleEdges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (!a || !b) continue;
    const pa = point(a);
    const pb = point(b);
    const focused = !focusId || edge.source === focusId || edge.target === focusId;
    const queryRelated = !query || matches.has(edge.source) || matches.has(edge.target);
    if (edge.type === "keyword" && !edge.backbone && view.scale < 0.9 && !focusId && !query) continue;
    if ((pa.x < -40 && pb.x < -40) || (pa.x > rect.width + 40 && pb.x > rect.width + 40)
      || (pa.y < -40 && pb.y < -40) || (pa.y > rect.height + 40 && pb.y > rect.height + 40)) continue;
    ctx.strokeStyle = edge.type === "link" || edge.type === "missing" ? palette.link : edge.type === "tag" ? palette.tag : edge.type === "keyword" ? palette.keyword : palette.edge;
    const energy = clamp(((a.energy || 0) + (b.energy || 0)) * 0.5, 0, 1);
    // Keep the graph structure legible without letting the links overpower
    // document/topic nodes. Energy from an active drag can still brighten a
    // local chain, while idle connections stay deliberately subdued.
    const baseAlpha = edge.backbone ? (edge.type === "link" ? 0.48 : 0.3) : (edge.type === "link" ? 0.11 : 0.045);
    ctx.globalAlpha = focused && queryRelated ? Math.min(0.78, (baseAlpha + energy * 0.24) * edgeOpacityScale) : 0.022 * edgeOpacityScale;
    ctx.lineWidth = (edge.backbone ? 0.86 : 0.34) + Math.min(1.35, edge.weight * (edge.backbone ? 0.14 : 0.055)) + energy * 0.8;
    ctx.shadowColor = edge.backbone && focused ? ctx.strokeStyle : "transparent";
    ctx.shadowBlur = edge.backbone && focused ? (2 + energy * 4) * glowScale : 0;
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    const bendSign = graphHash(`${edge.source}|${edge.target}`) > 0.5 ? 1 : -1;
    const bend = Math.min(22, distance * 0.08) * bendSign;
    const controlX = (pa.x + pb.x) / 2 - (dy / distance) * bend;
    const controlY = (pa.y + pb.y) / 2 + (dx / distance) * bend;
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.quadraticCurveTo(controlX, controlY, pb.x, pb.y);
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (edge.directed && focused && view.scale > 0.45) {
      const angle = Math.atan2(pb.y - controlY, pb.x - controlX);
      const targetRadius = graphNodeRadius(b) + 3;
      const ax = pb.x - Math.cos(angle) * targetRadius;
      const ay = pb.y - Math.sin(angle) * targetRadius;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax - Math.cos(angle - 0.55) * 5, ay - Math.sin(angle - 0.55) * 5);
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax - Math.cos(angle + 0.55) * 5, ay - Math.sin(angle + 0.55) * 5);
      ctx.stroke();
    }
  }

  ctx.globalAlpha = 1;
  const labelCandidates = [];
  const motionTime = view.motionTime || performance.now();
  const viewMargin = 40;
  for (const node of nodes) {
    const p = point(node);
    // 视口裁剪：跳过完全在画布外的节点
    if (p.x < -viewMargin || p.x > rect.width + viewMargin || p.y < -viewMargin || p.y > rect.height + viewMargin) {
      if (!node.id || !connected.has(node.id)) continue;
    }
    const active = node.id === state.selectedNode;
    const hovered = node.id === focusId;
    const related = !focusId || connected.has(node.id);
    const queryMatch = !query || matches.has(node.id);
    const energy = clamp(node.energy || 0, 0, 1);
    const idlePulse = view.dynamic ? Math.sin(motionTime * 0.0015 + graphHash(node.id) * Math.PI * 2) * 0.008 : 0;
    const radius = graphNodeRadius(node) * clamp(view.scale, 0.72, 1.18) * (1 + idlePulse + energy * 0.12);
    const kindColor = node.kind === "tag" ? palette.tag : node.kind === "keyword" ? palette.keyword : node.kind === "missing" ? palette.missing : palette.doc;
    ctx.globalAlpha = related && queryMatch ? 1 : query && matches.has(node.id) ? 1 : 0.18;
    ctx.fillStyle = active || hovered ? palette.active : kindColor;
    ctx.strokeStyle = active || hovered ? palette.active : node.kind === "doc" ? palette.docBorder : kindColor;
    ctx.lineWidth = active || hovered ? 2.6 : 1.2;
    ctx.shadowColor = active || hovered ? palette.active : energy > 0.08 ? kindColor : "transparent";
    ctx.shadowBlur = active || hovered ? 10 * glowScale : energy > 0.08 ? (3 + energy * 6) * glowScale : 0;
    ctx.beginPath();
    if (node.kind === "tag") {
      ctx.moveTo(p.x, p.y - radius);
      ctx.lineTo(p.x + radius, p.y);
      ctx.lineTo(p.x, p.y + radius);
      ctx.lineTo(p.x - radius, p.y);
      ctx.closePath();
    } else if (node.kind === "keyword") {
      for (let side = 0; side < 6; side += 1) {
        const angle = -Math.PI / 2 + side * Math.PI / 3;
        const x = p.x + Math.cos(angle) * radius;
        const y = p.y + Math.sin(angle) * radius;
        if (side === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    } else {
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    }
    ctx.fill();
    if (node.kind === "missing") ctx.setLineDash([3, 2]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.shadowBlur = 0;

    const importantHub = node.kind !== "doc" && (node.degree || 0) >= 4;
    const tagModeLabel = view.showTags && !view.showKeywords && node.kind === "tag" && view.scale > 0.34;
    const semanticModeLabel = !view.showTags && view.showKeywords && node.kind === "keyword"
      && (node.degree || 0) >= 3 && view.scale > 0.54;
    const showLabel = hovered || active || matches.has(node.id)
      || (node.layoutRoot && view.scale > 0.58)
      || tagModeLabel
      || semanticModeLabel
      || (view.scale > 0.9 && importantHub)
      || (view.scale > 1.15 && node.kind === "doc" && (node.degree || 0) >= 3)
      || (view.scale > 1.65 && node.kind === "doc");
    if (showLabel) labelCandidates.push({ node, p, radius, active, hovered, related, queryMatch });
  }

  const occupied = [];
  labelCandidates.sort((a, b) => Number(b.hovered || b.active || matches.has(b.node.id)) - Number(a.hovered || a.active || matches.has(a.node.id))
    || (b.node.degree || 0) - (a.node.degree || 0));
  for (const item of labelCandidates) {
    const label = compactName(item.node.label, view.scale > 1 ? 28 : 20);
    ctx.font = item.hovered || item.active ? "700 12px Segoe UI, Microsoft YaHei" : "600 11px Segoe UI, Microsoft YaHei";
    const width = ctx.measureText(label).width;
    const labelX = item.p.x + item.radius + 7;
    const labelY = item.p.y + 4;
    const box = { x: labelX - 3, y: labelY - 12, width: width + 7, height: 17 };
    const overlaps = occupied.some((other) => box.x < other.x + other.width + 4 && box.x + box.width + 4 > other.x
      && box.y < other.y + other.height + 3 && box.y + box.height + 3 > other.y);
    if (overlaps && !item.hovered && !item.active && !matches.has(item.node.id)) continue;
    occupied.push(box);
    ctx.globalAlpha = item.related && item.queryMatch ? 0.94 : 0.28;
    ctx.fillStyle = palette.labelBg;
    ctx.fillRect(box.x, box.y, box.width, box.height);
    ctx.fillStyle = palette.text;
    ctx.fillText(label, labelX, labelY);
  }
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;
}

function hitGraph(event) {
  const nodes = state.graphView.visibleNodes;
  if (!nodes.length) return null;
  const rect = els.canvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    const point = graphPoint(node);
    if (Math.hypot(point.x - x, point.y - y) <= Math.max(12, graphNodeRadius(node) * state.graphView.scale + 5)) return node;
  }
  return null;
}

function updateGraphTooltip(node, event) {
  if (!node) {
    els.graphTooltip.classList.add("hidden");
    return;
  }
  const kindNames = { doc: "文档", tag: "显式标签（# / frontmatter）", keyword: "语义概念（自动提取）", missing: "未创建链接" };
  els.graphTooltip.textContent = `${node.label} · ${kindNames[node.kind] || "节点"} · ${node.degree || 0} 条关联`;
  const rect = els.canvas.getBoundingClientRect();
  els.graphTooltip.style.left = `${Math.min(rect.width - 180, Math.max(10, event.clientX - rect.left + 14))}px`;
  els.graphTooltip.style.top = `${Math.min(rect.height - 44, Math.max(10, event.clientY - rect.top + 14))}px`;
  els.graphTooltip.classList.remove("hidden");
}

let graphHoverFrame = 0;
let graphHoverPoint = null;
function scheduleGraphHover(clientX, clientY) {
  graphHoverPoint = { clientX, clientY };
  if (graphHoverFrame) return;
  graphHoverFrame = requestAnimationFrame(() => {
    graphHoverFrame = 0;
    if (!graphHoverPoint || state.mode !== "graph" || state.graphDrag) return;
    const eventLike = graphHoverPoint;
    graphHoverPoint = null;
    const node = hitGraph(eventLike);
    const nextId = node?.id || "";
    if (nextId !== state.graphView.hoveredId) {
      state.graphView.hoveredId = nextId;
      state.graphView.lastInteraction = performance.now();
      scheduleGraphDraw();
    }
    updateGraphTooltip(node, eventLike);
  });
}

async function activateGraphNode(node) {
  if (!node) return;
  if (node.kind === "doc") {
    await openDoc(node.id);
    setMode("view");
    return;
  }
  if (node.kind === "missing") {
    showToast(`尚未创建文档：${node.label}`);
    return;
  }
  const query = node.kind === "tag" ? node.label.replace(/^#/, "") : node.label;
  els.graphSearchInput.value = query;
  state.graphView.query = query.toLowerCase();
  scheduleGraphDraw();
}

async function replaceEditorRange(value, start, end, selectionMode = "end") {
  const replacement = String(value ?? "");
  const before = els.editor.value;
  const clamp = (position) => Math.max(0, Math.min(before.length, Number(position) || 0));
  const from = clamp(start);
  const to = Math.max(from, clamp(end));
  const expected = `${before.slice(0, from)}${replacement}${before.slice(to)}`;
  const scrollTop = els.editor.scrollTop;
  const scrollLeft = els.editor.scrollLeft;

  try {
    els.editor.setRangeText(replacement, from, to, selectionMode);
  } catch (_) {
    return false;
  }

  // The CodeMirror adapter normally commits the transaction above. Keep a
  // narrow fallback for a rare native bridge no-op without risking a second edit.
  if (els.editor.value === before && expected !== before) {
    try {
      els.editor.view?.dispatch?.({ changes: { from, to, insert: replacement } });
    } catch (_) { /* The post-condition below reports a failed write. */ }
  }
  if (els.editor.value !== expected) return false;

  els.editor.focus();
  els.editor.scrollTop = scrollTop;
  els.editor.scrollLeft = scrollLeft;
  requestAnimationFrame(() => {
    els.editor.scrollTop = scrollTop;
    els.editor.scrollLeft = scrollLeft;
  });
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
  // AI actions are explicit user decisions, so persist them immediately.
  // origin: "ai" —— 本函数的全部调用点（AI 回答插入、Ctrl+I 流式插入、AI 改写/注释、
  // 智能提示采纳）都是「AI 生成内容后写盘」，因此统一标注来源，让后端按工作区规则
  // （.mytemple/AGENTS.md）校验。人类编辑走其它保存入口，origin 缺省、不受影响。
  return saveCurrentDoc({ keepEditorState: true, renderAfterSave: false, origin: "ai" });
}

function insertAtCursor(value) {
  const text = String(value ?? "");
  const start = els.editor.selectionStart ?? els.editor.value.length;
  const end = els.editor.selectionEnd ?? start;
  const before = els.editor.value;
  els.editor.setRangeText(text, start, end);
  // 安全校验：封装 setRangeText 对超大单次插入偶发静默失败，
  // 检测到内容未变化时回退到 CodeMirror 原生事务，避免粘贴整体丢失。
  if (text && els.editor.value === before) {
    try {
      els.editor.view?.dispatch?.({ changes: { from: start, to: end, insert: text } });
    } catch (_) { /* 已尽力兜底，忽略 */ }
  }
  const next = start + text.length;
  els.editor.setSelectionRange(next, next);
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

const chineseDigits = ["", "\u4e00", "\u4e8c", "\u4e09", "\u56db", "\u4e94", "\u516d", "\u4e03", "\u516b", "\u4e5d"];

function nextChineseNumber(value) {
  const map = new Map([["\u4e00", 1], ["\u4e8c", 2], ["\u4e09", 3], ["\u56db", 4], ["\u4e94", 5], ["\u516d", 6], ["\u4e03", 7], ["\u516b", 8], ["\u4e5d", 9], ["\u5341", 10]]);
  let number = map.get(value);
  if (!number) {
    const tenParts = value.split("\u5341");
    if (tenParts.length === 2) {
      const tens = tenParts[0] ? map.get(tenParts[0]) || 0 : 1;
      const ones = tenParts[1] ? map.get(tenParts[1]) || 0 : 0;
      number = tens * 10 + ones;
    }
  }
  if (!number || number >= 99) return null;
  const next = number + 1;
  if (next <= 10) return chineseDigits[next] || "\u5341";
  const tens = Math.floor(next / 10);
  const ones = next % 10;
  return `${tens === 1 ? "" : chineseDigits[tens]}\u5341${ones ? chineseDigits[ones] : ""}`;
}

function parseChineseNumber(value) {
  const map = new Map([["\u4e00", 1], ["\u4e8c", 2], ["\u4e09", 3], ["\u56db", 4], ["\u4e94", 5], ["\u516d", 6], ["\u4e03", 7], ["\u516b", 8], ["\u4e5d", 9], ["\u5341", 10]]);
  let number = map.get(value);
  if (!number) {
    const tenParts = value.split("\u5341");
    if (tenParts.length === 2) {
      const tens = tenParts[0] ? map.get(tenParts[0]) || 0 : 1;
      const ones = tenParts[1] ? map.get(tenParts[1]) || 0 : 0;
      number = tens * 10 + ones;
    }
  }
  return number || 0;
}

function numberToChinese(num) {
  if (num <= 0) return "";
  if (num <= 10) return chineseDigits[num] || "\u5341";
  if (num < 20) return `\u5341${chineseDigits[num - 10]}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${chineseDigits[tens]}\u5341${ones ? chineseDigits[ones] : ""}`;
  }
  return String(num);
}

function expandSequenceOnEnter(event) {
  if (event.key !== "Enter" || event.shiftKey || event.defaultPrevented) return false;
  const start = els.editor.selectionStart ?? 0;
  const end = els.editor.selectionEnd ?? start;
  if (start !== end) return false;
  const value = els.editor.value;
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const line = value.slice(lineStart, start);
  const arabic = line.match(/^(\s*)(?:##\s*)?(\d+)([.)、])(\s*)(.*)$/);
  const chinese = line.match(/^(\s*)(##\s*)?([一二三四五六七八九十百千]{1,6})([.)、])(\s*)(.*)$/);
  if (!arabic && !chinese) return false;

  event.preventDefault();

  const isArabic = !!arabic;
  const separator = isArabic ? arabic[3] : chinese[4];
  const indent = isArabic ? arabic[1] : chinese[1];
  const hasMd = isArabic ? (line.includes("##") ? "## " : "") : (chinese[2] || "");
  const currentNum = isArabic ? Number(arabic[2]) : parseChineseNumber(chinese[3]);

  if (!currentNum || currentNum <= 0) {
    const marker = isArabic ? `${indent}1${separator} ` : `${indent}${hasMd}一${separator} `;
    insertAtCursor(`\n${marker}`);
    return true;
  }

  const lines = value.split("\n");
  let headerLineIdx = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const ls = lines.slice(0, idx).reduce((acc, ll) => acc + ll.length + 1, 0);
    if (ls === lineStart) { headerLineIdx = idx; break; }
  }

  let parentHeadingLine = -1;
  for (let i = headerLineIdx - 1; i >= 0; i--) {
    const hMatch = lines[i].match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (hMatch && hMatch[2].length <= 3 && hMatch[1].length <= indent.length) {
      parentHeadingLine = i; break;
    }
    const cnMatch = lines[i].match(/^(\s*)(##\s*)?([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
    if (cnMatch && cnMatch[2] && cnMatch[1].length <= indent.length) {
      parentHeadingLine = i; break;
    }
    const numMatch = lines[i].match(/^(\s*)(\d{1,3})[、.．]\s*(.+)$/);
    if (numMatch) {
      const numLevel = Math.min(6, Math.max(3, numMatch[2].length + 2));
      if (numLevel < 6 && numMatch[1].length < indent.length) {
        parentHeadingLine = i; break;
      }
    }
  }

  const rows = [];
  for (let i = (parentHeadingLine >= 0 ? parentHeadingLine + 1 : 0); i < lines.length; i++) {
    const cl = lines[i];
    let m;
    if (isArabic) {
      m = cl.match(/^(\s*)(?:##\s*)?(\d+)([.)、])(.*)$/);
      if (m && m[1] === indent && m[3] === separator) {
        rows.push({ lineIndex: i, number: Number(m[2]), prefix: m[1], sep: m[3], rest: m[4], mdPrefix: cl.includes("##") ? "## " : "" });
      } else {
        const stop =
          (cl.match(/^(\s*)(#{1,6})\s/) && RegExp.$2.length <= 3 && RegExp.$1.length <= indent.length) ||
          (cl.match(/^(\s*)(##\s*)?[一二三四五六七八九十]{1,4}[、.．]/) && RegExp.$2 && RegExp.$1.length <= indent.length) ||
          (cl.match(/^(\s*)(\d{1,3})[、.．]/) && RegExp.$1.length < indent.length);
        if (stop) break;
      }
    } else {
      m = cl.match(/^(\s*)(##\s*)?([一二三四五六七八九十百千]{1,6})([.)、])(.*)$/);
      if (m && m[1] === indent && m[4] === separator) {
        const num = parseChineseNumber(m[3]);
        if (num > 0) rows.push({ lineIndex: i, number: num, prefix: m[1], sep: m[4], rest: m[5], mdPrefix: m[2] || "" });
      } else {
        const stop =
          (cl.match(/^(\s*)(##\s*)?[一二三四五六七八九十]{1,4}[、.．]/) && RegExp.$2 && RegExp.$1.length <= indent.length) ||
          (cl.match(/^(\s*)(#{1,6})\s/) && RegExp.$2.length <= 3 && RegExp.$1.length <= indent.length) ||
          (cl.match(/^(\s*)(\d{1,3})[、.．]/) && RegExp.$1.length < indent.length);
        if (stop) break;
      }
    }
  }

  let needRenumber = false;
  if (rows.length >= 1) {
    if (rows[0].number !== 1) {
      needRenumber = true;
    } else {
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].number !== i + 1) { needRenumber = true; break; }
      }
    }
  }

  if (needRenumber && rows.length > 0) {
    const targetMdPrefix = rows.some(r => r.mdPrefix) ? "## " : "";
    const newLines = lines.slice();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const newNumStr = isArabic ? String(i + 1) : numberToChinese(i + 1);
      const restTrimmed = row.rest.replace(/^\s+/, "");
      const sepSpace = restTrimmed.length ? (restTrimmed.startsWith(" ") ? restTrimmed : " " + restTrimmed) : " ";
      newLines[row.lineIndex] = `${row.prefix}${targetMdPrefix}${newNumStr}${row.sep}${sepSpace}`.trimEnd();
    }
    const newValue = newLines.join("\n");
    // 使用 CodeMirror 原生 dispatch 做原子替换，避免 value setter 导致光标跳动
    const oldDocLength = els.editor.value.length;
    try {
      els.editor.view?.dispatch?.({
        changes: { from: 0, to: oldDocLength, insert: newValue },
        selection: { anchor: start },
        scrollIntoView: true,
      });
    } catch (_) {
      els.editor.value = newValue;
    }
    let offset = 0;
    for (let i = 0; i < headerLineIdx; i++) offset += newLines[i].length + 1;
    offset += Math.min(start - lineStart, newLines[headerLineIdx].length);
    els.editor.setSelectionRange(offset, offset);
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    const nextMarker = isArabic ? `${indent}${rows.length + 1}${separator} ` : `${indent}${targetMdPrefix}${numberToChinese(rows.length + 1)}${separator} `;
    insertAtCursor(`\n${nextMarker}`);
    return true;
  }

  const nextNum = rows.length > 0 ? rows.length + 1 : (isArabic ? currentNum + 1 : (currentNum + 1));
  const nextMarker = isArabic
    ? `${indent}${nextNum}${separator} `
    : `${indent}${hasMd}${numberToChinese(nextNum)}${separator} `;
  insertAtCursor(`\n${nextMarker}`);
  return true;
}

function cursorInsideFence(value, position) {
  const before = value.slice(0, position);
  return (before.match(/```/g) || []).length % 2 === 1;
}

function shouldWrapPastedCode(text) {
  if (!text || text.includes("```")) return false;
  if (!text.includes("\n")) return false;
  // 超长文本交由 CodeMirror 原生粘贴，避免大事务插入异常导致整段丢失。
  if (text.length > 20000) return false;
  const lines = text.split("\n");
  if (lines.length < 3) return false;
  const KEYWORDS = /\b(function|const|let|var|class|import|export|return|interface|namespace|package|func|fn|require|module|SELECT|FROM|WHERE|def|public|private)\b/;
  const hasKeyword = KEYWORDS.test(text);
  const keywordHits = (text.match(KEYWORDS) || []).length;
  const hasStructure = /[{};]/.test(text) && /[{(]/.test(text);
  // 需同时命中关键字与结构特征，或关键字多次出现，才判定为代码；
  // 避免含 = / < 的长篇中文文案被误判为代码后整段丢失。
  return hasKeyword && (hasStructure || keywordHits >= 2);
}

function detectPastedCodeLanguage(source) {
  const text = String(source || "").trim();
  const lower = text.toLowerCase();
  if (!text) return "text";
  if (/^\s*(```|~~~)/.test(text)) return "text";
  if (/^\s*<!doctype\s+html|<html[\s>]|<\/(?:div|body|html)>/i.test(text)) return "html";
  if (/^\s*FROM\s+\S+\s+AS\s+\S+|^\s*RUN\s+|^\s*CMD\s+\[|^\s*EXPOSE\s+\d+/im.test(text)) return "dockerfile";
  if (/^\s*#\s*!\/bin\/(?:ba)?sh\b|\b(?:echo|printf)\s+['\"]?\$?[A-Z_]+/im.test(text)) return "bash";
  if (/\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|CREATE\s+TABLE|ALTER\s+TABLE)\b[\s\S]*\b(?:FROM|VALUES|WHERE|PRIMARY\s+KEY)\b/i.test(text)) return "sql";
  if (/^\s*(?:interface|type)\s+\w+\s*[{=]|\b(?:string|number|boolean)\[\]|:\s*(?:string|number|boolean)\b/.test(text)) return "typescript";
  if (/\b(?:const|let|var)\s+\w+\s*=|=>|\bconsole\.(?:log|error|warn)\s*\(|\b(?:function|async)\s+\w+\s*\(/.test(text)) return "javascript";
  if (/^\s*(?:def\s+\w+\s*\(|class\s+\w+\s*[:(]|from\s+\w+\s+import\s+|import\s+\w+|if\s+__name__\s*==|print\s*\()/m.test(text)) return "python";
  if (/\b(?:public\s+class|private\s+(?:static\s+)?(?:void|int|String)|System\.out\.|@Override)\b/.test(text)) return "java";
  if (/\b(?:using\s+System|namespace\s+\w+|Console\.WriteLine|public\s+partial\s+class)\b/.test(text)) return "csharp";
  if (/^\s*#include\s*[<\"]|\b(?:std::|printf\s*\(|int\s+main\s*\()/m.test(text)) return "cpp";
  if (/^\s*package\s+\w+|\bfunc\s+\w+\s*\(/m.test(text)) return "go";
  if (/\bfn\s+main\s*\(|\blet\s+mut\s+|\buse\s+std::/.test(text)) return "rust";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return "json";
  } catch { /* not JSON */ }
  if (/[.#]?[a-z][\w-]*(?:\s+[.#:]?[\w*-]+)*\s*\{/.test(text) && /\b[a-z-]+\s*:\s*[^;{}]+;/.test(text)) return "css";
  if (/^\s*(?:[-*]\s+|\w[\w -]*:\s+|---\s*$)/m.test(text) && /:\s+[^\n]+/.test(text)) return "yaml";
  if (/^\s*#{1,6}\s+|\[[^\]]+\]\(https?:\/\//m.test(text)) return "markdown";
  if (/\b(?:SELECT|FROM|WHERE)\b/i.test(lower)) return "sql";
  return "text";
}

/**
 * 检测 AI 生成内容是否为 HTML / Mermaid / 图表 JSON / 代码，
 * 若是则包裹为对应的 fenced code block，让 markdown-worker 以 iframe / 图表方式渲染。
 * 普通文本原样返回。
 */
function wrapAiContentForMarkdown(text) {
  const content = String(text || "").trim();
  if (!content) return text;
  // 已经是 fence 包裹的 → 原样返回
  if (/^```[\w-]*\n[\s\S]*?\n```$/.test(content)) return text;

  // —— Chart.js / ECharts JSON 图表：用 html-inline iframe 加载 CDN 渲染 ——
  const chartHtml = detectAndBuildChartHtml(content);
  if (chartHtml) return `\`\`\`html-inline\n${chartHtml}\n\`\`\``;

  // Mermaid 图表：含 graph / flowchart / sequenceDiagram / classDiagram / stateDiagram / gantt / pie / erDiagram / journey 等关键字
  const mermaidPatterns = [
    /^\s*(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram|gantt|pie|erDiagram|journey|timeline|mindmap)\b/i,
    /^\s*(requirementDiagram|gitGraph|c4Context|c4Container|c4Component|c4Dynamic|c4Deployment)\b/i,
  ];
  if (mermaidPatterns.some(p => p.test(content))) {
    return `\`\`\`mermaid\n${content}\n\`\`\``;
  }

  // Excalidraw：AI 很少生成，暂不支持（需要特殊 JSON 格式）

  // HTML 内容：完整 HTML 页面或包含显著 HTML 结构
  const htmlFullPattern = /^\s*<!doctype\s+html|<html[\s>]/i;
  const htmlRichPattern = /<(?:div|section|article|header|footer|nav|main|aside|table|form|svg|canvas|style|script|link|meta)[\s>]/i;
  const hasClosingHtml = /<\/(?:div|section|article|header|footer|nav|main|aside|table|form|svg|canvas|style|script|body|html)>/i;
  if (htmlFullPattern.test(content) || (htmlRichPattern.test(content) && hasClosingHtml.test(content))) {
    return `\`\`\`html-inline\n${content}\n\`\`\``;
  }

  // 含 <style> 或 <script> 标签的也视为 HTML 内容
  if (/<style[\s>]/i.test(content) || /<script[\s>]/i.test(content)) {
    return `\`\`\`html-inline\n${content}\n\`\`\``;
  }

  return text;
}

/**
 * 尝试检测 Chart.js / ECharts JSON 配置，并返回能直接渲染的完整 HTML 字符串。
 * 无法识别时返回 null。
 */
function detectAndBuildChartHtml(content) {
  // 必须是合法 JSON（可能前后夹杂少量注释/说明，先提取 JSON 对象）
  let jsonStr = content;
  // 尝试提取最外层的 { ... } JSON 对象（兼容前后有说明文本的情况）
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (jsonMatch) jsonStr = jsonMatch[0];

  let cfg;
  try {
    cfg = JSON.parse(jsonStr);
  } catch {
    return null;
  }
  if (!cfg || typeof cfg !== "object") return null;

  // Chart.js 识别：type + (data.labels + data.datasets) 或 常见图表类型
  const chartjsTypes = ["pie", "doughnut", "bar", "line", "radar", "polarArea", "bubble", "scatter"];
  const isChartjs =
    (typeof cfg.type === "string" && chartjsTypes.includes(cfg.type)) ||
    (cfg.data && Array.isArray(cfg.data.labels) && Array.isArray(cfg.data.datasets));

  // ECharts 识别：含 option / series / xAxis / yAxis / tooltip / legend 等关键字段
  const echartsKeys = ["series", "xAxis", "yAxis", "tooltip", "legend", "grid", "title", "visualMap", "dataset"];
  const echartsHitCount = echartsKeys.filter(k => cfg[k] !== undefined).length;
  const isECharts =
    (cfg.series && Array.isArray(cfg.series) && cfg.series.length > 0) ||
    (cfg.option && (cfg.option.series || cfg.option.xAxis)) ||
    echartsHitCount >= 2;

  if (isChartjs) {
    const configJson = JSON.stringify(cfg);
    return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Chart.js</title>
<script src="/vendor/chartjs/chart.umd.js"></script>
<style>html,body{margin:0;padding:12px;height:100%;box-sizing:border-box;font-family:Arial,sans-serif;background:#fff}#c{width:100%;height:calc(100vh - 24px);min-height:360px}</style>
</head>
<body>
<canvas id="c"></canvas>
<script>
try {
  const cfg = ${configJson};
  if (cfg.options) {
    cfg.options.responsive = true;
    cfg.options.maintainAspectRatio = false;
  } else {
    cfg.options = { responsive: true, maintainAspectRatio: false };
  }
  new Chart(document.getElementById('c'), cfg);
} catch (e) {
  document.body.innerHTML = '<pre style="color:#c00;padding:12px">' + String(e && e.message || e) + '<br>' + JSON.stringify(${configJson}, null, 2).slice(0, 800) + '</pre>';
}
</script>
</body>
</html>`;
  }

  if (isECharts) {
    // ECharts 优先使用 cfg.option（如果外层包了 option）
    const option = cfg.option ? cfg.option : cfg;
    const optionJson = JSON.stringify(option);
    return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>ECharts</title>
<script src="/vendor/echarts/echarts.min.js"></script>
<style>html,body{margin:0;padding:0;height:100%;background:#fff}#c{width:100%;height:100vh;min-height:420px}</style>
</head>
<body>
<div id="c"></div>
<script>
try {
  const chart = echarts.init(document.getElementById('c'));
  const opt = ${optionJson};
  chart.setOption(opt);
  window.addEventListener('resize', () => chart.resize());
} catch (e) {
  document.body.innerHTML = '<pre style="color:#c00;padding:12px">' + String(e && e.message || e) + '<br>' + JSON.stringify(${optionJson}, null, 2).slice(0, 800) + '</pre>';
}
</script>
</body>
</html>`;
  }

  return null;
}

function wrapSelection(before, after = before, placeholder = "text") {
  let start = els.editor.selectionStart ?? els.editor.value.length;
  let end = els.editor.selectionEnd ?? start;
  if (start === end && els.editor.value) {
    const lineStart = els.editor.value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const nextLine = els.editor.value.indexOf("\n", start);
    const lineEnd = nextLine === -1 ? els.editor.value.length : nextLine;
    if (lineEnd > lineStart) {
      start = lineStart;
      end = lineEnd;
    }
  }
  const selected = els.editor.value.slice(start, end) || placeholder;
  els.editor.setRangeText(before + selected + after, start, end);
  els.editor.focus();
  els.editor.setSelectionRange(start + before.length, start + before.length + selected.length);
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertDivider() {
  const cursor = els.editor.selectionEnd ?? els.editor.value.length;
  const nextLine = els.editor.value.indexOf("\n", cursor);
  const insertAt = nextLine === -1 ? els.editor.value.length : nextLine;
  const prefix = els.editor.value.slice(0, insertAt).endsWith("\n") ? "" : "\n";
  const value = `${prefix}---\n`;
  els.editor.setRangeText(value, insertAt, insertAt);
  const next = insertAt + value.length;
  els.editor.focus();
  els.editor.setSelectionRange(next, next);
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function selectedLineRange() {
  const value = els.editor.value;
  const start = els.editor.selectionStart ?? 0;
  const end = els.editor.selectionEnd ?? start;
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextBreak = value.indexOf("\n", effectiveEnd);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  return { value, start, end, lineStart, lineEnd };
}

function prefixSelectedLines(prefix) {
  const range = selectedLineRange();
  const selected = range.value.slice(range.lineStart, range.lineEnd);
  const lines = selected.split("\n");
  const next = lines.map((line, index) => {
    const value = typeof prefix === "function" ? prefix(line, index) : prefix;
    return `${value}${line}`;
  }).join("\n");
  els.editor.setRangeText(next, range.lineStart, range.lineEnd, "select");
  els.editor.focus();
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertMarkdownLink() {
  const start = els.editor.selectionStart ?? 0;
  const end = els.editor.selectionEnd ?? start;
  const label = els.editor.value.slice(start, end) || "链接文字";
  const markdown = `[${label}](https://)`;
  els.editor.setRangeText(markdown, start, end, "end");
  els.editor.focus();
  const urlStart = start + label.length + 3;
  els.editor.setSelectionRange(urlStart, urlStart + 8);
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertMarkdownTable() {
  const cursor = els.editor.selectionEnd ?? els.editor.value.length;
  const prefix = cursor > 0 && els.editor.value[cursor - 1] !== "\n" ? "\n\n" : "";
  const table = `${prefix}| 列 1 | 列 2 | 列 3 |\n| :--- | :---: | ---: |\n| 内容 | 内容 | 内容 |\n`;
  els.editor.setRangeText(table, cursor, cursor, "end");
  els.editor.focus();
  els.editor.setSelectionRange(cursor + prefix.length + 2, cursor + prefix.length + 5);
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

// 编辑模式预览中表格行/列扩展：根据预览按钮记录的起始行定位源码表格块，
// 改写 Markdown 后回填编辑器，保留光标位置。
function expandMarkdownTable(startLine, action) {
  const start = Number(startLine);
  if (!Number.isInteger(start) || start < 0) return;
  const value = els.editor.value;
  const lines = value.split("\n");
  if (start >= lines.length) return;
  let end = start;
  while (end < lines.length && splitMarkdownTableRow(lines[end]).length >= 2) end += 1;
  const tableLines = lines.slice(start, end);
  if (tableLines.length < 2) return;
  const rows = tableLines.map(splitMarkdownTableRow);
  const colCount = rows[0].length;
  let nextLines;
  if (action === "addRow") {
    const cells = Array.from({ length: colCount }, () => "内容");
    nextLines = [...tableLines, `| ${cells.join(" | ")} |`];
  } else if (action === "addCol") {
    nextLines = rows.map((cells, idx) => {
      const isDivider = idx === 1 && cells.every((c) => markdownTableAlignment(c));
      const extra = isDivider ? "---" : (idx === 0 ? "新列" : "内容");
      return `| ${[...cells, extra].join(" | ")} |`;
    });
  } else if (action === "removeCol") {
    if (colCount <= 1) return;
    nextLines = rows.map((cells) => `| ${cells.slice(0, -1).join(" | ")} |`);
  } else {
    return;
  }
  const blockStart = lines.slice(0, start).reduce((n, l) => n + l.length + 1, 0);
  const blockEnd = blockStart + lines.slice(start, end).join("\n").length;
  const replacement = nextLines.join("\n");
  // 保留编辑器与预览滚动位置，避免表格增删行列后预览跳转至文档尾部干扰编辑。
  const savedEditorTop = els.editor.scrollTop;
  const savedEditorLeft = els.editor.scrollLeft;
  const savedPreviewTop = els.preview.scrollTop;
  els.editor.setRangeText(replacement, blockStart, blockEnd);
  const next = blockStart + replacement.length;
  els.editor.setSelectionRange(next, next);
  els.editor.focus();
  els.editor.scrollTop = savedEditorTop;
  els.editor.scrollLeft = savedEditorLeft;
  els.preview.scrollTop = savedPreviewTop;
  requestAnimationFrame(() => {
    els.editor.scrollTop = savedEditorTop;
    els.editor.scrollLeft = savedEditorLeft;
    els.preview.scrollTop = savedPreviewTop;
  });
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
}

function moveSelectedLines(direction) {
  const range = selectedLineRange();
  const scrollTop = els.editor.scrollTop;
  const scrollLeft = els.editor.scrollLeft;
  const lines = range.value.split("\n");
  const startLine = range.value.slice(0, range.lineStart).split("\n").length - 1;
  const endLine = startLine + range.value.slice(range.lineStart, range.lineEnd).split("\n").length - 1;
  if ((direction < 0 && startLine === 0) || (direction > 0 && endLine >= lines.length - 1)) return false;
  const blockStart = lines.slice(0, startLine).reduce((total, line) => total + line.length + 1, 0);
  const relativeStart = range.start - blockStart;
  const relativeEnd = range.end - blockStart;
  const block = lines.splice(startLine, endLine - startLine + 1);
  const insertLine = direction < 0 ? startLine - 1 : startLine + 1;
  lines.splice(insertLine, 0, ...block);
  const nextValue = lines.join("\n");
  const nextBlockStart = lines.slice(0, insertLine).reduce((total, line) => total + line.length + 1, 0);
  els.editor.value = nextValue;
  els.editor.focus();
  els.editor.setSelectionRange(
    Math.max(0, nextBlockStart + relativeStart),
    Math.min(nextValue.length, nextBlockStart + relativeEnd),
  );
  els.editor.scrollTop = scrollTop;
  els.editor.scrollLeft = scrollLeft;
  requestAnimationFrame(() => {
    els.editor.scrollTop = scrollTop;
    els.editor.scrollLeft = scrollLeft;
  });
  state.secondaryCursors = [];
  els.editor.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

function applyFormat(format) {
  const color = els.textColor?.value || "#0f766e";
  const bg = els.bgColor?.value || "#fff3a3";
  const size = document.getElementById('fontSizeSelect')?.value || els.fontSize?.value || "16";
  // 插入 Obsidian 兼容 callout 高亮提示块：`> [!type] 标题\n> 内容行`
  // 若用户已选中多行，则每行前加 "> "，并在首行前插入类型标题行。
  function insertCallout(type, defaultTitle) {
    const range = selectedLineRange();
    const selected = range.value.slice(range.lineStart, range.lineEnd);
    const hasSelection = range.end > range.start || selected.trim().length > 0;
    const header = `> [!${type}] ${defaultTitle}`;
    let body;
    if (hasSelection) {
      body = selected.split("\n").map((l) => `> ${l}`).join("\n");
    } else {
      body = "> 在这里写内容";
    }
    const inserted = `${header}\n${body}`;
    const oldValue = range.value;
    const newValue = oldValue.slice(0, range.lineStart) + inserted + oldValue.slice(range.lineEnd);
    // 按项目规范优先走 CodeMirror 事务，避免长文档丢失
    let nextAnchor = range.lineStart + header.length + 2 + 2; // 光标定位到"在这里写内容"起始
    let nextHead = range.lineStart + header.length + 2 + 10;
    if (hasSelection) {
      nextAnchor = range.lineStart;
      nextHead = range.lineStart + inserted.length;
    }
    try {
      const view = els.editor.view;
      if (view && view.dispatch) {
        view.dispatch({
          changes: { from: range.lineStart, to: range.lineEnd, insert: inserted },
          selection: { anchor: nextAnchor, head: nextHead },
          scrollIntoView: true,
        });
        els.editor.value = newValue;
      } else {
        els.editor.value = newValue;
        els.editor.setSelectionRange?.(nextAnchor, nextHead);
      }
    } catch (_) {
      els.editor.value = newValue;
      els.editor.setSelectionRange?.(nextAnchor, nextHead);
    }
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    schedulePreviewUpdate({ immediate: true });
  }
  // 插入/包裹 HTML 原生折叠块（<details>），兼容现有 Markdown 渲染器。
  function insertDetailsFold() {
    const start = els.editor.selectionStart ?? els.editor.value.length;
    const end = els.editor.selectionEnd ?? start;
    const value = els.editor.value;
    const content = value.slice(start, end) || "在这里写折叠内容";
    const summary = "折叠标题";
    const inserted = `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;
    const newValue = value.slice(0, start) + inserted + value.slice(end);
    const summaryStart = start + `<details>\n<summary>`.length;
    const summaryEnd = summaryStart + summary.length;
    try {
      const view = els.editor.view;
      if (view && view.dispatch) {
        view.dispatch({
          changes: { from: start, to: end, insert: inserted },
          selection: { anchor: summaryStart, head: summaryEnd },
          scrollIntoView: true,
        });
        els.editor.value = newValue;
      } else {
        els.editor.value = newValue;
        els.editor.setSelectionRange?.(summaryStart, summaryEnd);
      }
    } catch (_) {
      els.editor.value = newValue;
      els.editor.setSelectionRange?.(summaryStart, summaryEnd);
    }
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    schedulePreviewUpdate({ immediate: true });
  }
  // 需求11：数学公式 — 块级公式 `$$...$$`
  function insertMathBlock() {
    const cursor = els.editor.selectionEnd ?? els.editor.value.length;
    const value = els.editor.value;
    const lineStart = value.lastIndexOf("\n", cursor - 1) + 1;
    const lineEnd = value.indexOf("\n", cursor);
    const insertAtStart = lineStart;
    const insertAtEnd = lineEnd === -1 ? value.length : lineEnd;
    const selected = value.slice(insertAtStart, insertAtEnd).trim();
    const content = selected || "E = mc^2";
    const block = `\n$$\n${content}\n$$\n`;
    const newValue = value.slice(0, insertAtStart) + block + value.slice(insertAtEnd);
    const anchor = insertAtStart + 3;
    const head = anchor + content.length;
    try {
      const view = els.editor.view;
      if (view && view.dispatch) {
        view.dispatch({
          changes: { from: insertAtStart, to: insertAtEnd, insert: block },
          selection: { anchor, head },
          scrollIntoView: true,
        });
        els.editor.value = newValue;
      } else {
        els.editor.value = newValue;
        els.editor.setSelectionRange?.(anchor, head);
      }
    } catch (_) {
      els.editor.value = newValue;
      els.editor.setSelectionRange?.(anchor, head);
    }
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    schedulePreviewUpdate({ immediate: true });
  }
  // 需求11：数学公式 — 行内公式 `$...$`
  function insertMathInline() {
    wrapSelection("$", "$", "x^2 + y^2");
  }
  // 需求11：数学公式 — LaTeX 模板
  function insertMathTemplate(type) {
    const templates = {
      fraction: "$\\frac{a}{b}$",
      sum: "$\\sum_{i=1}^{n} i$",
      integral: "$\\int_{a}^{b} f(x)\\,dx$",
      limit: "$\\lim_{x \\to \\infty}$",
      matrix: "$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$",
      piecewise: "$\\begin{cases} f(x) & \\text{if } x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}$",
    };
    const template = templates[type] || "$x$";
    const placeholderMap = {
      fraction: ["a", "b"],
      sum: ["i=1", "n"],
      integral: ["a", "b", "f(x)"],
      limit: ["x \\to \\infty"],
      matrix: ["a & b \\\\ c & d"],
      piecewise: ["f(x)", "x > 0"],
    };
    const placeholders = placeholderMap[type] || [];
    const selected = (els.editor.value.slice(
      els.editor.selectionStart ?? els.editor.value.length,
      els.editor.selectionEnd ?? els.editor.selectionStart ?? els.editor.value.length
    ) || "").trim();
    let finalText = template;
    if (selected && placeholders.length) {
      finalText = template.replace(placeholders[0], selected);
    }
    wrapSelection("", "", finalText);
  }
  // 需求12：插入图表代码块（Mermaid / Excalidraw）
  function insertChartBlock(lang, diagramType) {
    const mermaidTemplates = {
      flowchart: `flowchart TD\n    A[开始] --> B{判断}\n    B -->|是| C[执行操作]\n    B -->|否| D[结束]`,
      sequenceDiagram: `sequenceDiagram\n    participant U as 用户\n    participant S as 系统\n    U->>S: 发送请求\n    S-->>U: 返回响应`,
      gantt: `gantt\n    title 项目计划\n    dateFormat  YYYY-MM-DD\n    section 设计\n    需求分析 :a1, 2024-01-01, 7d\n    原型设计 :after a1, 5d\n    section 开发\n    编码实现 :2024-01-13, 14d`,
      pie: `pie title 用户来源\n    "搜索引擎" : 40\n    "直接访问" : 30\n    "社交媒体" : 20\n    "其他" : 10`,
      classDiagram: `classDiagram\n    class Animal {\n      +String name\n      +int age\n      +makeSound()\n    }\n    class Dog {\n      +String breed\n      +bark()\n    }\n    Animal <|-- Dog`,
      "stateDiagram-v2": `stateDiagram-v2\n    [*] --> 空闲\n    空闲 --> 运行: 启动\n    运行 --> 停止: 停止\n    停止 --> [*]`,
      erDiagram: `erDiagram\n    CUSTOMER ||--o{ ORDER : places\n    ORDER ||--|{ LINE-ITEM : contains\n    PRODUCT ||--o{ LINE-ITEM : includes`,
      journey: `journey\n    title 我的工作日\n    section 早晨\n      起床: 5: 用户\n      早餐: 4: 用户\n    section 工作\n      开会: 3: 用户\n      写代码: 5: 用户`,
      gitGraph: `gitGraph\n    commit id: "初始提交"\n    branch develop\n    checkout develop\n    commit id: "开发功能"\n    checkout main\n    merge develop\n    commit id: "合并发布"`,
      mindmap: `mindmap\n  root((思维导图))\n    核心功能\n      功能一\n      功能二\n    技术架构\n      前端\n      后端`,
      // architecture-beta 的 lexer 不支持中文标签（[中文]/(中文) 都会 lexer error），
      // 服务名只能用英文；%% 注释可用，圆柱形 [(DB)] 不支持。已用 mermaid@11.12.2 实测。
      "architecture-beta": `architecture-beta\n    %% 架构图暂不支持中文标签，服务名请用英文\n    group front\n    service ui[UI]\n    service state[State]\n    ui:R --> L:state\n    group back\n    service api[API]\n    service db[DB]\n    api:R --> L:db\n    ui:T --> B:api`,
    };
    // Excalidraw：打开轻量绘图编辑器，用户画完后生成 JSON 代码块插入。
    // 不再只是插入空模板 —— 让用户真正能用鼠标拖拽画图。
    if (lang === "excalidraw") {
      (async () => {
        const json = await openDrawEditor(null);
        if (!json) return; // 用户取消
        const block = `\n\`\`\`excalidraw\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`;
        insertBlockAtCursor(block);
      })();
      return;
    }
    // 通用：在光标所在行级位置插入 block 代码块，并把光标定位到代码块内
    function insertBlockAtCursor(block) {
      const cursor = els.editor.selectionEnd ?? els.editor.value.length;
      const source = els.editor.value;
      const lineStart = source.lastIndexOf("\n", cursor - 1) + 1;
      const lineEnd = source.indexOf("\n", cursor);
      const insertAtStart = lineStart;
      const insertAtEnd = lineEnd === -1 ? source.length : lineEnd;
      const newValue = source.slice(0, insertAtStart) + block + source.slice(insertAtEnd);
      const anchor = insertAtStart + 3;
      const head = anchor + (block.split("\n")[1]?.length || 0);
      try {
        const view = els.editor.view;
        if (view && view.dispatch) {
          view.dispatch({
            changes: { from: insertAtStart, to: insertAtEnd, insert: block },
            selection: { anchor, head },
            scrollIntoView: true,
          });
          els.editor.value = newValue;
        } else {
          els.editor.value = newValue;
          els.editor.setSelectionRange?.(anchor, head);
        }
      } catch (_) {
        els.editor.value = newValue;
        els.editor.setSelectionRange?.(anchor, head);
      }
      els.editor.dispatchEvent(new Event("input", { bubbles: true }));
      schedulePreviewUpdate({ immediate: true });
    }

    let block;
    {
      const template = mermaidTemplates[diagramType] || "flowchart TD\n  A[Start] --> B[End]";
      block = `\n\`\`\`mermaid\n${template}\n\`\`\`\n`;
    }
    insertBlockAtCursor(block);
  }
  // 代码块（fenced）：支持指定语言；有选区则包裹成代码块，无选区插入空模板。
  function insertCodeBlock(languageRaw) {
    const lang = (languageRaw || "plain").toLowerCase() === "plain" ? "" : (languageRaw || "");
    const cursor = els.editor.selectionEnd ?? els.editor.value.length;
    const start = els.editor.selectionStart ?? cursor;
    const source = els.editor.value;
    const hasSelection = start !== cursor && source.slice(start, cursor).trim().length > 0;
    const selected = hasSelection ? source.slice(start, cursor) : "在这里写代码";

    // 为避免 fence 被内容截断，如果选区内含有 ``` 就用 ~~~ 替代
    const hasTick = /```/.test(selected);
    const fence = hasTick ? "~~~" : "```";
    const open = `${fence}${lang}`;
    const close = `${fence}`;

    // 前后空行对齐（Markdown 要求 fence 独占一行，前后最好空行）
    let prefix = "";
    if (start > 0 && source[start - 1] !== "\n") prefix = "\n";
    if (start > 0 && source[start - 1] === "\n" && source[start - 2] !== "\n") prefix = "\n";
    let suffix = "\n";

    let block;
    if (hasSelection) {
      // 保留选区前后内容的换行
      block = `${prefix}${open}\n${selected}\n${close}${suffix}`;
    } else {
      block = `${prefix}${open}\n${selected}\n${close}${suffix}`;
    }
    const newValue = source.slice(0, start) + block + source.slice(cursor);
    const insertedLen = (prefix + open + "\n").length;
    const selAnchor = start + insertedLen;
    const selHead = selAnchor + selected.length;

    try {
      const view = els.editor.view;
      if (view && view.dispatch) {
        view.dispatch({
          changes: { from: start, to: cursor, insert: block },
          selection: { anchor: selAnchor, head: selHead },
          scrollIntoView: true,
        });
        els.editor.value = newValue;
      } else {
        els.editor.value = newValue;
        els.editor.setSelectionRange?.(selAnchor, selHead);
      }
    } catch (_) {
      els.editor.value = newValue;
      els.editor.setSelectionRange?.(selAnchor, selHead);
    }
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    schedulePreviewUpdate({ immediate: true });
  }
  // 插入目录大纲：遵循项目规范，用 headingId(title, idx+1) + 去重；
  // 存在 `(^|\n)\s*(##|#)\s*(目录|TOC)` 标题行则替换其后的列表，否则在合适位置插入新段落。
  function insertTableOfContents() {
    const source = els.editor.value || "";
    const outline = extractOutline(source);
    // 1. 生成 TOC 列表文本
    const used = new Map();
    const lines = [];
    outline.forEach((h, idx) => {
      const baseId = headingId(h.title, idx + 1);
      let id = baseId;
      // 重复 id 去重，与渲染锚点一致
      const n = used.get(id) || 0;
      if (n > 0) {
        id = `${baseId}-${n + 1}`;
        used.set(baseId, n + 1);
      } else {
        used.set(baseId, 1);
      }
      const indent = "  ".repeat(Math.max(0, h.level - 1));
      lines.push(`${indent}- [${h.title}](#${id})`);
    });
    const tocLines = lines.length
      ? lines.join("\n")
      : "- 暂无（请先添加标题）";
    const tocBlock = `## 目录\n\n${tocLines}\n`;
    // 2. 定位已有目录块
    const tocPattern = /(^|\n)(\s*)(##|#)\s*(目录|TOC)\b([^\n]*)\n/i;
    const normalized = source.replace(/\r\n/g, "\n");
    const existing = normalized.match(tocPattern);
    const oldLen = source.length;
    let finalContent;
    let selAnchor;
    let selHead;
    if (existing) {
      const blockStart = existing.index + existing[1].length; // 含开头换行则跳过
      const titleEnd = existing.index + existing[0].length;
      // 向后扫描直到下一个一级/二级标题或文档结束
      const rest = normalized.slice(titleEnd);
      // 匹配：空行 + 列表，然后遇到下一个非列表标题前停止
      // 简化：扫描连续缩进列表/空行直到遇到非列表的有效 Markdown 标题
      let scan = 0;
      const restLines = rest.split("\n");
      let contentLineCount = 0;
      for (let i = 0; i < restLines.length; i += 1) {
        const l = restLines[i];
        if (/^\s*$/.test(l)) {
          contentLineCount += 1;
          continue;
        }
        if (/^\s{0,3}[-*+]\s+/.test(l) || /^\s{1,}[-*+]\s+/.test(l)) {
          contentLineCount += 1;
          continue;
        }
        if (/^\s{0,3}\d+[.)]\s+/.test(l)) {
          contentLineCount += 1;
          continue;
        }
        break;
      }
      let blockEnd = titleEnd;
      for (let i = 0; i < contentLineCount; i += 1) {
        blockEnd += (restLines[i] || "").length + 1;
      }
      // 去掉 trailing \n
      while (blockEnd > titleEnd && normalized[blockEnd - 1] === "\n") blockEnd -= 1;
      finalContent = source.slice(0, blockStart) + tocBlock + source.slice(blockEnd);
      // 去掉可能多插入的空行：若插入段前后存在 3 个以上换行，适度压缩
      selAnchor = blockStart;
      selHead = blockStart + tocBlock.length;
    } else {
      // 3. 未找到现有目录：在 frontmatter 之后或文档开头插入；如果光标在标题下方，则在光标前插入
      let insertAt = 0;
      if (normalized.startsWith("---\n")) {
        const endIdx = normalized.indexOf("\n---\n", 4);
        if (endIdx !== -1) insertAt = Math.min(normalized.length, endIdx + 5);
      }
      // 如果用户光标/选区在 frontmatter 之后的文档正文区域，则优先插在光标位置
      const cursor = els.editor.selectionStart ?? 0;
      if (cursor >= insertAt) insertAt = cursor;
      const prefix = insertAt > 0 && source[insertAt - 1] !== "\n" ? "\n\n" : "";
      const suffix = insertAt < source.length && source[insertAt] !== "\n" ? "\n\n" : "\n";
      const injected = `${prefix}${tocBlock}${suffix}`;
      finalContent = source.slice(0, insertAt) + injected + source.slice(insertAt);
      selAnchor = insertAt + prefix.length;
      selHead = selAnchor + tocBlock.length;
    }
    try {
      const view = els.editor.view;
      if (view && view.dispatch) {
        view.dispatch({
          changes: { from: 0, to: oldLen, insert: finalContent },
          selection: { anchor: selAnchor, head: selHead },
          scrollIntoView: true,
        });
        els.editor.value = finalContent; // 二次同步 bridge
      } else {
        els.editor.value = finalContent;
        els.editor.setSelectionRange?.(selAnchor, selHead);
      }
    } catch (_) {
      els.editor.value = finalContent;
      els.editor.setSelectionRange?.(selAnchor, selHead);
    }
    state.currentContent = finalContent;
    updateLargeDocumentState(finalContent);
    els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    schedulePreviewUpdate({ immediate: true, forceContent: finalContent });
    showToast("已生成目录大纲");
  }
  const actions = {
    h1: () => prefixSelectedLines("# "),
    h2: () => prefixSelectedLines("## "),
    h3: () => prefixSelectedLines("### "),
    bold: () => wrapSelection("**", "**"),
    italic: () => wrapSelection("*", "*"),
    underline: () => wrapSelection("++", "++"),
    strike: () => wrapSelection("~~", "~~"),
    highlight: () => wrapSelection("==", "=="),
    code: () => wrapSelection("`", "`", "code"),
    link: () => insertMarkdownLink(),
    quote: () => prefixSelectedLines("> "),
    ul: () => prefixSelectedLines("- "),
    ol: () => prefixSelectedLines((line, index) => `${index + 1}. `),
    task: () => prefixSelectedLines("- [ ] "),
    table: () => insertMarkdownTable(),
    color: () => wrapSelection(`{color:${color}|`, "}"),
    bg: () => wrapSelection(`{bg:${bg}|`, "}"),
    size: () => wrapSelection(`{size:${size}|`, "}"),
    hr: () => insertDivider(),
    // 需求10：高亮提示块 callout
    tip: () => insertCallout("tip", "提示"),
    warning: () => insertCallout("warning", "警告"),
    note: () => insertCallout("note", "备注"),
    important: () => insertCallout("important", "重要"),
    caution: () => insertCallout("caution", "注意"),
    // 需求10：目录大纲
    toc: () => insertTableOfContents(),
    // 需求10：折叠块
    details: () => insertDetailsFold(),
    // 需求11：数学公式
    "block-math": () => insertMathBlock(),
    "inline-math": () => insertMathInline(),
    "math-fraction": () => insertMathTemplate("fraction"),
    "math-sum": () => insertMathTemplate("sum"),
    "math-integral": () => insertMathTemplate("integral"),
    "math-limit": () => insertMathTemplate("limit"),
    "math-matrix": () => insertMathTemplate("matrix"),
    "math-piecewise": () => insertMathTemplate("piecewise"),
    // 需求12：插入图表（Mermaid / Excalidraw）
    "chart-excalidraw": () => insertChartBlock("excalidraw"),
    "chart-flowchart": () => insertChartBlock("mermaid", "flowchart"),
    "chart-sequence": () => insertChartBlock("mermaid", "sequenceDiagram"),
    "chart-gantt": () => insertChartBlock("mermaid", "gantt"),
    "chart-pie": () => insertChartBlock("mermaid", "pie"),
    "chart-class": () => insertChartBlock("mermaid", "classDiagram"),
    "chart-state": () => insertChartBlock("mermaid", "stateDiagram-v2"),
    "chart-entity": () => insertChartBlock("mermaid", "erDiagram"),
    "chart-journey": () => insertChartBlock("mermaid", "journey"),
    "chart-git": () => insertChartBlock("mermaid", "gitGraph"),
    "chart-mindmap": () => insertChartBlock("mermaid", "mindmap"),
    "chart-architecture": () => insertChartBlock("mermaid", "architecture-beta"),
    // 代码块：按语言插入 fenced 代码块（```xxx ... ```）
    "codeblock-plain": () => insertCodeBlock("plain"),
    "codeblock-javascript": () => insertCodeBlock("javascript"),
    "codeblock-typescript": () => insertCodeBlock("typescript"),
    "codeblock-python": () => insertCodeBlock("python"),
    "codeblock-java": () => insertCodeBlock("java"),
    "codeblock-php": () => insertCodeBlock("php"),
    "codeblock-c": () => insertCodeBlock("c"),
    "codeblock-cpp": () => insertCodeBlock("cpp"),
    "codeblock-csharp": () => insertCodeBlock("csharp"),
    "codeblock-go": () => insertCodeBlock("go"),
    "codeblock-rust": () => insertCodeBlock("rust"),
    "codeblock-ruby": () => insertCodeBlock("ruby"),
    "codeblock-kotlin": () => insertCodeBlock("kotlin"),
    "codeblock-swift": () => insertCodeBlock("swift"),
    "codeblock-lua": () => insertCodeBlock("lua"),
    "codeblock-r": () => insertCodeBlock("r"),
    "codeblock-scala": () => insertCodeBlock("scala"),
    "codeblock-perl": () => insertCodeBlock("perl"),
    "codeblock-html": () => insertCodeBlock("html"),
    "codeblock-css": () => insertCodeBlock("css"),
    "codeblock-scss": () => insertCodeBlock("scss"),
    "codeblock-vue": () => insertCodeBlock("vue"),
    "codeblock-react": () => insertCodeBlock("jsx"),
    "codeblock-sql": () => insertCodeBlock("sql"),
    "codeblock-mysql": () => insertCodeBlock("mysql"),
    "codeblock-bash": () => insertCodeBlock("bash"),
    "codeblock-cmd": () => insertCodeBlock("cmd"),
    "codeblock-powershell": () => insertCodeBlock("powershell"),
    "codeblock-docker": () => insertCodeBlock("dockerfile"),
    "codeblock-nginx": () => insertCodeBlock("nginx"),
    "codeblock-json": () => insertCodeBlock("json"),
    "codeblock-yaml": () => insertCodeBlock("yaml"),
    "codeblock-xml": () => insertCodeBlock("xml"),
    "codeblock-toml": () => insertCodeBlock("toml"),
    "codeblock-csv": () => insertCodeBlock("text"),
    "codeblock-ini": () => insertCodeBlock("ini"),
    "codeblock-markdown": () => insertCodeBlock("markdown"),
    "codeblock-diff": () => insertCodeBlock("diff"),
    "codeblock-makefile": () => insertCodeBlock("makefile"),
    "codeblock-cmake": () => insertCodeBlock("cmake"),
    clearFormat: () => {
      let start = els.editor.selectionStart ?? els.editor.value.length;
      let end = els.editor.selectionEnd ?? start;
      if (start === end) {
        const lineStart = els.editor.value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
        const nextLine = els.editor.value.indexOf("\n", start);
        const lineEnd = nextLine === -1 ? els.editor.value.length : nextLine;
        if (lineEnd > lineStart) {
          start = lineStart;
          end = lineEnd;
        } else {
          return;
        }
      }
      let selected = els.editor.value.slice(start, end);
      if (!selected) return;
      selected = selected.replace(/\*\*([^*]+?)\*\*/g, "$1");
      selected = selected.replace(/\*([^*]+?)\*/g, "$1");
      selected = selected.replace(/\+\+(.+?)\+\+/g, "$1");
      selected = selected.replace(/~~(.+?)~~/g, "$1");
      selected = selected.replace(/==(.+?)==/g, "$1");
      selected = selected.replace(/`([^`]+?)`/g, "$1");
      selected = selected.replace(/\{color:[^|}]+\|([^}]+?)\}/g, "$1");
      selected = selected.replace(/\{bg:[^|}]+\|([^}]+?)\}/g, "$1");
      selected = selected.replace(/\{size:[^|}]+\|([^}]+?)\}/g, "$1");
      els.editor.setRangeText(selected, start, end);
      els.editor.focus();
      els.editor.setSelectionRange(start, start + selected.length);
      els.editor.dispatchEvent(new Event("input", { bubbles: true }));
    },
  };
  actions[format]?.();
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function createBoundedImageBitmap(source, maxSide) {
  try {
    return await createImageBitmap(source, {
      resizeWidth: Math.max(1, Math.round(maxSide)),
      resizeQuality: "high",
    });
  } catch {
    return createImageBitmap(source);
  }
}

async function compressImage(file) {
  const bitmap = await createBoundedImageBitmap(file, 1600);
  const maxSide = 1600;
  const ratio = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
  canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
  const ctx = canvas.getContext("2d", { alpha: true });
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.82));
  bitmap.close?.();
  canvas.width = 1;
  canvas.height = 1;
  return blob || file;
}

async function handleEditorPaste(event) {
  const image = [...(event.clipboardData?.items || [])]
    .find((item) => item.kind === "file" && item.type.startsWith("image/"))
    ?.getAsFile();
  if (image) {
    event.preventDefault();
    try {
      const compressed = await compressImage(image);
      const dataUrl = await blobToDataUrl(compressed);
      const targetWorkspaceId = resolveScreenshotWorkspaceId();
      const uploaded = await api.post("/api/asset", {
        dataUrl,
        name: `screenshot-${Date.now()}.webp`,
        workspaceId: targetWorkspaceId || undefined,
      });
      if (!uploaded || !uploaded.markdown) {
        throw new Error("服务器返回格式异常（缺少 markdown 字段）");
      }
      insertAtCursor(`\n${uploaded.markdown}\n`);
      if (!state.previewVisible) setPreviewVisible(true, { automatic: true });
      schedulePreviewUpdate({ immediate: true });
    } catch (e) {
      showToast(`粘贴截图失败：${e.message || e}`);
    }
    return;
  }
  const textValue = event.clipboardData?.getData("text/plain") || "";
  const cursor = els.editor.selectionStart ?? 0;
  if (shouldWrapPastedCode(textValue) && !cursorInsideFence(els.editor.value, cursor)) {
    event.preventDefault();
    const language = detectPastedCodeLanguage(textValue);
    insertAtCursor(`\n\`\`\`${language}\n${textValue.trim()}\n\`\`\`\n`);
  }
}

function resolveScreenshotWorkspaceId() {
  const mode = localStorage.getItem("screenshotSaveLocation") || "workspace";
  // Extract workspace id from path — can be separated by ":" OR "/"
  // e.g. "ws_6c24c9ac:/xxx/xxx.md"  →  "ws_6c24c9ac"
  // e.g. "ws_6c24c9ac/pon/xxx.md"   →  "ws_6c24c9ac"
  function extractWsId(path) {
    if (!path) return "";
    // splitWorkspaceRef returns { id: everything-before-:, relative } or { id: whole, relative: "" }
    const ref = splitWorkspaceRef(path);
    if (ref.id && !ref.relative) {
      // No colon separator → path itself might be "ws_id/relative" → extract first segment
      const slashIdx = ref.id.indexOf("/");
      if (slashIdx > 0) return ref.id.slice(0, slashIdx);
    }
    return ref.id || "";
  }

  let result = "";
  if (mode === "default") {
    const d = state.defaultWorkspaceId;
    if (d && d !== "default") result = d;
    else if (d === "default") result = "default";
  } else {
    const fromPath = extractWsId(state.currentPath);
    if (fromPath) result = fromPath;
    else if (state.activeWorkspaceId) {
      const a = extractWsId(state.activeWorkspaceId);
      if (a) result = a;
    }
    if (!result && state.defaultWorkspaceId) result = state.defaultWorkspaceId;
  }
  console.log("[截图] resolveScreenshotWorkspaceId →", {
    mode, currentPath: state.currentPath, activeWs: state.activeWorkspaceId,
    defaultWs: state.defaultWorkspaceId, result
  });
  return result;
}

async function handleVideoUpload(file) {
  if (!file) return;
  if (!file.type.startsWith("video/")) {
    showToast("请选择视频文件");
    return;
  }
  // 视频文件通常较大，先检查是否超过 200MB 提示用户
  if (file.size > 200 * 1024 * 1024) {
    if (!confirm(`视频文件较大（${formatFileSizeLocal(file.size)}），上传可能需要一些时间，是否继续？`)) return;
  }
  const targetWorkspaceId = resolveScreenshotWorkspaceId();
  showToast(`正在读取视频文件（${formatFileSizeLocal(file.size)}）…`);
  try {
    // 读取文件为 base64（dataURL），与后端 Json<UploadVideoRequest> 格式匹配
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    // 从 dataURL 中提取纯 base64 数据
    const commaIdx = dataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? dataUrl.substring(commaIdx + 1) : dataUrl;

    showToast(`正在上传视频（${formatFileSizeLocal(file.size)}）…`);
    const payload = {
      filename: file.name,
      base64: base64,
    };
    if (targetWorkspaceId) payload.workspaceId = targetWorkspaceId;

    // 使用统一 api 封装（支持 HTTP + Tauri IPC 双通道，避免裸 fetch 在 IPC 模式下 "Failed to fetch"）
    const result = await api.post("/api/upload-video", payload);
    if (!result.ok) {
      throw new Error(result.error || "上传失败");
    }
    // 后端返回 url，前端生成 markdown 语法
    const markdown = `![${file.name}](${result.url})`;
    insertAtCursor(`\n${markdown}\n`);
    if (!state.previewVisible) setPreviewVisible(true, { automatic: true });
    schedulePreviewUpdate({ immediate: true });
    const sizeStr = result.size ? formatFileSizeLocal(result.size) : formatFileSizeLocal(file.size);
    const compressHint = result.compressed ? "，已自动压缩" : "";
    showToast(`视频已插入（${sizeStr}${compressHint}）`);
  } catch (e) {
    showToast(`视频上传失败：${e.message}`);
  }
}

function formatFileSizeLocal(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 1 ? 2 : 1)} ${units[i]}`;
}

// ── 屏幕区域捕获（Alt+A 截图 / Alt+M 录屏） ─────────────────────────

/**
 * 弹出全屏遮罩让用户拖拽框选矩形区域。
 * @param {string} [fullscreenDataUrl] 可选：Rust 原生捕获的全屏截图 dataURL，
 *   用作遮罩层底图让用户看到真实屏幕；不传则用半透明黑色遮罩。
 * @returns {Promise<{x:number,y:number,w:number,h:number}|null>} CSS 像素坐标；ESC 取消返回 null
 */
function captureRegion(fullscreenDataUrl) {
  return new Promise(async (resolve) => {
    // 加载全屏背景图
    let bgImg = null;
    if (fullscreenDataUrl) {
      bgImg = new Image();
      try {
        await new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error("bg 10s timeout")), 10000);
          bgImg.onload = () => { clearTimeout(t); res(); };
          bgImg.onerror = (e) => { clearTimeout(t); rej(e); };
          bgImg.src = fullscreenDataUrl;
        });
      } catch (e) {
        console.error("[captureRegion] 加载背景失败:", e);
        fullscreenDataUrl = null;
        bgImg = null;
      }
    }

    const overlay = document.createElement("div");
    overlay.className = "capture-overlay" + (fullscreenDataUrl ? " has-bg" : "");
    overlay.innerHTML = `
      ${fullscreenDataUrl ? `<img class="capture-fullscreen-bg" src="${fullscreenDataUrl}" alt="" />` : ""}
      <canvas class="capture-canvas"></canvas>
      <div class="capture-hint">拖拽框选区域 · ESC 取消</div>
      <div class="capture-tooltip" style="display:none"></div>
    `;
    document.body.appendChild(overlay);

    const canvas = overlay.querySelector(".capture-canvas");
    const tooltip = overlay.querySelector(".capture-tooltip");
    const hint = overlay.querySelector(".capture-hint");
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    const ctx = canvas.getContext("2d");

    let startX = 0, startY = 0, curX = 0, curY = 0, dragging = false;
    let selectedRect = null;

    const rect = () => {
      const x = Math.min(startX, curX), y = Math.min(startY, curY);
      const w = Math.abs(curX - startX), h = Math.abs(curY - startY);
      return { x, y, w, h };
    };

    const draw = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!dragging && curX === 0) return;
      const r = rect();
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.clearRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = "#22d3ee";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(r.x + 1, r.y + 1, r.w - 2, r.h - 2);
      ctx.setLineDash([]);
      tooltip.style.display = "block";
      tooltip.textContent = `${Math.round(r.w)} × ${Math.round(r.h)} px`;
      tooltip.style.left = Math.max(8, r.x) + "px";
      tooltip.style.top = Math.max(8, r.y - 28) + "px";
    };

    const removeOverlay = () => {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    };

    const removeSelectionListeners = () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.removeEventListener("keydown", onSelectionKey, true);
    };

    const onDown = (e) => {
      if (e.target.closest(".annotation-toolbar") || e.target.closest(".anno-text-input") ||
          e.target.closest(".capture-btn")) return;
      e.preventDefault();
      selectedRect = null;
      // 移除可能存在的标注工具栏
      const oldTb = overlay.querySelector(".annotation-toolbar");
      if (oldTb) oldTb.remove();
      const oldAnno = overlay.querySelector(".annotation-canvas");
      if (oldAnno) oldAnno.remove();
      hint.style.display = "block";
      hint.textContent = "拖拽框选区域 · ESC 取消";
      startX = curX = e.clientX;
      startY = curY = e.clientY;
      dragging = true;
      draw();
    };
    const onMove = (e) => {
      curX = e.clientX; curY = e.clientY;
      if (dragging) draw();
    };
    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      const r = rect();
      if (r.w < 4 || r.h < 4) { draw(); return; }
      selectedRect = { x: r.x, y: r.y, w: r.w, h: r.h };
      draw();
      hint.style.display = "none";

      // 移除选区事件，启动标注编辑器
      removeSelectionListeners();

      if (fullscreenDataUrl && bgImg) {
        // 有背景图 → 启动标注编辑器（对标微信截图）
        const dpr = window.devicePixelRatio || 1;
        createScreenshotEditor(overlay, bgImg, selectedRect, dpr, {
          onConfirm: (action, annotationCanvas) => {
            removeOverlay();
            resolve({ ...selectedRect, action: action || "copy", annotationCanvas });
          },
          onCancel: () => {
            removeOverlay();
            resolve(null);
          },
          onOcr: async (base64) => {
            try {
              const resp = await fetch("/api/screenshot/ocr", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ image: base64 }),
              });
              const data = await resp.json();
              const text = data.text || (data.data && data.data.text) || "";
              showOcrResult(text);
            } catch (err) {
              showToast("OCR 失败：" + (err.message || String(err)));
            }
          }
        });
      } else {
        // 无背景图 → 简单工具栏
        showSimpleToolbar();
      }
    };
    const onSelectionKey = (e) => {
      if (e.key === "Escape") { removeSelectionListeners(); removeOverlay(); resolve(null); }
    };

    function showSimpleToolbar() {
      const tb = document.createElement("div");
      tb.className = "capture-toolbar";
      tb.style.display = "flex";
      tb.innerHTML = `
        <button type="button" class="capture-btn capture-btn-copy">📋 复制</button>
        <button type="button" class="capture-btn capture-btn-save">💾 保存</button>
        <button type="button" class="capture-btn capture-btn-cancel">✕</button>
      `;
      overlay.appendChild(tb);
      const btnW = 200, btnH = 36;
      let left = selectedRect.x + selectedRect.w - btnW;
      let top = selectedRect.y + selectedRect.h + 6;
      if (top + btnH > window.innerHeight) top = selectedRect.y - btnH - 6;
      if (left < 4) left = 4;
      if (left + btnW > window.innerWidth) left = window.innerWidth - btnW - 4;
      tb.style.left = left + "px";
      tb.style.top = top + "px";
      tb.querySelector(".capture-btn-copy").addEventListener("click", (e) => { e.stopPropagation(); removeOverlay(); resolve({ ...selectedRect, action: "copy" }); });
      tb.querySelector(".capture-btn-save").addEventListener("click", (e) => { e.stopPropagation(); removeOverlay(); resolve({ ...selectedRect, action: "save" }); });
      tb.querySelector(".capture-btn-cancel").addEventListener("click", (e) => { e.stopPropagation(); removeOverlay(); resolve(null); });
      // 重新绑定 ESC
      document.addEventListener("keydown", function esc(e) {
        if (e.key === "Escape") { document.removeEventListener("keydown", esc, true); removeOverlay(); resolve(null); }
        else if (e.key === "Enter") { document.removeEventListener("keydown", esc, true); removeOverlay(); resolve({ ...selectedRect, action: "copy" }); }
      }, true);
    }

    document.addEventListener("mousedown", onDown);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("keydown", onSelectionKey, true);
  });
}

/** 显示 OCR 识别结果弹窗 */
function showOcrResult(text) {
  const modal = document.createElement("div");
  modal.className = "ocr-result-modal";
  modal.innerHTML = `
    <div class="ocr-result-box">
      <div class="ocr-result-header">
        <span>文字识别结果</span>
        <button type="button" class="ocr-result-close">✕</button>
      </div>
      <textarea class="ocr-result-text" readonly></textarea>
      <div class="ocr-result-actions">
        <button type="button" class="ocr-result-copy">复制文字</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  const ta = modal.querySelector(".ocr-result-text");
  ta.value = text || "（未识别到文字）";
  modal.querySelector(".ocr-result-close").addEventListener("click", () => modal.remove());
  modal.querySelector(".ocr-result-copy").addEventListener("click", () => {
    navigator.clipboard.writeText(ta.value).then(() => showToast("已复制到剪贴板"));
  });
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
}

/** 用 Tauri dialog 保存 Blob，降级用 <a download> */
async function saveBlobWithDialog(blob, defaultName) {
  const ext = defaultName.split(".").pop() || "bin";
  // blob 原始大小超过 150MB 时，base64 后超 200MB，直接降级浏览器下载
  if (blob.size > 150 * 1024 * 1024) {
    console.warn("[saveBlobWithDialog] 文件过大（" + Math.round(blob.size / 1024 / 1024) + "MB），降级浏览器下载");
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = defaultName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast("文件较大，已用浏览器下载保存");
    return true;
  }
  // 优先用原生 dialog（HTTP 模式也走 Rust handler）
  try {
    // 用 FileReader 生成 base64（避免 btoa 对大文件逐字节拼接导致性能崩溃）
    const b64 = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).replace(/^data:[^;]*;base64,/, ""));
      fr.onerror = () => reject(fr.error || new Error("FileReader failed"));
      fr.readAsDataURL(blob);
    });
    const res = await fetch("/api/export/save-as", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultName: defaultName,
        extensions: [ext],
        dataBase64: b64,
      }),
    });
    if (res.ok) {
      const json = await res.json();
      // json.ok=true, json.data.path=绝对路径
      if (json.data && json.data.path) { showToast("已保存到 " + json.data.path); return true; }
    }
  } catch (_) {}
  // 降级：浏览器 <a download>
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = defaultName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast("已下载（浏览器保存对话框）");
  return true;
}

/**
 * 区域截图。
 * @param {string} [fullscreenDataUrl] 可选：Rust 原生捕获的全屏 PNG dataURL（零弹窗，推荐）
 */
async function startRegionScreenshot(fullscreenDataUrl) {
  if (state.captureActive) { showToast("正在处理上一次操作，请先完成或按 ESC 取消"); return; }
  state.captureActive = true;
  try {
    // 路径 1：Rust 全局快捷键触发，已经有全屏图 → 零弹窗
    if (fullscreenDataUrl) {
      const region = await captureRegion(fullscreenDataUrl);
      if (!region) { showToast("已取消"); return; }

      // Rust 返回物理像素 PNG，CSS 坐标 → 物理像素
      const dpr = window.devicePixelRatio || 1;
      const scale = dpr;
      const sx = Math.round(region.x * scale);
      const sy = Math.round(region.y * scale);
      const sw = Math.max(1, Math.round(region.w * scale));
      const sh = Math.max(1, Math.round(region.h * scale));

      const img = new Image();
      img.crossOrigin = "anonymous";
      await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("timeout 10s")), 10000);
        img.onload = () => { clearTimeout(t); res(); };
        img.onerror = (e) => { clearTimeout(t); rej(e); };
        img.src = fullscreenDataUrl;
      });

      const canvas = document.createElement("canvas");
      canvas.width = sw; canvas.height = sh;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      // 叠加标注画布（从 CSS 坐标缩放到物理像素）
      if (region.annotationCanvas) {
        ctx.drawImage(region.annotationCanvas, region.x, region.y, region.w, region.h, 0, 0, sw, sh);
      }

      const action = region.action || "copy";
      await new Promise((res) => canvas.toBlob(async (blob) => {
        if (!blob) { showToast("截图生成失败"); res(); return; }
        await handleScreenshotBlob(blob, action);
        res();
      }, "image/png"));
      return;
    }

    // 路径 2：JS keydown 直接触发 → getDisplayMedia（会弹窗让用户选屏幕/窗口）
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast("当前环境不支持屏幕捕获，请升级 WebView2");
      return;
    }
    showToast("请选择要截取的屏幕或窗口…");
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const track = stream.getVideoTracks()[0];
    if (!track) { showToast("未捕获到屏幕画面"); stream.getTracks().forEach(t => t.stop()); return; }

    const region = await captureRegion(null);
    if (!region) { stream.getTracks().forEach(t => t.stop()); showToast("已取消"); return; }

    const video = document.createElement("video");
    video.srcObject = stream;
    video.width = track.getSettings().width;
    video.height = track.getSettings().height;
    video.muted = true;
    await video.play();

    const vw = video.videoWidth, vh = video.videoHeight;
    const sx = region.x * (vw / window.innerWidth);
    const sy = region.y * (vh / window.innerHeight);
    const sw = region.w * (vw / window.innerWidth);
    const sh = region.h * (vh / window.innerHeight);

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(sw); canvas.height = Math.round(sh);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

    stream.getTracks().forEach(t => t.stop());
    video.remove();

    const action = region.action || "save";
    await new Promise((res) => canvas.toBlob(async (blob) => {
      if (!blob) { showToast("截图生成失败"); res(); return; }
      await handleScreenshotBlob(blob, action);
      res();
    }, "image/png"));
  } catch (e) {
    showToast("截图失败：" + (e?.message || String(e)));
  } finally {
    state.captureActive = false;
  }
}

/**
 * 处理截图 Blob：根据 action 决定复制到剪贴板 / 保存到文件 / 两者
 * @param {Blob} blob PNG blob
 * @param {"copy"|"save"|"both"} action copy=复制到剪贴板, save=保存到文件, both=两者
 */
async function handleScreenshotBlob(blob, action) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = `screenshot_${ts}.png`;
  let copied = false;
  let saved = false;

  // 无论什么 action，都复制到剪贴板（对标微信截图：保存时也复制）
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      copied = true;
    } else {
      console.warn("[screenshot] 浏览器不支持 ClipboardItem");
    }
  } catch (e) {
    console.error("[screenshot] 复制到剪贴板失败:", e);
  }

  // action=save 或 both 时，额外保存到文件
  if (action === "save" || action === "both" || !copied) {
    try {
      await saveBlobWithDialog(blob, name);
      saved = true;
    } catch (e) {
      showToast("保存失败：" + (e?.message || String(e)));
    }
  }

  // 提示
  if (copied && saved) { showToast("已复制到剪贴板，可粘贴使用；已保存到文件"); }
  else if (copied) { showToast("已复制到剪贴板，可粘贴使用"); }
  else if (saved) { showToast("已保存到文件"); }
}

/**
 * 区域录屏（支持原生零弹窗和 getDisplayMedia 两种模式）
 * @param {boolean} [useNative] true=Rust xcap DXGI 零弹窗（Tauri 推荐），false=getDisplayMedia 弹窗（HTTP 降级）
 */
async function startRegionRecording(useNative) {
  if (state.captureActive) { showToast("正在处理上一次操作，请先完成或按 ESC 取消"); return; }
  state.captureActive = true;
  try {
    if (!window.MediaRecorder) {
      showToast("当前环境不支持录屏（缺少 MediaRecorder API）");
      return;
    }

    // ── 路径 1：原生录屏（零弹窗，Tauri 环境 xcap DXGI） ──
    if (useNative && window.__TAURI__?.core?.invoke) {
      // 先弹出遮罩让用户选区域（全屏遮罩背景 = 当前屏幕；等 Rust 开始录屏后再弹真实帧）
      // 用一个纯色遮罩 + 区域选择；实际帧从 native-record-frame 事件来
      const dpr = window.devicePixelRatio || 1;
      const region = await captureRegion();
      if (!region) { showToast("已取消"); state.captureActive = false; return; }

      // 通知 Rust 开始原生录屏（DXGI Desktop Duplication），并下发选区：
      // 后端只编码选区（物理像素），避免全屏帧每次数 MB 的 IPC 开销导致帧率崩溃
      try {
        await window.__TAURI__.core.invoke("api_start_native_record", {
          region: { x: region.x, y: region.y, w: region.w, h: region.h, dpr },
        });
      } catch (e) {
        showToast("原生录屏启动失败，降级弹窗模式：" + (e?.message || String(e)));
        state.captureActive = false;
        // 降级走 getDisplayMedia
        await startRegionRecording(false);
        return;
      }

      // 初始化 offscreen Canvas + MediaRecorder
      if (!_startNativeRecord(region, dpr)) {
        await window.__TAURI__.core.invoke("api_stop_native_record").catch(()=>{});
        state.captureActive = false; return;
      }

      // 录屏提示条
      const hint = document.createElement("div");
      hint.className = "capture-recording-hint";
      hint.innerHTML = '<span class="capture-recording-dot"></span> 录屏中… 按 ESC 停止 <span class="capture-recording-time" style="margin-left:12px">00:00</span>';
      document.body.appendChild(hint);
      let elapsed = 0;
      const timer = setInterval(() => {
        elapsed++;
        const m = String(Math.floor(elapsed / 60)).padStart(2, "0");
        const s = String(elapsed % 60).padStart(2, "0");
        const t = hint.querySelector(".capture-recording-time");
        if (t) t.textContent = `${m}:${s}`;
      }, 1000);

      let stopped = false;
      const stop = async (cancel = false) => {
        if (stopped) return; stopped = true;
        clearInterval(timer);
        hint.remove();
        state.captureActive = false;
        document.removeEventListener("keydown", onEsc, true);
        await _stopNativeRecord(cancel);
      };

      const onEsc = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(false); }
      };
      document.addEventListener("keydown", onEsc, true);
      return;
    }

    // ── 路径 2：getDisplayMedia 弹窗模式（HTTP 降级） ──
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast("当前环境不支持屏幕捕获，请升级 WebView2");
      state.captureActive = false; return;
    }
    showToast("请选择要录制的屏幕或窗口…");
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const track = stream.getVideoTracks()[0];
    if (!track) { showToast("未捕获到屏幕画面"); stream.getTracks().forEach(t => t.stop()); state.captureActive = false; return; }

    const region = await captureRegion();
    if (!region) { stream.getTracks().forEach(t => t.stop()); showToast("已取消"); state.captureActive = false; return; }

    const video = document.createElement("video");
    video.srcObject = stream;
    video.width = track.getSettings().width;
    video.height = track.getSettings().height;
    video.muted = true;
    video.playbackRate = 1;
    await video.play();

    const vw = video.videoWidth, vh = video.videoHeight;
    const sx = region.x * (vw / window.innerWidth);
    const sy = region.y * (vh / window.innerHeight);
    const sw = Math.round(region.w * (vw / window.innerWidth));
    const sh = Math.round(region.h * (vh / window.innerHeight));

    const outCanvas = document.createElement("canvas");
    outCanvas.width = Math.min(3840, Math.max(1, sw));
    outCanvas.height = Math.min(2160, Math.max(1, sh));
    const outCtx = outCanvas.getContext("2d");

    let rafId = 0, recording = true, recorder, chunks = [];
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
      ? "video/webm;codecs=vp8"
      : (MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "");
    if (!mimeType) { showToast("MediaRecorder 无可支持编码"); stream.getTracks().forEach(t => t.stop()); state.captureActive = false; return; }

    const destStream = outCanvas.captureStream(30);
    recorder = new MediaRecorder(destStream, { mimeType, videoBitsPerSecond: 4_000_000 });
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

    const hint = document.createElement("div");
    hint.className = "capture-recording-hint";
    hint.innerHTML = '<span class="capture-recording-dot"></span> 录屏中… 按 ESC 停止 <span class="capture-recording-time" style="margin-left:12px">00:00</span>';
    document.body.appendChild(hint);
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed++;
      const m = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const s = String(elapsed % 60).padStart(2, "0");
      const t = hint.querySelector(".capture-recording-time");
      if (t) t.textContent = `${m}:${s}`;
    }, 1000);

    recorder.start(100);

    const tick = () => {
      if (!recording) return;
      outCtx.clearRect(0, 0, outCanvas.width, outCanvas.height);
      outCtx.drawImage(video, sx, sy, sw, sh, 0, 0, outCanvas.width, outCanvas.height);
      rafId = requestAnimationFrame(tick);
    };
    tick();

    let stopped = false;
    const stop = async (cancel = false) => {
      if (stopped) return; stopped = true;
      recording = false;
      clearInterval(timer);
      cancelAnimationFrame(rafId);
      recorder.stop();
      hint.remove();
      stream.getTracks().forEach(t => t.stop());
      video.remove();
      document.removeEventListener("keydown", onEsc, true);
      await new Promise(r => setTimeout(r, 150));
      if (cancel || chunks.length === 0) { showToast("录屏已取消"); state.captureActive = false; return; }
      const blob = new Blob(chunks, { type: mimeType });
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      await saveBlobWithDialog(blob, `recording_${ts}.webm`);
      state.captureActive = false;
    };

    const onEsc = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(false); }
    };
    document.addEventListener("keydown", onEsc, true);

    showToast("录屏开始：" + region.w + "×" + region.h + " px，按 ESC 停止");
  } catch (e) {
    showToast("录屏失败：" + (e?.message || String(e)));
    state.captureActive = false;
  }
}


if (els.insertVideoBtn) {
  els.insertVideoBtn.addEventListener("click", () => {
    els.videoFileInput?.click();
  });
}
if (els.videoFileInput) {
  els.videoFileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) handleVideoUpload(file);
    e.target.value = "";
  });
}

els.searchInput.addEventListener("input", debounce(runSearch, 160));
els.searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const term = els.searchInput.value.trim();
    if (term) pushSearchHistory(term);
    if (state.mode === "edit" && els.editor.openSearchPanelWithQuery) {
      e.preventDefault();
      els.editor.openSearchPanelWithQuery(term);
    }
  } else if (e.key === "Escape") {
    hideSearchHistory();
  }
});
els.tree.addEventListener("dragover", allowRootDrop);
els.tree.addEventListener("dragleave", clearRootDrop);
els.tree.addEventListener("drop", dropOnRoot);

let treeContextMenu = null;
function showTreeContextMenu(x, y, items) {
  hideTreeContextMenu();
  const menu = document.createElement("div");
  menu.className = "tree-context-menu";
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  items.forEach((item) => {
    if (item.separator) {
      const sep = document.createElement("div");
      sep.className = "context-menu-separator";
      menu.append(sep);
      return;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = item.label;
    if (item.disabled) btn.disabled = true;
    btn.addEventListener("click", () => {
      hideTreeContextMenu();
      item.action();
    });
    menu.append(btn);
  });
  document.body.append(menu);
  treeContextMenu = menu;
  requestAnimationFrame(() => {
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = `${x - rect.width}px`;
    if (rect.bottom > window.innerHeight) menu.style.top = `${y - rect.height}px`;
  });
}
function hideTreeContextMenu() {
  if (treeContextMenu) {
    treeContextMenu.remove();
    treeContextMenu = null;
  }
}
document.addEventListener("click", hideTreeContextMenu);
document.addEventListener("contextmenu", hideTreeContextMenu);
els.tree.addEventListener("contextmenu", (e) => {
  const folderItem = e.target.closest(".folder-title");
  const workspaceHead = e.target.closest(".tree-workspace-head");
  const fileItem = e.target.closest(".file-item");
  if (!folderItem && !workspaceHead && !fileItem) return;
  e.preventDefault();
  e.stopPropagation();
  let path = "";
  let workspaceId = "";
  let isFolder = false;
  let isWorkspace = false;
  if (folderItem) {
    path = folderItem.dataset.treePath;
    workspaceId = folderItem.closest(".tree-workspace")?.dataset.workspaceId || "";
    isFolder = true;
  } else if (fileItem) {
    path = fileItem.dataset.treePath;
    workspaceId = fileItem.closest(".tree-workspace")?.dataset.workspaceId || "";
  } else if (workspaceHead) {
    const panel = workspaceHead.closest(".tree-workspace");
    workspaceId = panel?.dataset.workspaceId || "";
    const node = state.tree.find((n) => n.type === "workspace" && n.workspaceId === workspaceId);
    path = node?.path || "";
    isWorkspace = true;
  }
  if (!path && !isWorkspace) return;
  state.activeWorkspaceId = workspaceId;
  state.selectedFolder = path;
  state.folderExplicit = isFolder;
  const items = [];
  if (isFolder || isWorkspace) {
    items.push({ label: "新建文件", action: () => openCreateModal("file") });
    items.push({ label: "新建文件夹", action: () => openCreateModal("folder") });
    items.push({ separator: true });
  }
  if (fileItem) {
    items.push({ label: "打开", action: () => openDoc(path) });
    items.push({ separator: true });
  }
  if (isFolder) {
    items.push({ label: "重命名", action: () => renameTreeItem(path) });
    items.push({ label: "删除", action: () => deleteTreeItem(path) });
    items.push({ separator: true });
    items.push({ label: "复制路径", action: () => { navigator.clipboard.writeText(path); showToast("已复制路径"); } });
  }
  if (fileItem) {
    items.push({ label: "复制路径", action: () => { navigator.clipboard.writeText(path); showToast("已复制路径"); } });
  }
  if (items.length === 0) return;
  showTreeContextMenu(e.clientX, e.clientY, items);
});

function pickClipboardSource() {
  // 多选优先
  if (state.multiSelected.size > 0) return Array.from(state.multiSelected);
  // 单选场景：selectedFolder 仅在显式点击文件夹时优先
  if (state.folderExplicit && state.selectedFolder) return [state.selectedFolder];
  if (state.currentPath) return [state.currentPath];
  if (state.selectedFolder) return [state.selectedFolder];
  return [];
}

function handleTreeMultiSelect(path, event) {
  const withCtrl = event && (event.ctrlKey || event.metaKey || event.shiftKey);
  if (withCtrl) {
    if (state.multiSelected.has(path)) state.multiSelected.delete(path);
    else state.multiSelected.add(path);
  } else {
    state.multiSelected.clear();
    state.multiSelected.add(path);
  }
  syncTreeSelectionState();
}

function keyboardCopy(event) {
  if (els.editor.contains(event.target)) {
    const selected = els.editor.value.substring(els.editor.selectionStart, els.editor.selectionEnd);
    if (selected.trim()) {
      navigator.clipboard.writeText(selected).then(() => {
        showToast("已复制到剪贴板");
      }).catch(() => {
        showToast("复制成功");
      });
    }
    return;
  }
  if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA" || event.target.isContentEditable)) return;
  event.preventDefault();
  const sources = pickClipboardSource();
  if (!sources.length) return showToast("请先选中一个或多个文件/文件夹（按住 Ctrl 可多选）");
  state.clipboardItems = sources;
  showToast(`已复制 ${sources.length} 项：${sources.map((p) => path.basename(p)).join("、")}`);
}

function keyboardPaste(event) {
  if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA" || event.target.isContentEditable)) return;
  if (!state.clipboardItems.length) return showToast("请先按 Ctrl+C 复制文件或文件夹");
  event.preventDefault();
  const targetFolder = state.selectedFolder || "";
  api.post("/api/workspaces/paste", { source: state.clipboardItems, targetFolder })
    .then((copied) => {
      state.graphReady = false;
      return bootstrap(true).then(() => copied);
    })
    .then((copied) => {
      if (copied.type === "file" && copied.path) openDoc(copied.path);
      showToast(`已粘贴 ${Array.isArray(state.clipboardItems) ? state.clipboardItems.length : 1} 项`);
    })
    .catch((error) => showToast(error.message || "粘贴失败"));
}

function keyboardDelete(event) {
  if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA" || event.target.isContentEditable)) return;
  let targets;
  if (state.multiSelected.size > 0) targets = Array.from(state.multiSelected);
  else {
    const single = state.folderExplicit ? state.selectedFolder : state.currentPath || state.selectedFolder;
    if (!single) return showToast("请先选中一个文件或文件夹");
    targets = [single];
  }
  event.preventDefault();
  state.deleteTarget = targets.join("|");
  els.deleteTarget.textContent = targets.join("\n");
  els.deleteModal.classList.remove("hidden");
}

// ── Tauri 全局事件监听（仅监听录屏帧，截图已由独立窗口处理） ──
// 截图/录屏均由独立窗口处理，不再通过事件调起主窗口
if (window.__TAURI__?.event) {
  try {
    // 原生录屏帧：Rust xcap DXGI 推送的 PNG dataURL（仅主窗口降级模式需要）
    window.__TAURI__.event.listen("native-record-frame", (e) => {
      const rec = _nativeRec;
      if (!rec?.active) return;
      const dataUrl = e?.payload?.dataUrl;
      if (!dataUrl) return;
      // 更新 img.src 触发解码 → drawImage 裁剪到选区
      rec.img.onload = () => {
        if (!_nativeRec?.active) return;
        const r = _nativeRec;
        const fw = r.img.naturalWidth, fh = r.img.naturalHeight;
        if (fw <= r.canvas.width + 2 && fh <= r.canvas.height + 2) {
          // 后端已按选区裁剪（jpeg）：帧本身就是输出画面，直接铺满
          r.ctx.drawImage(r.img, 0, 0, r.canvas.width, r.canvas.height);
        } else {
          // 兜底：后端未收到选区（退化整帧）时按物理像素裁剪
          r.ctx.drawImage(r.img,
            r.srcX, r.srcY, r.srcW, r.srcH,
            0, 0, r.canvas.width, r.canvas.height
          );
        }
      };
      rec.img.src = dataUrl;
    });

    // 截图/录屏错误通知
    window.__TAURI__.event.listen("screenshot-error", (e) => {
      const msg = e?.payload?.error || "截图失败";
      showToast({ title: "截图失败", message: msg, kind: "error", duration: 4000 });
      state.captureActive = false;
    });

  } catch (_) { /* 降级处理 */ }
}

/// 通过 HTTP 端点触发原生截图（不依赖 Tauri IPC，HTTP 模式下可用）
/// 调用 POST /api/screenshot/trigger，后端最小化窗口 → xcap 抓屏 → 恢复窗口 → 返回 dataUrl
async function triggerScreenshotViaHttp() {
  if (state.captureActive) { showToast("正在处理上一次操作，请先完成或按 ESC 取消"); return; }
  state.captureActive = true;
  try {
    const resp = await fetch("/api/screenshot/trigger", { method: "POST" });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    const data = await resp.json();
    // 支持新的 filePath 方案和旧的 dataUrl 方案
    const filePath = data.filePath || (data.data && data.data.filePath);
    const dataUrl = data.dataUrl || (data.data && data.data.dataUrl);
    if (filePath) {
      // 通过 Tauri convertFileSrc 将本地路径转为 WebView 可访问的 URL
      let fileUrl = filePath;
      try {
        if (window.__TAURI__?.core?.convertFileSrc) {
          fileUrl = window.__TAURI__.core.convertFileSrc(filePath);
        }
      } catch(_) {}
      state.captureActive = false;
      await startRegionScreenshot(fileUrl);
    } else if (dataUrl) {
      state.captureActive = false;
      await startRegionScreenshot(dataUrl);
    } else {
      throw new Error("截图返回数据为空");
    }
  } catch (e) {
    showToast("截图失败：" + (e?.message || String(e)));
    state.captureActive = false;
  }
}
// 暴露给 Rust global-shortcut 通过 window.eval 调用
try {
  window.__triggerScreenshotViaHttp = triggerScreenshotViaHttp;
  window.__triggerRecordShortcut = function() {
    if (state.captureActive) return;
    if (!state.enableRecordShortcut) { showToast("录屏快捷键已关闭，请在设置中开启"); return; }
    startRegionRecording(false); // getDisplayMedia 模式
  };
  console.log("[screenshot] __triggerScreenshotViaHttp 已挂载:", typeof window.__triggerScreenshotViaHttp);
} catch (e) {
  console.error("[screenshot] 挂载 __triggerScreenshotViaHttp 失败:", e.message);
}

// 全局键盘快捷键
document.addEventListener("keydown", (event) => {
  // 录屏/截图进行中：只响应 ESC 停止，阻断其他所有快捷键
  if (state.captureActive) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // captureRegion / MediaRecorder / nativeRecord 自己会监听 ESC 并清理
    }
    return;
  }
  const target = event.target;
  const editableTarget = target && typeof target.closest === "function"
    && (target.closest(".cm-editor") || target.closest("input, textarea, select, [contenteditable='true']"));
  const inFormField = target && typeof target.closest === "function"
    && target.closest("input, textarea, select, [contenteditable='true']");

  // ── 屏幕捕获：Alt+A 区域截图 / Alt+M 区域录屏 ──
  // Tauri 环境下通过 IPC 触发独立截图窗口（不调起主窗口）
  // 非 Tauri 环境下走 HTTP 降级（在主窗口内 overlay）
  // 长按会触发 keydown 自动重复（event.repeat=true）：必须忽略，
  // 否则会连续调用后端，截图窗口刚显示就被重复触发逻辑处理（旧实现直接关闭 → 闪退）。
  if (event.repeat && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && ["a", "m"].includes(event.key.toLowerCase())) {
    event.preventDefault(); event.stopPropagation();
    return;
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "a" && state.enableCaptureShortcut) {
    event.preventDefault(); event.stopPropagation();
    if (window.__TAURI__?.core?.invoke) {
      window.__TAURI__.core.invoke("api_trigger_screenshot").catch((e) => {
        console.warn("[screenshot] IPC 触发失败，降级 HTTP:", e);
        triggerScreenshotViaHttp();
      });
    } else {
      triggerScreenshotViaHttp();
    }
    return;
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "m" && state.enableRecordShortcut) {
    event.preventDefault(); event.stopPropagation();
    // Tauri 环境下通过 IPC 触发独立录屏窗口（不调起主窗口）
    if (window.__TAURI__?.core?.invoke) {
      window.__TAURI__.core.invoke("api_trigger_record").catch(()=>{});
    } else {
      startRegionRecording(false);
    }
    return;
  }
  // ── 现有快捷键保持不变 ──
  if (event.key === "F2" && !inFormField && !event.defaultPrevented) {
    event.preventDefault();
    renameCurrentDoc();
    return;
  }
  // Ctrl/Cmd + Q: 显示/隐藏工作区目录（编辑模式下也生效）
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "q") {
    event.preventDefault();
    event.stopPropagation();
    setSidebarCollapsed(!state.sidebarCollapsed);
    return;
  }
  // Alt + Q: 编辑模式下显示/隐藏大纲目录
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "q" && state.mode === "edit") {
    event.preventDefault();
    event.stopPropagation();
    setEditorOutlineVisible(!state.editorOutlineVisible);
    return;
  }
  // Alt + W: 编辑模式下显示/隐藏预览栏
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "w" && state.mode === "edit") {
    event.preventDefault();
    event.stopPropagation();
    setPreviewVisible(!state.previewVisible);
    return;
  }
  // Alt + E: 切换编辑/阅读模式
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "e") {
    event.preventDefault();
    event.stopPropagation();
    const next = state.mode === "edit" ? "view" : "edit";
    setMode(next);
    return;
  }
  // Alt + O: 切换沉浸模式
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "o") {
    event.preventDefault();
    event.stopPropagation();
    setImmersiveEditing(!state.immersive);
    return;
  }
  // Ctrl/Cmd + +/-: 编辑模式下调整编辑器字体大小
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === "=" || event.key === "+")) {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(1);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "-") {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(-1);
    return;
  }
  // Ctrl/Cmd + 0: 重置编辑器字体大小
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "0") {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(0);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "u") {
    event.preventDefault();
    toggleAiDrawer(!state.ai.open);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "i" && state.mode === "edit") {
    event.preventDefault();
    openAiInlineDialog();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "i") {
    if (inFormField) return;
    event.preventDefault();
    openImportModal();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "f") {
    if (editableTarget) return;
    event.preventDefault();
    return setImmersiveEditing(!state.immersive);
  }
  if (event.key === "Escape" && state.immersive) {
    if (editableTarget) return;
    event.preventDefault();
    return setImmersiveEditing(false);
  }
  if (editableTarget) return;
  if ((event.ctrlKey || event.metaKey) && event.key && event.key.toLowerCase() === "c") return keyboardCopy(event);
  if ((event.ctrlKey || event.metaKey) && event.key && event.key.toLowerCase() === "v") return keyboardPaste(event);
  if ((event.ctrlKey || event.metaKey) && event.key && event.key.toLowerCase() === "d") return keyboardDelete(event);
  if (event.key === "Delete") return keyboardDelete(event);
});

// ===== 双击 Shift 唤起全局搜索 =====
const _shiftTracker = { lastTime: 0 };
document.addEventListener("keydown", (event) => {
  if (event.key === "Shift" && !event.repeat) {
    const now = Date.now();
    if (now - _shiftTracker.lastTime < 350) {
      event.preventDefault();
      _shiftTracker.lastTime = 0;
      openGlobalSearch();
    } else {
      _shiftTracker.lastTime = now;
    }
  } else if (event.key !== "Shift") {
    _shiftTracker.lastTime = 0;
  }
});

// ===== 全局搜索 =====
const gsOverlay = document.getElementById("globalSearchOverlay");
const gsInput = document.getElementById("globalSearchInput");
const gsResults = document.getElementById("globalSearchResults");
const gsCount = document.getElementById("globalSearchCount");
let gsSeq = 0;
let gsSelectedIndex = -1;
let gsCurrentItems = [];
let gsDisplayOrder = [];

function openGlobalSearch() {
  if (!gsOverlay) return;
  gsOverlay.classList.remove("hidden");
  gsInput.value = "";
  gsResults.innerHTML = "";
  gsCount.textContent = "";
  gsCurrentItems = [];
  gsSelectedIndex = -1;
  requestAnimationFrame(() => gsInput.focus());
}

function closeGlobalSearch() {
  gsOverlay.classList.add("hidden");
}

gsOverlay?.addEventListener("click", (e) => {
  if (e.target === gsOverlay) closeGlobalSearch();
});

function escapeHtmlGs(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function highlightSnippet(text, query) {
  const escaped = escapeHtmlGs(text);
  if (!query) return escaped;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const idx = lowerText.indexOf(lowerQuery);
  if (idx === -1) return escaped;
  const start = Math.max(0, idx - 40);
  const end = Math.min(text.length, idx + query.length + 60);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const before = escapeHtmlGs(text.slice(start, idx));
  const match = escapeHtmlGs(text.slice(idx, idx + query.length));
  const after = escapeHtmlGs(text.slice(idx + query.length, end));
  return prefix + before + `<mark>${match}</mark>` + after + suffix;
}

const gsDebounced = debounce(async (query) => {
  const seq = ++gsSeq;
  if (!query) {
    gsResults.innerHTML = "";
    gsCount.textContent = "";
    gsCurrentItems = [];
    gsDisplayOrder = [];
    gsSelectedIndex = -1;
    return;
  }
  try {
    const { results } = await api.get(`/api/search?q=${encodeURIComponent(query)}`);
    if (seq !== gsSeq) return;
    gsCurrentItems = results.slice(0, 50);
    gsCount.textContent = `${results.length} 个结果`;
    if (!gsCurrentItems.length) {
      gsResults.innerHTML = `<div style="text-align:center;padding:32px 0;color:var(--muted,#999);font-size:13px;">未找到匹配内容</div>`;
      gsDisplayOrder = [];
      gsSelectedIndex = -1;
      return;
    }
    // 按文件分组，记录渲染顺序与原始数组索引的映射（gsDisplayOrder 按显示顺序存 origIdx）
    const groups = {};
    const order = [];
    for (let i = 0; i < gsCurrentItems.length; i++) {
      const item = gsCurrentItems[i];
      const file = state.flatFilesByPath.get(item.path) || item;
      const refPath = displayRelativePath(item.path); const folder = refPath.split(/[\\/]/).slice(0, -1).join("/") || "根目录";
      if (!groups[folder]) { groups[folder] = []; order.push(folder); }
      groups[folder].push({ item, file, origIdx: i });
    }
    gsDisplayOrder = [];
    let html = "";
    for (const folder of order) {
      html += `<div class="global-search-group">${escapeHtmlGs(folder)}</div>`;
      for (const { item, file, origIdx } of groups[folder]) {
        gsDisplayOrder.push(origIdx);
        html += `<button class="global-search-item" data-idx="${origIdx}" data-path="${escapeHtmlGs(item.path)}" data-query="${escapeHtmlGs(query)}">
          <span class="global-search-item-title">${escapeHtmlGs(displayName(file))}</span>
          <span class="global-search-item-path">${escapeHtmlGs(displayRelativePath(item.path))}</span>
          <span class="global-search-item-snippet">${highlightSnippet(item.snippet || item.content || "", query)}</span>
        </button>`;
      }
    }
    gsSelectedIndex = gsDisplayOrder.length ? 0 : -1;
    gsResults.innerHTML = html;
    updateGsSelection();
  } catch (err) {
    gsResults.innerHTML = `<div style="text-align:center;padding:24px;color:var(--warn,#d97706);font-size:13px;">搜索出错，请重试</div>`;
  }
}, 200);

gsInput?.addEventListener("input", () => {
  gsDebounced(gsInput.value.trim());
});

gsInput?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeGlobalSearch(); return; }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (gsDisplayOrder.length === 0) return;
    gsSelectedIndex = Math.min(gsSelectedIndex + 1, gsDisplayOrder.length - 1);
    updateGsSelection();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (gsDisplayOrder.length === 0) return;
    gsSelectedIndex = Math.max(gsSelectedIndex - 1, 0);
    updateGsSelection();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (gsSelectedIndex >= 0 && gsSelectedIndex < gsDisplayOrder.length) {
      const origIdx = gsDisplayOrder[gsSelectedIndex];
      openGsResult(gsCurrentItems[origIdx], gsInput.value.trim());
    }
  }
});

function updateGsSelection() {
  const currentOrigIdx = (gsSelectedIndex >= 0 && gsSelectedIndex < gsDisplayOrder.length)
    ? gsDisplayOrder[gsSelectedIndex] : -1;
  gsResults.querySelectorAll(".global-search-item").forEach((el) => {
    el.classList.toggle("selected", Number(el.dataset.idx) === currentOrigIdx);
  });
  const sel = gsResults.querySelector(".global-search-item.selected");
  if (sel) sel.scrollIntoView({ block: "nearest" });
}

gsResults?.addEventListener("click", (e) => {
  const btn = e.target.closest(".global-search-item");
  if (!btn) return;
  const origIdx = Number(btn.dataset.idx);
  if (origIdx >= 0 && origIdx < gsCurrentItems.length) {
    gsSelectedIndex = gsDisplayOrder.indexOf(origIdx);
    openGsResult(gsCurrentItems[origIdx], gsInput.value.trim());
  }
});

function openGsResult(item, query) {
  closeGlobalSearch();
  // 跳过 setMode 的旧内容渲染：openDoc 马上会渲染新文档，避免重复渲染与闪烁
  setMode("view", { deferReaderRender: true });
  openDoc(item.path, { searchTerm: query });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && gsOverlay && !gsOverlay.classList.contains("hidden")) {
    closeGlobalSearch();
  }
});

if (els.workspaceBtn) {
  els.workspaceBtn.addEventListener("click", openWorkspaceModal);
}

(function initMenuBar() {
  const menuItems = document.querySelectorAll(".menu-item");
  const dropdowns = document.querySelectorAll(".menu-dropdown");
  const menuDropdowns = document.getElementById("menuDropdowns");
  if (!menuItems.length || !menuDropdowns) return;

  function closeAllMenus() {
    menuItems.forEach((m) => m.classList.remove("active"));
    dropdowns.forEach((d) => d.classList.add("hidden"));
  }

  function positionDropdown(item, dropdown) {
    const itemRect = item.getBoundingClientRect();
    const dropdownWidth = dropdown.offsetWidth || 220;
    const dropdownHeight = dropdown.offsetHeight || 0;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    let left = Math.round(itemRect.left);
    // 右侧溢出时向左收束，保证下拉菜单完整可见
    if (left + dropdownWidth > viewportWidth - 8) {
      left = Math.max(8, Math.round(viewportWidth - dropdownWidth - 8));
    }
    let top = Math.round(itemRect.bottom + 4);
    // 底部溢出时上移贴近视口底部
    if (dropdownHeight > 0 && top + dropdownHeight > viewportHeight - 8) {
      top = Math.max(8, Math.round(viewportHeight - dropdownHeight - 8));
    }
    dropdown.style.left = left + "px";
    dropdown.style.top = top + "px";
  }

  menuItems.forEach((item) => {
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      const name = item.dataset.menu;
      const dropdown = menuDropdowns.querySelector(`.menu-dropdown[data-dropdown="${name}"]`);
      const isActive = item.classList.contains("active");
      closeAllMenus();
      if (!isActive && dropdown) {
        item.classList.add("active");
        dropdown.classList.remove("hidden");
        positionDropdown(item, dropdown);
      }
    });

    item.addEventListener("mouseenter", () => {
      if (menuDropdowns.querySelector(".menu-item.active")) {
        closeAllMenus();
        item.classList.add("active");
        const dropdown = menuDropdowns.querySelector(`.menu-dropdown[data-dropdown="${item.dataset.menu}"]`);
        if (dropdown) {
          dropdown.classList.remove("hidden");
          positionDropdown(item, dropdown);
        }
      }
    });
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".menu-item") && !e.target.closest(".menu-dropdown")) {
      closeAllMenus();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllMenus();
  });

  // 窗口尺寸变化后菜单项位置会偏移，直接关闭已展开的下拉，避免错位

  const actions = {
    "new-doc": () => openCreateModal("doc"),
    "new-folder": () => openCreateModal("folder"),
    save: () => saveCurrentDoc(),
    "rename-doc": () => renameCurrentDoc(),
    workspace: () => openWorkspaceModal(),
    "export-html": () => exportCurrentDoc("html"),
    "export-docx": () => exportCurrentDoc("docx"),
    "export-pdf": () => exportCurrentDocToPdf(),
    "export-ppt": () => exportCurrentDocToPpt(),
    "export-txt": () => exportCurrentDoc("txt"),
    "export-md": () => exportCurrentDoc("md"),
    "export-wechat": () => copyCurrentDocAsWechat(),
    "share-link": () => openShareLinkDialog(),
    "export-images": () => exportDocImages(),
    settings: () => openSettings(),
    "toggle-edit": () => state.currentPath && setMode("edit"),
    "toggle-reading": () => state.currentPath && setMode("view"),
    "toggle-sidebar": () => setSidebarCollapsed(!state.sidebarCollapsed),
    "toggle-outline": () => state.currentPath && setEditorOutlineVisible(!state.editorOutlineVisible),
    "zoom-in": () => applyWindowZoom((parseInt(els.windowZoom?.value) || 100) + 10),
    "zoom-out": () => applyWindowZoom((parseInt(els.windowZoom?.value) || 100) - 10),
    "zoom-reset": () => applyWindowZoom(100),
    undo: () => { const ed = els.editor; if (ed) document.execCommand("undo"); },
    redo: () => { const ed = els.editor; if (ed) document.execCommand("redo"); },
    find: () => { if (state.mode === "edit" && state.currentPath) openEditorSearch(); else els.searchInput?.focus(); },
    replace: () => els.searchInput?.focus(),
    "import-file": () => openImportModal(),
    "import-txt": () => openImportModal("txt"),
    "import-html": () => openImportModal("html"),
    "import-csv": () => openImportModal("csv"),
    "import-json": () => openImportModal("json"),
  };

  document.querySelectorAll(".menu-option").forEach((option) => {
    option.addEventListener("click", () => {
      const action = option.dataset.action;
      const fn = actions[action];
      if (fn) fn();
      closeAllMenus();
    });
  });
})();

let importFiles = [];

function openImportModal(format) {
  importFiles = [];
  renderImportFileList();
  // 重置按钮状态（防止上次导入中状态残留）
  if (els.confirmImportBtn) {
    els.confirmImportBtn.disabled = true;
    els.confirmImportBtn.textContent = "导入";
  }
  // 仅在 Tauri 2.x 环境显示「系统文件对话框」按钮，纯浏览器下 hidden
  if (els.sysPickImportBtn) {
    const hasTauri = !!(window.__TAURI__ && (window.__TAURI__.core?.invoke || window.__TAURI__.invoke));
    els.sysPickImportBtn.classList.toggle("hidden", !hasTauri);
  }
  els.importModal?.classList.remove("hidden");
}

function closeImportModal() {
  importFiles = [];
  renderImportFileList();
  // 恢复按钮状态
  if (els.confirmImportBtn) {
    els.confirmImportBtn.disabled = true;
    els.confirmImportBtn.textContent = "导入";
  }
  els.importModal?.classList.add("hidden");
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function getFileIcon(filename) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const icons = {
    pdf: "📄", docx: "📝", doc: "📝", html: "🌐", htm: "🌐",
    pptx: "📊", ppt: "📊", xlsx: "📗", xls: "📗", csv: "📊",
    odt: "📝", rtf: "📝", epub: "📘", txt: "📝", md: "📄",
    tex: "📐", png: "🖼️", jpg: "🖼️", jpeg: "🖼️", webp: "🖼️", gif: "🖼️",
    json: "📋",
  };
  return icons[ext] || "📄";
}

function renderImportFileList() {
  if (!els.importFileList) return;
  els.importFileList.innerHTML = "";
  importFiles.forEach((file, idx) => {
    const item = document.createElement("div");
    item.className = "import-file-item";
    item.innerHTML = `
      <span class="import-file-item-icon">${getFileIcon(file.name)}</span>
      <span class="import-file-item-name" title="${file.name}">${file.name}</span>
      <span class="import-file-item-size">${formatFileSize(file.size)}</span>
      <button class="import-file-item-remove" title="移除" data-idx="${idx}">×</button>
    `;
    els.importFileList.appendChild(item);
  });
  if (els.confirmImportBtn) {
    els.confirmImportBtn.disabled = importFiles.length === 0;
    // 每次渲染列表都确保按钮文字是"导入"（防止"导入中..."状态残留）
    if (importFiles.length > 0) {
      els.confirmImportBtn.textContent = "导入";
    }
  }
}

/**
 * 支持 3 种来源统一入 importFiles：
 *   1) HTML FileList / drop File[]        → 原生 File 对象（与 v1.8.102 兼容）
 *   2) string[] 绝对路径（Tauri 系统对话框返回）→ 调 Rust cmd_import_read_file 预提取，最后入队一项
 *
 * 每一项入队元素统一形状：
 *   { name, size, ext?,
 *     rawFile?            // File，给 readFileAsBase64 + /api/import 老通道用
 *     path?,              // string，系统对话框绝对路径
 *     preconverted?       // { title: string, content: string, ext: string }
 *                         //   给 confirmImport 里直接 create-doc + save 走；不再走 /api/import 占位
 *   }
 *
 * > 50MB 的项（无论哪种来源）都 toast 跳过。
 */
function addImportFiles(fileList) {
  const list = Array.isArray(fileList) ? fileList : Array.from(fileList || []);
  // 开一个微任务链，保证串行 await readFromRustPath 完成后再 render
  let chain = Promise.resolve();
  for (const entry of list) {
    chain = chain.then(async () => {
      try {
        // case A：来自 Tauri 系统对话框的绝对路径
        if (typeof entry === "string") {
          let result = null;
          try {
            const invoke = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
            if (typeof invoke === "function") {
              result = await invoke("cmd_import_read_file", { path: entry });
            }
          } catch (err) {
            console.warn("[addImportFiles] Rust read failed:", entry, err?.message || err);
            showToast({ title: "读取失败", message: `${entry}: ${err?.message || err}`, kind: "error", duration: 3500 });
            return;
          }
          if (!result) return;
          if (Number(result.size || 0) > 50 * 1024 * 1024) {
            showToast(`文件 ${result.name || entry} 超过 50MB，已跳过`);
            return;
          }
          // 从 Rust 组装一个"预转换项"
          let preconverted = null;
          // text 格式 → 直接用 text 做 content（如果是 md/txt 原格式即内容；html/json/csv 仍然走 /api/import 老通道更佳，因为老后端会做 html->md / csv->md / json pretty；这里兜底优先走原通道，text 只有在是 raw md/txt/html/json/csv 之一时保留走老通道更好。所以 preconverted 只针对 Rust 做了特殊转换的 docx/rtf/odt。）
          const needsPreconverted = ["docx", "doc", "rtf", "odt"].includes(String(result.ext || "").toLowerCase());
          if (needsPreconverted) {
            const md = result.converted_markdown || result.text || "";
            if (md && md.trim()) {
              const title = (result.name || "").replace(/\.[^.]+$/, "") || "导入文档";
              preconverted = { title, content: md, ext: result.ext || "md" };
            }
          }
          const synthetic = {
            name: result.name || entry.split(/[\\/]/).pop() || "未命名",
            size: Number(result.size || 0),
            ext: result.ext || "",
            path: result.path || entry,
            text: result.text || null,
          };
          if (preconverted) synthetic.preconverted = preconverted;
          importFiles.push(synthetic);
          return;
        }

        // case B：原生 File 对象
        if (entry && (entry instanceof File || (typeof entry.name === "string" && typeof entry.size === "number" && typeof entry.slice === "function"))) {
          if (entry.size > 50 * 1024 * 1024) {
            showToast(`文件 ${entry.name} 超过 50MB，已跳过`);
            return;
          }
          importFiles.push({
            name: entry.name,
            size: entry.size,
            ext: (entry.name.split(".").pop() || "").toLowerCase(),
            rawFile: entry,
          });
          return;
        }

        // case C：已经是合成对象（兼容重复调用 / 外部入队）
        if (entry && typeof entry === "object" && entry.name) {
          if (Number(entry.size || 0) > 50 * 1024 * 1024) {
            showToast(`文件 ${entry.name} 超过 50MB，已跳过`);
            return;
          }
          importFiles.push(entry);
        }
      } catch (e) {
        console.warn("[addImportFiles] 单文件跳过:", e);
      }
    });
  }
  chain.then(() => renderImportFileList()).catch(() => renderImportFileList());
}

function removeImportFile(idx) {
  importFiles.splice(idx, 1);
  renderImportFileList();
}

function convertFileToMarkdown(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const baseName = file.name.replace(/\.[^.]+$/, "");

  const binaryExts = ["pdf", "docx", "doc", "pptx", "ppt", "xlsx", "xls", "odt", "rtf", "epub", "tex"];
  const extractedExts = ["docx", "doc", "rtf", "odt"];
  const imageExts = ["png", "jpg", "jpeg", "webp", "gif"];

  if (binaryExts.includes(ext)) {
    const isExtracted = extractedExts.includes(ext);
    const hint = isExtracted
      ? `提示：该 .${ext.toUpperCase()} 文件可通过「系统文件对话框」选择，自动提取正文为 Markdown（无需再使用 pandoc 等专业工具）。`
      : `此文件为 .${ext.toUpperCase()} 格式，如需转换为 Markdown，请使用专业工具（如 pandoc）转换后再导入。`;
    const content = `# ${baseName}\n\n> ${hint}\n\n\`\`\`\n[原始文件: ${file.name}]\n大小: ${formatFileSize(file.size)}\n\`\`\``;
    return Promise.resolve({ title: baseName, content, ext });
  }

  if (imageExts.includes(ext)) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const content = await imageToMarkdown(file, reader.result, baseName);
          resolve({ title: baseName, content, ext });
        } catch (e) {
          reject(e);
        }
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        let content = "";
        let title = baseName;

        if (["txt", "md"].includes(ext)) {
          content = reader.result;
          if (ext === "txt") {
            content = `# ${baseName}\n\n${content}`;
          }
        } else if (ext === "csv") {
          content = csvToMarkdown(reader.result);
        } else if (["html", "htm"].includes(ext)) {
          content = htmlToMarkdown(reader.result);
        } else if (ext === "json") {
          try {
            const parsed = JSON.parse(reader.result);
            content = `# ${baseName}\n\n\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``;
          } catch {
            content = `# ${baseName}\n\n\`\`\`json\n${reader.result}\n\`\`\``;
          }
        } else {
          content = `# ${baseName}\n\n${reader.result}`;
        }

        resolve({ title, content, ext });
      } catch (e) {
        reject(e);
      }
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function csvToMarkdown(csv) {
  const lines = csv.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim());
  if (lines.length === 0) return "";

  const parseRow = (line) => {
    const cells = [];
    let cell = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        cells.push(cell.trim());
        cell = "";
      } else {
        cell += ch;
      }
    }
    cells.push(cell.trim());
    return cells;
  };

  const headers = parseRow(lines[0]);
  let md = "| " + headers.join(" | ") + " |\n";
  md += "| " + headers.map(() => "---").join(" | ") + " |\n";
  for (let i = 1; i < lines.length; i++) {
    const row = parseRow(lines[i]);
    md += "| " + row.map((c) => c || " ").join(" | ") + " |\n";
  }
  return md;
}

function htmlToMarkdown(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  let md = "";

  const convertNode = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      md += node.textContent;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const tag = node.tagName.toLowerCase();
    const children = Array.from(node.childNodes);

    switch (tag) {
      case "h1": md += "\n# "; break;
      case "h2": md += "\n## "; break;
      case "h3": md += "\n### "; break;
      case "h4": md += "\n#### "; break;
      case "h5": md += "\n##### "; break;
      case "h6": md += "\n###### "; break;
      case "p": md += "\n\n"; break;
      case "br": md += "\n"; break;
      case "strong":
      case "b": md += "**"; break;
      case "em":
      case "i": md += "*"; break;
      case "code": md += "`"; break;
      case "a": {
        const href = node.getAttribute("href") || "";
        md += "[";
        children.forEach(convertNode);
        md += `](${href})`;
        return;
      }
      case "img": {
        const src = node.getAttribute("src") || "";
        const alt = node.getAttribute("alt") || "";
        md += `![${alt}](${src})`;
        return;
      }
      case "ul":
      case "ol": {
        md += "\n";
        const items = node.querySelectorAll(":scope > li");
        items.forEach((li, i) => {
          md += tag === "ol" ? `${i + 1}. ` : "- ";
          md += li.textContent.trim() + "\n";
        });
        return;
      }
      case "table": {
        md += "\n";
        const trs = node.querySelectorAll("tr");
        trs.forEach((tr, ri) => {
          const tds = tr.querySelectorAll("th,td");
          md += "| " + Array.from(tds).map((td) => td.textContent.trim()).join(" | ") + " |\n";
          if (ri === 0) {
            md += "| " + Array.from(tds).map(() => "---").join(" | ") + " |\n";
          }
        });
        return;
      }
      case "blockquote": md += "\n> "; break;
      case "pre": md += "\n```\n"; break;
      case "script":
      case "style":
      case "head":
      case "meta":
      case "link":
      case "title":
        return;
      default: break;
    }

    children.forEach(convertNode);

    switch (tag) {
      case "strong":
      case "b": md += "**"; break;
      case "em":
      case "i": md += "*"; break;
      case "code": md += "`"; break;
      case "pre": md += "\n```\n"; break;
      case "p": md += "\n"; break;
      case "blockquote": md += "\n"; break;
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        md += "\n"; break;
    }
  };

  convertNode(doc.body || doc.documentElement);
  return md.trim();
}

async function imageToMarkdown(file, dataUrl, baseName) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const fileName = `${Date.now()}_${baseName}.${ext}`;
  const targetWorkspaceId = resolveScreenshotWorkspaceId();
  try {
    const resp = await fetch("/api/asset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl, name: fileName, workspaceId: targetWorkspaceId || undefined }),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.markdown) return data.markdown;
      const assetPath = data.path || `source/${fileName}`;
      return `![${baseName}](${assetPath})`;
    }
  } catch {}
  return `![${baseName}](${dataUrl})`;
}

async function confirmImport() {
  if (importFiles.length === 0) return;
  els.confirmImportBtn.disabled = true;
  els.confirmImportBtn.textContent = "导入中...";

  const visibleWorkspaces = state.workspaces.filter((ws) => ws.visible);
  const workspaceId =
    state.activeWorkspaceId ||
    state.defaultWorkspaceId ||
    (visibleWorkspaces.length > 0 ? visibleWorkspaces[0].id : null);
  if (!workspaceId) {
    showToast("没有可用的工作路径");
    els.confirmImportBtn.disabled = false;
    els.confirmImportBtn.textContent = "导入";
    return;
  }
  // 用于「create-doc + save」通道：找到工作区根目录，parent 就给根目录
  const ws = [...state.workspaces].find((w) => w && w.id === workspaceId);
  const importParent = (ws && ws.root) ? "" : ""; // create-doc 允许 parent="" 表示在工作区根下

  let importedCount = 0;
  let failedCount = 0;

  for (const item of importFiles) {
    try {
      // —— 1) 预提取的 Markdown：直接创建同名文档 + save content（docx/rtf/odt 不再占位 ✅） ——
      if (item.preconverted && typeof item.preconverted.content === "string") {
        const title = String(item.preconverted.title || item.name.replace(/\.[^.]+$/, "") || "导入文档").slice(0, 120);
        const safeName = `${title}.md`;
        const created = await api.post("/api/create-doc", { parent: importParent, name: safeName });
        if (!created || !created.path) throw new Error("创建文档失败：create-doc 返回空");
        const body = String(item.preconverted.content || "");
        await api.post("/api/save", { path: created.path, content: body });
        importedCount++;
        continue;
      }

      // —— 2) 系统对话框的纯文本格式（md/txt/html/json/csv）：走 Rust 已经读好的 text，
      //       直接"模拟一份 File 对象"走 /api/import，或者创建同名文档写内容。
      if (!item.rawFile && item.path && typeof item.text === "string") {
        const ext = String(item.ext || (item.name.split(".").pop() || "")).toLowerCase();
        if (["md", "markdown", "txt", "html", "htm", "json", "csv"].includes(ext)) {
          // 直接上传到 /api/import 仍要求 base64 编码字节；不如在前端把 text 字符串 encode 成 base64，
          // 构造与 readFileAsBase64 一样的结果
          const rawUtf8 = new TextEncoder().encode(item.text);
          let b64 = "";
          try {
            const dataUrl = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result);
              fr.onerror = () => reject(fr.error || new Error("FileReader failed"));
              fr.readAsDataURL(new Blob([rawUtf8], { type: "application/octet-stream" }));
            });
            b64 = String(dataUrl).replace(/^data:[^;]*;base64,/, "");
          } catch (e) {
            // 退化成 create-doc + save
            const name = item.name.replace(/\.[^.]+$/, "") || "导入文档";
            const safeName = `${name}.md`;
            const created = await api.post("/api/create-doc", { parent: importParent, name: safeName });
            await api.post("/api/save", { path: created.path, content: item.text });
            importedCount++;
            continue;
          }
          const resp = await fetch("/api/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fileName: item.name, fileData: b64, workspaceId }),
          });
          if (resp.ok) importedCount++;
          else failedCount++;
          continue;
        }
      }

      // —— 3) 其他：必须有 rawFile；沿用老的 /api/import（Rust 对 PDF/PPTX/XLSX/EPUB 仍写占位） ——
      const file = item.rawFile;
      if (!file) {
        console.warn("Import skipped (no rawFile & not supported):", item.name);
        failedCount++;
        continue;
      }
      const fileData = await readFileAsBase64(file);
      const resp = await fetch("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: item.name, fileData, workspaceId }),
      });
      if (resp.ok) {
        importedCount++;
      } else {
        const err = await resp.json().catch(() => ({}));
        console.error("Import failed for", item.name, err.error);
        failedCount++;
      }
    } catch (e) {
      console.error("Import failed for", item.name, e);
      failedCount++;
    }
  }

  closeImportModal();

  if (importedCount > 0) {
    try {
      await bootstrap(true);
    } catch (e) {
      console.warn("Bootstrap after import failed:", e);
    }
    showToast(`成功导入 ${importedCount} 个文档`);
  }
  if (failedCount > 0) {
    showToast(`${failedCount} 个文件导入失败`);
  }
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      const base64 = result.split(",")[1] || result;
      resolve(base64);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

if (els.importDropZone) {
  els.importDropZone.addEventListener("click", () => {
    els.importFileInput?.click();
  });

  els.importDropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.importDropZone.classList.add("dragover");
  });

  els.importDropZone.addEventListener("dragleave", () => {
    els.importDropZone.classList.remove("dragover");
  });

  els.importDropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.importDropZone.classList.remove("dragover");
    if (e.dataTransfer.files.length > 0) {
      addImportFiles(e.dataTransfer.files);
    }
  });
}

if (els.importFileInput) {
  els.importFileInput.addEventListener("change", (e) => {
    if (e.target.files.length > 0) {
      addImportFiles(e.target.files);
    }
    e.target.value = "";
  });
}

if (els.importFileList) {
  els.importFileList.addEventListener("click", (e) => {
    if (e.target.classList.contains("import-file-item-remove")) {
      const idx = parseInt(e.target.dataset.idx, 10);
      removeImportFile(idx);
    }
  });
}

if (els.closeImportBtn) {
  els.closeImportBtn.addEventListener("click", closeImportModal);
}
if (els.cancelImportBtn) {
  els.cancelImportBtn.addEventListener("click", closeImportModal);
}
if (els.browseImportBtn) {
  els.browseImportBtn.addEventListener("click", () => {
    els.importFileInput?.click();
  });
}
if (els.sysPickImportBtn) {
  els.sysPickImportBtn.addEventListener("click", async () => {
    const invoke = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
    if (typeof invoke !== "function") {
      showToast({ title: "当前环境不支持", kind: "warn", duration: 3000, message: "系统文件对话框仅在安装版（Tauri）中可用。请使用「选择文件」。" });
      return;
    }
    try {
      const paths = await invoke("cmd_import_pick_files");
      if (!Array.isArray(paths) || paths.length === 0) return; // 用户取消 → 静默（需求 D）
      addImportFiles(paths);
    } catch (err) {
      console.warn("[sysPickImport]", err?.message || err);
      showToast({ title: "系统文件对话框失败", kind: "error", duration: 3500, message: String(err?.message || err) });
    }
  });
}
if (els.confirmImportBtn) {
  els.confirmImportBtn.addEventListener("click", confirmImport);
}
if (els.importModal) {
  els.importModal.addEventListener("click", (e) => {
    if (e.target === els.importModal) closeImportModal();
  });
}

if (els.cancelWorkspaceBtn) {
  els.cancelWorkspaceBtn.addEventListener("click", closeWorkspaceModal);
}
if (els.workspaceModal) {
  els.workspaceModal.addEventListener("click", (event) => {
    if (event.target === els.workspaceModal) closeWorkspaceModal();
  });
}
if (els.workspaceForm) {
  els.workspaceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const path = (els.workspacePath?.value || "").trim();
    const name = (els.workspaceName?.value || "").trim();
    if (!path) return showToast("请先输入一个磁盘路径");
    try {
      const result = await api.post("/api/workspaces/add", { path, name });
      state.graphReady = false;
      await bootstrap(true);
      openWorkspaceModal();
      showToast("已加载工作路径");
    } catch (error) {
      showToast(error.message || "路径无效或不存在");
    }
  });
}
if (els.browseFolderBtn) {
  els.browseFolderBtn.addEventListener("click", () => {
    openFileBrowser(els.workspacePath.value || "");
  });
}
document.addEventListener("keydown", handleFileBrowserKeydown);

/* ── 分享链接（临时分享，与手机端同一条快照链路）────────────────
 * 入口：文件菜单「分享链接…」。
 * 链接指向云端 share.html，访客匿名可读；有效期到点自动失效，也可随时删除（真删数据）。
 * 快照是独立副本，改完文档再点一次「生成」即刷新内容与有效期。
 */
function currentShareTarget() {
  if (!state.currentPath) return null;
  const ref = splitPathRef(state.currentPath);
  const ws = state.workspaces.find((w) => w.id === ref.workspaceId);
  const relPath = ref.relative || "";
  return {
    wsId: ref.workspaceId,
    workspace: ws?.name || ref.workspaceId || "我的知识库",
    relPath,
    title: state.currentTitle || relPath.split("/").pop() || "笔记",
    content: els.editor?.value || "",
  };
}

function setShareStatus(text, isError = false) {
  if (!els.shareStatus) return;
  els.shareStatus.textContent = text || "";
  els.shareStatus.classList.toggle("is-error", Boolean(isError) && Boolean(text));
}

function showShareUrl(url) {
  if (!els.shareResult) return;
  els.shareResult.classList.remove("hidden");
  if (els.shareUrlInput) els.shareUrlInput.value = url;
}

async function copyShareUrl(url) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(url);
    else {
      els.shareUrlInput?.select();
      document.execCommand("copy");
    }
    showToast("链接已复制，发到微信即可");
  } catch (_) {
    showToast(`复制失败，链接：${url}`);
  }
}

function shareCreatedText(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function renderShareMine() {
  if (!els.shareList) return;
  els.shareList.innerHTML = '<p class="muted">正在读取…</p>';
  try {
    const rows = await readMyShares();
    if (!rows.length) {
      els.shareList.innerHTML = '<p class="muted">还没有分享出去的文档。</p>';
      return;
    }
    els.shareList.innerHTML = rows.map((r) => {
      const where = [r.workspace, r.rel_path].filter(Boolean).join(" / ");
      const imgs = r.asset_count ? ` · ${r.asset_count} 张图` : "";
      const created = shareCreatedText(r.created_at);
      const exp = shareExpiryText(r.expires_at);
      const soon = exp === "已过期" || /剩 [1-9] 小时/.test(exp) ? " is-soon" : "";
      return `<div class="share-item" data-share="${escapeHtml(r.id)}" data-share-url="${escapeHtml(shareLink(r.id))}">
        <div class="share-item-main">
          <strong class="share-item-title">${escapeHtml(r.title || "（无标题）")}</strong>
          <span class="share-item-meta">${escapeHtml(where)}${created ? ` · ${escapeHtml(created)}` : ""}${imgs}</span>
          <span class="share-item-meta share-item-exp${soon}">${escapeHtml(exp)}</span>
        </div>
        <div class="share-item-actions">
          <button type="button" data-share-act="copy">复制</button>
          <button type="button" data-share-act="revoke" class="danger">删除</button>
        </div>
      </div>`;
    }).join("");
  } catch (err) {
    els.shareList.innerHTML = `<p class="muted">读取失败：${escapeHtml(shareErrMsg(err))}</p>`;
  }
}

async function openShareLinkDialog() {
  if (!state.currentPath) {
    showToast("先打开一篇文档再分享");
    return;
  }
  if (!shareReady()) {
    showToast("请先在「云端」面板登录后使用分享");
    return;
  }
  const t = currentShareTarget();
  if (!t) return;
  if (els.shareDocLabel) {
    els.shareDocLabel.textContent = `当前文档：${t.title}（${[t.workspace, t.relPath].filter(Boolean).join("/")}）`;
  }
  if (els.shareTtlSelect) els.shareTtlSelect.value = String(shareTtlDays());
  els.shareResult?.classList.add("hidden");
  els.shareRevokeBtn?.classList.add("hidden");
  els.shareRevokeBtn?.removeAttribute("data-share");
  setShareStatus("");
  els.shareLinkModal?.classList.remove("hidden");

  // 已有分享：直接展示链接与剩余有效期
  try {
    const live = await findLiveShare(t.workspace, t.relPath);
    if (live) {
      showShareUrl(shareLink(live.id));
      if (els.shareRevokeBtn) {
        els.shareRevokeBtn.classList.remove("hidden");
        els.shareRevokeBtn.dataset.share = live.id;
      }
      setShareStatus(`这篇已分享 · ${shareExpiryText(live.expires_at)}（再次「生成」会刷新内容与有效期）`);
    }
  } catch (err) {
    setShareStatus(`读取分享状态失败：${shareErrMsg(err)}`, true);
  }
  renderShareMine();
}

function closeShareLinkDialog() {
  els.shareLinkModal?.classList.add("hidden");
}

async function generateShareLink() {
  const t = currentShareTarget();
  if (!t) return;
  if (!t.content.trim()) {
    setShareStatus("这篇还没有内容可分享", true);
    return;
  }
  const ttl = setShareTtlDays(els.shareTtlSelect?.value);
  els.shareGenBtn && (els.shareGenBtn.disabled = true);
  setShareStatus("正在整理图片并上传…");
  try {
    const picked = await collectShareAssets(t.wsId, t.content);
    const { id, expiresAt } = await writeShare({
      workspace: t.workspace,
      relPath: t.relPath,
      title: t.title,
      content: t.content,
      assets: picked.assets,
    });
    const url = shareLink(id);
    showShareUrl(url);
    if (els.shareRevokeBtn) {
      els.shareRevokeBtn.classList.remove("hidden");
      els.shareRevokeBtn.dataset.share = id;
    }
    const parts = [];
    if (picked.assets.length) parts.push(`${picked.assets.length} 张图`);
    if (picked.missing) parts.push(`${picked.missing} 张未找到`);
    if (picked.tooBig) parts.push(`${picked.tooBig} 张过大未带走`);
    if (picked.truncated) parts.push(`${picked.truncated} 张超出 20 张上限未带走`);
    const tail = parts.length ? `（${parts.join("，")}）` : "";
    setShareStatus(`已生成${tail} · ${expiresAt ? `${ttl} 天后自动失效` : "永久有效，可随时删除"}`);
    renderShareMine();
  } catch (err) {
    setShareStatus(`生成失败：${shareErrMsg(err)}`, true);
  } finally {
    if (els.shareGenBtn) els.shareGenBtn.disabled = false;
  }
}

async function doRevokeShare(id) {
  if (!id) return;
  const ok = await customConfirm("删除这条分享链接？正文与图片会从云端彻底删除（不可恢复），访客立刻打不开。", {
    title: "删除分享链接",
    confirmText: "删除",
    cancelText: "保留",
    danger: true,
  });
  if (!ok) return;
  try {
    await revokeShare(id);
    els.shareRevokeBtn?.classList.add("hidden");
    els.shareResult?.classList.add("hidden");
    setShareStatus("分享链接已删除，正文与图片已从云端清除");
    renderShareMine();
  } catch (err) {
    setShareStatus(`删除失败：${shareErrMsg(err)}`, true);
  }
}

async function openNormalizeMdModal() {
  const data = await api.get("/api/workspaces");
  state.workspaces = data.workspaces || state.workspaces;
  const visible = state.workspaces.filter((ws) => ws.visible).slice(0, 2);
  if (!visible.length) return showToast("请先加载工作路径");
  els.normalizeWorkspaceList.innerHTML = visible
    .map((ws) => `<label><input type="checkbox" value="${escapeHtml(ws.id)}" checked /><span class="label-text">${escapeHtml(compactName(ws.name, 32))}<em>${escapeHtml(compactName(ws.root, 40))}</em></span></label>`)
    .join("");
  const boxes = els.normalizeExtensionChoices.querySelectorAll('input[type="checkbox"]');
  boxes.forEach((box) => {
    if (box.value === "*") box.checked = true;
  });
  els.normalizeMdModal.classList.remove("hidden");
}

function closeNormalizeMdModal() {
  els.normalizeMdModal.classList.add("hidden");
}

async function runNormalizeMd() {
  const workspaceIds = [...els.normalizeWorkspaceList.querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.value);
  const extensions = [...els.normalizeExtensionChoices.querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.value);
  if (!workspaceIds.length) return showToast("请至少选择一个工作路径");
  if (!extensions.length) return showToast("请至少选择一种扩展名");
  try {
    els.normalizeMdBtn.disabled = true;
    els.normalizeStatus.textContent = "正在转换...";
    const result = await api.post("/api/normalize-md", { workspaceIds, extensions });
    await bootstrap(true);
    state.graphReady = false;
    els.normalizeStatus.textContent = `已转换 ${result.changed || 0} 个文件`;
    closeNormalizeMdModal();
  } catch (error) {
    els.normalizeStatus.textContent = error.message || "转换失败";
  } finally {
    els.normalizeMdBtn.disabled = false;
  }
}
els.searchInput.addEventListener("focus", () => {
  if (els.searchInput.value.trim()) {
    runSearch();
  } else {
    showSearchHistory();
  }
});
document.addEventListener("click", closeSearchWhenIdle);
els.searchResults.addEventListener("click", (event) => {
  const button = event.target.closest("[data-path]");
  if (button) {
    els.searchResults.classList.add("hidden");
    setMode("view");
    openDoc(button.dataset.path, { searchTerm: button.dataset.query || els.searchInput.value.trim() });
  }
});
els.markdownView.addEventListener("click", (event) => {
  // JSON 折叠/展开已由 document 捕获阶段统一处理
  const img = event.target.closest("img");
  if (img && !img.closest(".code-block") && !img.closest(".chart-block")) {
    event.preventDefault();
    openImagePreview(img.src, img.alt || "");
    return;
  }
  // 图表块内的 SVG/Canvas 点击放大由 renderChartsInPreview 内部处理
  if (event.target.closest(".chart-block svg") || event.target.closest(".chart-block canvas")) {
    return;
  }
  const taskInput = event.target.closest("input[data-task-line]");
  if (taskInput) {
    event.stopPropagation();
    toggleMarkdownTask(taskInput);
    return;
  }
  const copy = event.target.closest(".code-copy");
  if (copy) {
    const code = copy.closest(".code-block")?.querySelector("code")?.innerText || "";
    navigator.clipboard?.writeText(code).then(() => showToast("\u4ee3\u7801\u5df2\u590d\u5236"));
    return;
  }
  const link = event.target.closest("[data-doc-link]");
  if (!link) return;
  event.preventDefault();
  event.stopPropagation();
  const label = link.dataset.docLink.toLowerCase();
  // 优先按 title 精确命中（O(1) 索引），失败再按 path endWith(`${label}.md`) 扫。
  // wikilink 绝大多数是 [[标题]] 或 [[xxx.md]]，title 索引命中可从 O(N) → O(1)。
  let file = null;
  const byTitle = state.flatFilesByTitleLower.get(label);
  if (byTitle && byTitle.length === 1) file = byTitle[0];
  if (!file) {
    const mdSuffix = `${label}.md`;
    for (const f of state.flatFiles) {
      if (f.path.length >= mdSuffix.length && f.path.toLowerCase().slice(-mdSuffix.length) === mdSuffix) {
        file = f; break;
      }
    }
  }
  if (file) openDoc(file.path);
  else showToast("未找到对应文档");
});
els.markdownView.addEventListener("copy", (event) => {
  const selection = window.getSelection();
  if (selection && selection.toString().trim()) {
    showToast("已复制到剪贴板");
  }
});
els.preview.addEventListener("click", async (event) => {
  // JSON 折叠/展开已由 document 捕获阶段统一处理
  const img = event.target.closest("img");
  if (img && !img.closest(".code-block") && !img.closest(".chart-block")) {
    event.preventDefault();
    openImagePreview(img.src, img.alt || "");
    return;
  }
  // 图表块内的 SVG/Canvas 点击放大由 renderChartsInPreview 内部处理
  if (event.target.closest(".chart-block svg") || event.target.closest(".chart-block canvas")) {
    return;
  }
  // 需求8：编辑模式预览栏中，http/https/mailto/tel 链接不内部打开，
  // 跳转到系统默认浏览器，减少内嵌 WebView 或当前页签离开导致的稳定性损失。
  const link = event.target.closest("a[href]");
  if (link && link.getAttribute("href")) {
    const href = link.getAttribute("href");
    if (/^(https?:|mailto:|tel:)/i.test(href)) {
      event.preventDefault();
      event.stopPropagation();
      try {
        await api.post("/api/open-url", { url: href });
      } catch (_) {
        // 失败回退：新标签打开，避免当前页签被替换离开应用
        window.open(href, "_blank", "noopener,noreferrer");
      }
      return;
    }
  }
  const wikiLink = event.target.closest("[data-doc-link]");
  if (wikiLink) {
    event.preventDefault();
    event.stopPropagation();
    const label = wikiLink.dataset.docLink.toLowerCase();
    let file = null;
    const byTitle = state.flatFilesByTitleLower.get(label);
    if (byTitle && byTitle.length === 1) file = byTitle[0];
    if (!file) {
      const mdSuffix = `${label}.md`;
      for (const f of state.flatFiles) {
        if (f.path.length >= mdSuffix.length && f.path.toLowerCase().slice(-mdSuffix.length) === mdSuffix) {
          file = f; break;
        }
      }
    }
    if (file) openDoc(file.path);
    else showToast("未找到对应文档");
    return;
  }
  const taskInput = event.target.closest("input[data-task-line]");
  if (taskInput) {
    event.stopPropagation();
    toggleMarkdownTask(taskInput);
    return;
  }
  const tableTool = event.target.closest("[data-table-action]");
  if (tableTool) {
    event.stopPropagation();
    const tools = tableTool.closest(".md-table-tools");
    const start = tools?.dataset.tableStart;
    if (start != null) expandMarkdownTable(start, tableTool.dataset.tableAction);
    return;
  }
  const copy = event.target.closest(".code-copy");
  if (!copy) return;
  const code = copy.closest(".code-block")?.querySelector("code")?.innerText || "";
  navigator.clipboard?.writeText(code).then(() => showToast("\u4ee3\u7801\u5df2\u590d\u5236"));
});
// 需求8：阅读模式（阅读栏）markdownView 中链接同样处理：外部链接走系统默认浏览器
els.markdownView.addEventListener("click", async (event) => {
  // JSON 折叠/展开已由 document 捕获阶段统一处理
  const img = event.target.closest("img");
  if (img && !img.closest(".code-block") && !img.closest(".chart-block")) {
    event.preventDefault();
    openImagePreview(img.src, img.alt || "");
    return;
  }
  // 图表块内的 SVG/Canvas 点击放大由 renderChartsInPreview 内部处理
  if (event.target.closest(".chart-block svg") || event.target.closest(".chart-block canvas")) {
    return;
  }
  const wikiLink = event.target.closest("[data-doc-link]");
  if (wikiLink) return;
  const link = event.target.closest("a[href]");
  if (link && link.getAttribute("href")) {
    const href = link.getAttribute("href");
    if (/^(https?:|mailto:|tel:)/i.test(href)) {
      event.preventDefault();
      try {
        await api.post("/api/open-url", { url: href });
      } catch (_) {
        window.open(href, "_blank", "noopener,noreferrer");
      }
      return;
    }
  }
});
els.readerOutline.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-outline-toggle]");
  if (toggle) {
    const group = toggle.closest(".outline-group");
    const collapsed = group.classList.toggle("is-collapsed");
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.title = collapsed ? "展开三级目录" : "收起三级目录";
    return;
  }
  const button = event.target.closest("[data-heading]");
  if (!button) return;
  let target = els.markdownView.querySelector(`#${CSS.escape(button.dataset.heading)}`);
  if (!target) {
    const level = parseInt(button.dataset.level) || 2;
    const selector = `h${level}`;
    target = [...els.markdownView.querySelectorAll(selector)]
      .find((heading) => plainText(heading.textContent) === button.dataset.title);
  }
  scrollReaderToElement(target, "auto");
});
els.editor.addEventListener("input", () => {
  state.currentContent = els.editor.value;
  updateLargeDocumentState(state.currentContent);
  recordUndo(state.currentContent);
  setSaveStatus("\u672a\u4fdd\u5b58", true);
  schedulePreviewUpdate();
  scheduleAutoSave();
  saveDraft();
  hideAiEditHintPopover();
  scheduleAiEditHint();
});
els.editor.addEventListener("compositionstart", () => {
  state.autoSave.composing = true;
  clearAiEditHintTimer();
});
els.editor.addEventListener("compositionend", () => {
  state.autoSave.composing = false;
  scheduleAutoSave();
  scheduleAiEditHint();
});
els.editor.addEventListener("select", () => { syncPreviewToEditor(); scheduleAiEditHint(); }, { passive: true });

function addLineCursor(direction) {
  const value = els.editor.value;
  const start = els.editor.selectionStart ?? 0;
  const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const column = start - lineStart;
  const targetStart = direction < 0 ? lineStart - 1 : value.indexOf("\n", start);
  if (targetStart < 0 || targetStart > value.length) return false;
  const nextLineStart = direction < 0
    ? value.lastIndexOf("\n", Math.max(0, targetStart - 1)) + 1
    : targetStart + 1;
  const nextLineEnd = value.indexOf("\n", nextLineStart);
  const target = Math.min(nextLineStart + column, nextLineEnd < 0 ? value.length : nextLineEnd);
  if (target === start || state.secondaryCursors.includes(target)) return false;
  state.secondaryCursors = [...new Set([...state.secondaryCursors, target])].sort((a, b) => a - b);
  lastInputLength = value.length;
  lastInputValue = value;
  updateMultiCursorDisplay();
  return true;
}

function selectAllMatchingWords() {
  const value = els.editor.value;
  let start = els.editor.selectionStart ?? 0;
  let end = els.editor.selectionEnd ?? start;
  if (start === end) {
    const match = value.slice(0, start).match(/[\\p{L}\\p{N}_-]+$/u);
    const right = value.slice(start).match(/^[\\p{L}\\p{N}_-]+/u);
    start -= match?.[0].length || 0;
    end += right?.[0].length || 0;
  }
  const word = value.slice(start, end);
  if (!word.trim()) return false;
  const positions = [];
  let cursor = 0;
  while (true) {
    const found = value.indexOf(word, cursor);
    if (found < 0) break;
    if (found !== start) positions.push(found);
    cursor = found + Math.max(1, word.length);
  }
  els.editor.setSelectionRange(start, end);
  state.secondaryCursors = positions;
  lastInputLength = value.length;
  lastInputValue = value;
  updateMultiCursorDisplay();
  return true;
}

els.editor.addEventListener("keydown", (event) => {
  const mod = event.ctrlKey || event.metaKey;
  // 编辑器内 Ctrl/Cmd + +/-/0：调整编辑器字体大小。
  // 必须在这里（捕获到 #editor 本身的 keydown）高优先前置处理：
  // CodeMirror 会吞掉编辑区内的大量快捷键，document级监听常常拿不到事件，导致用户反馈"没生效"。
  // 对 +/-/= 三处位置均识别（= 键按 Shift 会生成 +，不按 Shift 就是 =，两者都是Ctrl+放大）。
  if (mod && !event.altKey && !event.shiftKey && (event.key === "=" || event.key === "+")) {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(1);
    return;
  }
  if (mod && !event.altKey && !event.shiftKey && event.key === "-") {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(-1);
    return;
  }
  if (mod && !event.altKey && !event.shiftKey && event.key === "0") {
    event.preventDefault();
    event.stopPropagation();
    adjustEditorFontSize(0);
    return;
  }
  const handled = (() => {
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      if (!els.editorSearchPopup.classList.contains("hidden")) {
        closeEditorSearch();
      } else {
        openEditorSearch();
      }
      return true;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      setImmersiveEditing(!state.immersive);
      return true;
    }
    if (event.key === "Escape" && state.immersive) {
      event.preventDefault();
      event.stopPropagation();
      setImmersiveEditing(false);
      return true;
    }
    if (expandSequenceOnEnter(event)) {
      event.stopPropagation();
      return true;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      const start = els.editor.selectionStart;
      const lineStart = els.editor.value.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = els.editor.value.indexOf("\n", start);
      const line = els.editor.value.substring(lineStart, lineEnd === -1 ? els.editor.value.length : lineEnd);
    
      const headingMatch = line.match(/^(#+)\s+(.+)$/);
      const imageMatch = line.match(/^!\[([^\]]*)\]\(([^)]+)\)/);
    
      if (headingMatch) {
        insertAtCursor("    ");
      } else if (imageMatch) {
        insertAtCursor("    ");
      } else {
        insertAtCursor("    ");
      }
      return true;
    }
    if (mod && event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      addLineCursor(event.key === "ArrowUp" ? -1 : 1);
      return true;
    }
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "i" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        openAiInlineDialog();
        return true;
      }
      if (key === "u" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        toggleAiDrawer(!state.ai.open);
        return true;
      }
      const format = {
        b: "bold",
        k: "link",
        "`": "code",
        "1": "h1",
        "2": "h2",
        "3": "h3",
      }[key];
      if (format && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        applyFormat(format);
        return true;
      }
      if (event.shiftKey && key === "7") {
        event.preventDefault();
        event.stopPropagation();
        applyFormat("ol");
        return true;
      }
      if (event.shiftKey && key === "8") {
        event.preventDefault();
        event.stopPropagation();
        applyFormat("ul");
        return true;
      }
    }
    if (mod && event.key === ";") {
      event.preventDefault();
      event.stopPropagation();
      const now = new Date();
      const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      insertAtCursor(dateStr);
      return true;
    }
    if (mod && event.key === "'") {
      event.preventDefault();
      event.stopPropagation();
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
      insertAtCursor(timeStr);
      return true;
    }
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopPropagation();
      saveCurrentDoc({ refreshTree: true });
      return true;
    }
    // Ctrl+D 向下复制选中行（多行选区复制全部所选行）。
    // 直接在捕获阶段处理，避免 CodeMirror keymap 与搜索扩展的 Mod-d 冲突。
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "d") {
      event.preventDefault();
      event.stopPropagation();
      const value = els.editor.value;
      const start = els.editor.selectionStart;
      const end = els.editor.selectionEnd;
      // 选区落在下一行行首时归属上一行，避免多复制一条空行。
      const effectiveEnd = Math.max(start, end - 1);
      const firstLineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      let lastLineEnd = value.indexOf("\n", effectiveEnd);
      if (lastLineEnd === -1) lastLineEnd = value.length;
      const text = value.slice(firstLineStart, lastLineEnd);
      const insert = "\n" + text;
      // 在最后一行行尾插入复制内容，保留滚动位置避免闪烁。
      const savedScrollTop = els.editor.scrollTop;
      const savedScrollLeft = els.editor.scrollLeft;
      els.editor.setRangeText(insert, lastLineEnd, lastLineEnd, "end");
      els.editor.scrollTop = savedScrollTop;
      els.editor.scrollLeft = savedScrollLeft;
      requestAnimationFrame(() => {
        els.editor.scrollTop = savedScrollTop;
        els.editor.scrollLeft = savedScrollLeft;
      });
      els.editor.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    // AI 快捷键：Ctrl+Shift+A 代码补全 / Ctrl+Shift+/ 生成注释 / Ctrl+Shift+P 润色 / Ctrl+Shift+X 续写
    if (mod && event.shiftKey) {
      const aiKey = event.key.toLowerCase();
      // Shift+/ 在多数键盘上产出 "?"，两者均识别为"生成注释"。
      const aiMode = { a: "code", "/": "comment", "?": "comment", p: "polish", x: "continue" }[aiKey];
      if (aiMode) {
        event.preventDefault();
        event.stopPropagation();
        runAiTransform(aiMode);
        return true;
      }
    }
    if (mod && event.key.toLowerCase() === "m") {
      event.preventDefault();
      event.stopPropagation();
      const value = els.editor.value;
      const start = els.editor.selectionStart;
      const end = els.editor.selectionEnd;
      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = value.indexOf("\n", end);
      const removeEnd = lineEnd === -1 ? value.length : lineEnd + 1;
      // 保留编辑器滚动位置，避免删行后光标跳行与界面闪烁打断心流。
      const savedScrollTop = els.editor.scrollTop;
      const savedScrollLeft = els.editor.scrollLeft;
      els.editor.setRangeText("", lineStart, removeEnd, "start");
      const newCursorPos = Math.max(0, Math.min(els.editor.value.length, lineStart));
      els.editor.setSelectionRange(newCursorPos, newCursorPos);
      els.editor.scrollTop = savedScrollTop;
      els.editor.scrollLeft = savedScrollLeft;
      requestAnimationFrame(() => {
        els.editor.scrollTop = savedScrollTop;
        els.editor.scrollLeft = savedScrollLeft;
      });
      els.editor.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    if (event.altKey && event.shiftKey && !["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const value = els.editor.value;
      const start = els.editor.selectionStart;
      const lineNum = (pos) => value.substring(0, pos).split("\n").length;
      const posFromLine = (line) => {
        const lines = value.split("\n");
        if (line <= 1) return 0;
        if (line > lines.length) return value.length;
        return lines.slice(0, line - 1).reduce((acc, l) => acc + l.length + 1, 0);
      };
      const currentLine = lineNum(start);
      if (event.key === "ArrowDown") {
        if (currentLine < value.split("\n").length) {
          const targetPos = posFromLine(currentLine + 1);
          if (!state.secondaryCursors.includes(targetPos)) {
            state.secondaryCursors.push(targetPos);
            state.secondaryCursors.sort((a, b) => a - b);
          }
        }
      } else if (event.key === "ArrowUp") {
        if (currentLine > 1) {
          const targetPos = posFromLine(currentLine - 1);
          if (!state.secondaryCursors.includes(targetPos)) {
            state.secondaryCursors.push(targetPos);
            state.secondaryCursors.sort((a, b) => a - b);
          }
        }
      } else if (event.key >= "1" && event.key <= "9") {
        const count = parseInt(event.key);
        for (let i = 1; i <= count; i++) {
          const targetLine = currentLine + i;
          if (targetLine <= value.split("\n").length) {
            const targetPos = posFromLine(targetLine);
            if (!state.secondaryCursors.includes(targetPos)) {
              state.secondaryCursors.push(targetPos);
            }
          }
        }
        state.secondaryCursors.sort((a, b) => a - b);
      } else if (event.key === "Escape") {
        state.secondaryCursors = [];
      }
      updateMultiCursorDisplay();
      return true;
    }
    if (mod && !event.altKey && !event.shiftKey && (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y")) {
      if (event.defaultPrevented) return false;
      event.preventDefault();
      event.stopPropagation();
      if (event.key.toLowerCase() === "z" && !event.shiftKey) {
        undoEditor();
      } else {
        redoEditor();
      }
      return true;
    }
    return false;
  })();
  if (handled) return;
}, true);

let lastInputLength = 0;
let lastInputValue = "";
let isMultiCursorEditing = false;

els.editor.addEventListener("input", () => {
  if (isMultiCursorEditing) return;
  
  if (state.secondaryCursors.length === 0) {
    lastInputLength = els.editor.value.length;
    lastInputValue = els.editor.value;
    return;
  }
  
  const newValue = els.editor.value;
  const oldValue = lastInputValue;
  let changeStart = 0;
  while (changeStart < oldValue.length && changeStart < newValue.length && oldValue[changeStart] === newValue[changeStart]) changeStart += 1;
  let oldTail = oldValue.length;
  let newTail = newValue.length;
  while (oldTail > changeStart && newTail > changeStart && oldValue[oldTail - 1] === newValue[newTail - 1]) {
    oldTail -= 1;
    newTail -= 1;
  }
  const removedText = oldValue.slice(changeStart, oldTail);
  const insertedText = newValue.slice(changeStart, newTail);
  const diff = newValue.length - lastInputLength;
  
  if (diff !== 0) {
    isMultiCursorEditing = true;
    
    const primaryStart = els.editor.selectionStart;
    const primaryEnd = els.editor.selectionEnd;
    const primaryDelta = insertedText.length - removedText.length;
    [...state.secondaryCursors].sort((a, b) => b - a).forEach((cursorPos) => {
      const targetPos = cursorPos + (cursorPos >= changeStart ? primaryDelta : 0);
      els.editor.value = els.editor.value.slice(0, targetPos) + insertedText + els.editor.value.slice(targetPos + removedText.length);
    });
    els.editor.selectionStart = primaryStart;
    els.editor.selectionEnd = primaryEnd;
    state.secondaryCursors = state.secondaryCursors.map(pos => pos + (pos >= changeStart ? primaryDelta : 0));
    
    isMultiCursorEditing = false;
  }
  
  lastInputLength = els.editor.value.length;
  lastInputValue = els.editor.value;
});

function updateMultiCursorDisplay() {
  let overlay = document.getElementById("cursor-overlay");
  if (!overlay || overlay.parentElement !== els.editorPanel) {
    if (overlay) overlay.remove();
    overlay = document.createElement("div");
    overlay.id = "cursor-overlay";
    els.editorPanel.appendChild(overlay);
  }
  
  if (state.mode !== "edit") {
    overlay.style.display = "none";
    return;
  }
  const editorHost = els.editor.host || els.editor;
  const editorRect = editorHost.getBoundingClientRect();
  const panelRect = els.editorPanel.getBoundingClientRect();
  const computedStyle = window.getComputedStyle(editorHost);
  const lineHeight = parseInt(computedStyle.lineHeight) || 20;
  const fontSize = parseInt(computedStyle.fontSize) || 14;
  const charWidth = fontSize * 0.6;
  
  overlay.style.left = `${editorRect.left - panelRect.left}px`;
  overlay.style.top = `${editorRect.top - panelRect.top}px`;
  overlay.style.width = `${editorRect.width}px`;
  overlay.style.height = `${editorRect.height}px`;
  
  const paddingLeft = parseInt(computedStyle.paddingLeft) || 22;
  const paddingTop = parseInt(computedStyle.paddingTop) || 22;
  
  overlay.innerHTML = state.secondaryCursors.map((pos) => {
    const value = els.editor.value.substring(0, pos);
    const lines = value.split("\n");
    const row = lines.length - 1;
    const col = lines[lines.length - 1].length;
    
    const top = row * lineHeight + paddingTop - els.editor.scrollTop;
    const left = col * charWidth + paddingLeft - els.editor.scrollLeft;
    
    return `<div class="secondary-cursor" style="top: ${top}px; left: ${left}px;"></div>`;
  }).join("");
  
  overlay.style.display = state.secondaryCursors.length > 0 ? "block" : "none";
}

els.editor.addEventListener("scroll", () => {
  syncPreviewToEditor(false);
  hideAiEditHintPopover();
  updateMultiCursorDisplay();
}, { passive: true });

// Capture before CodeMirror's native paste handler so auto-wrapping replaces
// the paste instead of inserting a second, unwrapped copy afterwards.
els.editor.addEventListener("paste", handleEditorPaste, { capture: true });
els.sidebarResizer.addEventListener("pointerdown", startSidebarResize);
els.sidebarResizer.addEventListener("pointermove", moveSidebarResize);
els.sidebarResizer.addEventListener("pointerup", endSidebarResize);
els.sidebarResizer.addEventListener("pointercancel", endSidebarResize);
els.sidebarHideBtn.addEventListener("click", () => setSidebarCollapsed(true));
els.sidebarShowBtn.addEventListener("click", () => setSidebarCollapsed(!state.sidebarCollapsed));
els.aiBtn?.addEventListener("click", () => toggleAiDrawer());
// 云端同步入口：自包含模块，只挂一个按钮的 click，不参与任何既有状态。
// reload 回调：云端同步写回本机文件后，用它重扫文件树与计数（bootstrap 已声明，故安全）。
initCloudSync({ reload: () => bootstrap(true) });
els.aiCloseBtn?.addEventListener("click", () => toggleAiDrawer(false));
els.aiClearBtn?.addEventListener("click", () => {
  state.ai.messages = [];
  saveAiHistory();
  renderAiMessages();
  showToast("本地对话已清理");
});
els.aiRewriteBtn?.addEventListener("click", () => {
  state.ai.selection = null;
  runAiTransform("rewrite");
});
els.aiForm?.addEventListener("submit", submitAiQuestion);
els.aiQuestion?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    submitAiQuestion(event);
  }
});
els.aiMessages?.addEventListener("click", (event) => {
  const button = event.target.closest(".ai-source");
  if (button) jumpToAiSource({ path: button.dataset.path, heading: button.dataset.heading });
});
els.aiSelectionMenu?.addEventListener("pointerdown", (event) => event.preventDefault());
els.aiSelectionMenu?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-ai-transform]");
  if (button) runAiTransform(button.dataset.aiTransform);
});
els.aiTransformCloseBtn?.addEventListener("click", closeAiTransformModal);
els.aiTransformCancelBtn?.addEventListener("click", closeAiTransformModal);
els.aiTransformModal?.addEventListener("click", (event) => {
  if (event.target === els.aiTransformModal) closeAiTransformModal();
});
els.aiTransformGenerateBtn?.addEventListener("click", () => {
  // 生成按钮：用当前模式 + 保留用户已输入的自定义要求
  const mode = state.ai.transform?.mode || "rewrite";
  runAiTransform(mode, { preserveInstruction: true });
});
els.aiTransformInsertBtn?.addEventListener("click", insertAiTransform);
els.aiTransformCreateBtn?.addEventListener("click", createAiTransformDocument);
document.addEventListener("selectionchange", debounce(refreshAiSelectionMenu, 80));
els.editor?.addEventListener("select", refreshAiSelectionMenu);
els.editor?.addEventListener("mouseup", refreshAiSelectionMenu);
els.editor?.addEventListener("keyup", refreshAiSelectionMenu);

async function openSettings() {
  applySettings();
  renderDefaultWorkspaceChoices();
  renderScreenshotSaveChoices();
  els.settingsModal.classList.remove("hidden");
  await checkLicenseStatus();
  await Promise.all([loadAiStatus(), loadAgentPolicyStatus()]);
}
els.settingsBtn?.addEventListener("click", openSettings);

els.goToLicenseBtn?.addEventListener("click", () => {
  els.licenseModal.classList.add("hidden");
  els.settingsModal.classList.remove("hidden");
  document.querySelectorAll(".settings-nav-item").forEach((t) => {
    t.classList.toggle("active", t.dataset.settingsTab === "license");
  });
  document.querySelectorAll(".settings-panel").forEach((p) => {
    p.classList.toggle("active", p.dataset.settingsPanel === "license");
  });
  checkLicenseStatus();
});

// 授权管理 —— localStorage 持久化 + 首屏本地缓存优先 + 后台联网确认
const LICENSE_CACHE_KEY = "license_cache_v1";
const LICENSE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟有效（同后台定时检查周期）
const LICENSE_NET_TIMEOUT_MS = 3000;           // 常规联网校验 3s 超时（缓存已热，正常 <100ms）
const LICENSE_FIRST_TIMEOUT_MS = 12000;         // 首次（进程冷启动）校验超时：后端此时可能正在跑
                                               // WMI 硬件指纹查询（实测 2~5s，慢机器更久），
                                               // 用 3s 会把「正在算」误判成「未授权」并弹全屏授权窗。

function applyLicenseResultUI(result) {
  if (!result) return;
  if (result.activated) {
    els.licenseUnactivated?.classList.add("hidden");
    els.licenseActivated?.classList.remove("hidden");
    if (els.activatedMachineCode) els.activatedMachineCode.textContent = result.machineCode || "";
    if (els.licenseExpiry) {
      if (result.expiry > 0) {
        els.licenseExpiry.textContent = new Date(result.expiry).toLocaleDateString("zh-CN");
        els.licenseExpiryRow.classList.remove("hidden");
      } else {
        els.licenseExpiry.textContent = "永久";
        els.licenseExpiryRow.classList.remove("hidden");
      }
    }
    if (result.timeRolledBack && els.licenseWarning) {
      els.licenseWarning.textContent = "⚠️ 检测到系统时间曾回拨，当前授权仍有效。请勿再次回拨时间。";
      els.licenseWarning.classList.remove("hidden");
    } else if (els.licenseWarning) {
      els.licenseWarning.classList.add("hidden");
    }
  } else {
    els.licenseUnactivated?.classList.remove("hidden");
    els.licenseActivated?.classList.add("hidden");
    if (els.machineCodeDisplay) els.machineCodeDisplay.textContent = result.machineCode || "获取失败";
    if (els.licenseWarning && result.error && result.error.includes("时间回拨")) {
      els.licenseWarning.textContent = `⚠️ ${result.error}`;
      els.licenseWarning.classList.remove("hidden");
    } else if (els.licenseWarning) {
      els.licenseWarning.classList.add("hidden");
    }
  }
}

// 内存镜像缓存：WebView2 的「跟踪防护」等策略偶尔会直接阻断 localStorage，
// 此时若只依赖 localStorage，每次授权检查都要重新走一遍后端（可能触发 WMI 慢查询）。
// 这里额外保留一份内存缓存，localStorage 不可用时仍能命中。
let _licenseMemCache = null;

function getLicenseCache() {
  try {
    const raw = localStorage.getItem(LICENSE_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.result) {
        const age = Date.now() - (parsed.savedAt || 0);
        if (age >= 0) return { result: parsed.result, savedAt: parsed.savedAt || 0, age };
      }
    }
  } catch (_) { /* localStorage 被阻断/损坏 → 落到内存缓存 */ }
  if (_licenseMemCache) {
    const age = Date.now() - (_licenseMemCache.savedAt || 0);
    if (age >= 0) {
      return { result: _licenseMemCache.result, savedAt: _licenseMemCache.savedAt || 0, age };
    }
  }
  return null;
}

function setLicenseCache(result) {
  _licenseMemCache = { result, savedAt: Date.now() };
  try {
    localStorage.setItem(LICENSE_CACHE_KEY, JSON.stringify({
      result, savedAt: Date.now(),
    }));
  } catch (_) {}
}

async function checkLicenseStatus(opts) {
  const skipNet = opts && opts.skipNetwork === true;
  // 首次（冷启动）校验用更宽松的超时：后端可能要现算一次 WMI 硬件指纹
  const timeoutMs = opts && opts.first ? LICENSE_FIRST_TIMEOUT_MS : LICENSE_NET_TIMEOUT_MS;
  // 1) 先走缓存（skipNetwork=true 的首屏快速路径只返回缓存）
  if (skipNet) {
    const c = getLicenseCache();
    if (c && c.age < LICENSE_CACHE_TTL_MS && c.result) {
      state.licenseValidatedAt = c.savedAt || Date.now();
      applyLicenseResultUI(c.result);
      return c.result;
    }
    return { activated: false, _cacheMiss: true };
  }
  // 2) 正常路径：/api/license/check 拉取，带超时避免网络波动拖慢启动
  //    注意：api.get 的底层可能走 Tauri IPC（无 AbortSignal），因此这里 Promise.race 超时只是
  //    *逻辑层面* 的早返回，底层 HTTP/IPC 请求仍可能继续执行并更新缓存（不影响启动时间）。
  //    后端 license::prewarm_caches() 在启动时已预热硬件指纹缓存，正常响应 <100ms。
  try {
    let timer = null;
    const timeoutP = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error("timeout")), timeoutMs);
    });
    const reqPromise = api.get("/api/license/check").then((r) => {
      // 请求在超时后才回来也刷新缓存（静默），下次启动命中
      try {
        if (r.activated) { setLicenseCache(r); state.licenseValidatedAt = Date.now(); }
        else { setLicenseCache(r); state.licenseValidatedAt = 0; }
      } catch (_) {}
      return r;
    });
    const result = await Promise.race([reqPromise, timeoutP]);
    if (timer) clearTimeout(timer);
    if (result.activated) {
      state.licenseValidatedAt = Date.now();
      setLicenseCache(result);
    } else {
      state.licenseValidatedAt = 0;
      setLicenseCache(result);
    }
    applyLicenseResultUI(result);
    return result;
  } catch (err) {
    // 网络失败：退回到缓存（若缓存有效则静默用缓存，不再标记 error UI）
    const c = getLicenseCache();
    if (c && c.age < LICENSE_CACHE_TTL_MS && c.result && c.result.activated) {
      state.licenseValidatedAt = c.savedAt || Date.now();
      applyLicenseResultUI(c.result);
      console.warn("License check network failed, using cache:", err && err.message);
      return c.result;
    }
    // 无有效缓存：这次失败大概率是「后端 WMI 冷启动慢」或网络瞬断，
    // 而不是真的未授权。绝不能据此把用户判成未授权（会弹出全屏授权窗）。
    // 返回 _transient 标记，由调用方决定重试；底层请求仍在继续，稍后会写入缓存。
    console.warn("License check inconclusive (transient):", err && err.message);
    if (els.licenseWarning) {
      els.licenseWarning.textContent = "授权状态确认中…";
      els.licenseWarning.classList.remove("hidden");
    }
    return { activated: false, _transient: true, error: err && err.message };
  }
}

async function openLicenseModal() {
  els.settingsModal.classList.remove("hidden");
  document.querySelectorAll(".settings-nav-item").forEach((t) => {
    t.classList.toggle("active", t.dataset.settingsTab === "license");
  });
  document.querySelectorAll(".settings-panel").forEach((p) => {
    p.classList.toggle("active", p.dataset.settingsPanel === "license");
  });
  await checkLicenseStatus();
}

if (els.licenseModal) {
  els.licenseModal.addEventListener("click", (event) => {
    if (startupLicensePending) return;
    if (event.target === els.licenseModal) els.licenseModal.classList.add("hidden");
  });
}
if (els.copyMachineCodeBtn) {
  els.copyMachineCodeBtn.addEventListener("click", async () => {
    const code = els.machineCodeDisplay?.textContent || "";
    if (!code || code === "加载中...") return;
    try {
      await navigator.clipboard.writeText(code);
      els.copyMachineCodeBtn.textContent = "已复制";
      setTimeout(() => { els.copyMachineCodeBtn.textContent = "复制"; }, 2000);
    } catch (_) {
      els.machineCodeDisplay?.select?.();
      document.execCommand?.("copy");
    }
  });
}
if (els.activateLicenseBtn) {
  els.activateLicenseBtn.addEventListener("click", async () => {
    const licenseKey = els.licenseKeyInput?.value?.trim();
    if (!licenseKey) {
      els.licenseStatus.textContent = "请输入授权码";
      els.licenseStatus.className = "license-status error";
      return;
    }
    els.activateLicenseBtn.disabled = true;
    els.activateLicenseBtn.textContent = "验证中...";
    try {
      const result = await api.post("/api/license/activate", { licenseKey });
      if (result.valid) {
        els.licenseStatus.textContent = "激活成功！";
        els.licenseStatus.className = "license-status success";
        await checkLicenseStatus();
        clearLicenseGate();
        window.dispatchEvent(new CustomEvent("license-activated", { detail: result }));
      } else {
        els.licenseStatus.textContent = result.error || "激活失败";
        els.licenseStatus.className = "license-status error";
      }
    } catch (err) {
      els.licenseStatus.textContent = `激活失败: ${err.message}`;
      els.licenseStatus.className = "license-status error";
    } finally {
      els.activateLicenseBtn.disabled = false;
      els.activateLicenseBtn.textContent = "激活授权";
    }
  });
}
if (els.deactivateLicenseBtn) {
  els.deactivateLicenseBtn.addEventListener("click", async () => {
    if (!await customConfirm("确定要解除当前设备的授权吗？", { title: "解除授权", danger: true })) return;
    els.deactivateLicenseBtn.disabled = true;
    try {
      await api.post("/api/license/deactivate", {});
      const result = await checkLicenseStatus();
      if (result.activated) throw new Error("授权凭据仍然有效，请重试");
      showToast("授权已解除，请重新授权");
      els.settingsModal?.classList.add("hidden");
      showLicenseGate("授权已解除，请重新授权");
    } catch (err) {
      showToast(`解除授权失败：${err.message}`);
    } finally {
      els.deactivateLicenseBtn.disabled = false;
    }
  });
}

[els.aiBaseUrl, els.aiEmbeddingModel, els.aiChatModel, els.aiDeepseekApiKey, els.aiDeepseekBaseUrl, els.aiDeepseekChatModel].filter(Boolean).forEach((input) => {
  input.addEventListener("input", () => {
    state.ai.configDirty = true;
  });
});

function aiCurrentProvider() {
  return state.ai.chatProvider === "deepseek" ? "deepseek" : "ollama";
}

function aiConfigPayload(embeddingModel) {
  const deepseekApiKey = els.aiDeepseekApiKey?.value.trim() || "";
  return {
    baseUrl: els.aiBaseUrl.value.trim(),
    embeddingModel: embeddingModel ?? els.aiEmbeddingModel.value.trim(),
    chatModel: els.aiChatModel.value.trim(),
    chatProvider: aiCurrentProvider(),
    // An empty password field means "keep the saved key", never erase it by accident.
    ...(deepseekApiKey ? { deepseekApiKey } : {}),
    deepseekBaseUrl: els.aiDeepseekBaseUrl?.value.trim() || "https://api.deepseek.com",
    deepseekChatModel: els.aiDeepseekChatModel?.value.trim() || "deepseek-chat",
    enabled: true,
  };
}

function setAiProvider(provider) {
  const current = provider === "deepseek" ? "deepseek" : "ollama";
  state.ai.chatProvider = current;
  if (els.aiProviderChoices) {
    els.aiProviderChoices.querySelectorAll("button").forEach((button) => {
      button.classList.toggle("active", button.dataset.provider === current);
    });
  }
  document.querySelectorAll(".ai-provider-fields").forEach((field) => {
    field.classList.toggle("hidden", field.dataset.providerFields !== current);
  });
}

if (els.aiProviderChoices) {
  els.aiProviderChoices.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-provider]");
    if (!button) return;
    setAiProvider(button.dataset.provider);
    state.ai.configDirty = true;
  });
}

els.aiTestBtn?.addEventListener("click", async () => {
  els.aiTestBtn.disabled = true;
  const provider = aiCurrentProvider();
  els.aiSettingsStatus.textContent = provider === "deepseek" ? "正在检测 DeepSeek..." : "正在检测 Ollama...";
  try {
    const requestedEmbeddingModel = els.aiEmbeddingModel.value.trim();
    const result = await api.post("/api/ai/test", aiConfigPayload());
    if (Array.isArray(result.models)) {
      els.aiModelChoices.innerHTML = result.models.map((model) => `<option value="${escapeHtml(model.name)}"></option>`).join("");
    }
    if (!els.aiEmbeddingModel.value) els.aiEmbeddingModel.value = result.recommendedEmbeddingModel || "";
    if (provider === "ollama" && !els.aiChatModel.value) els.aiChatModel.value = result.models?.find((model) => !/embed/i.test(model.name))?.name || "";
    if (result.embeddingCheck?.ok === false) {
      const recommendation = result.recommendedEmbeddingModel;
      if (recommendation && recommendation !== requestedEmbeddingModel) {
        els.aiEmbeddingModel.value = recommendation;
        state.ai.configDirty = true;
      }
      els.aiSettingsStatus.textContent = recommendation
        ? `${result.embeddingCheck.error} 已在输入框中建议本机可用模型“${recommendation}”，确认后保存配置。`
        : `${result.embeddingCheck.error} 本机未发现专用向量模型，可执行：ollama pull qwen3-embedding`;
      showToast("当前向量模型不可用，已给出修复建议");
      return;
    }
    if (result.chatCheck?.ok === false) {
      els.aiSettingsStatus.textContent = result.chatCheck.error;
      showToast(provider === "deepseek" ? "DeepSeek 连接失败" : "当前对话模型未安装或不可用");
      return;
    }
    const dimension = result.embeddingCheck?.dimension ? `，向量维度 ${result.embeddingCheck.dimension}` : "";
    const resolvedEmbedding = result.compatibility?.embedding?.resolvedName;
    const resolvedChat = result.compatibility?.chat?.resolvedName;
    const resolved = resolvedEmbedding || resolvedChat
      ? `；已匹配 ${[resolvedEmbedding, resolvedChat].filter(Boolean).join(" / ")}`
      : "";
    if (provider === "deepseek") {
      els.aiSettingsStatus.textContent = `DeepSeek 连接正常，对话模型 ${result.compatibility?.chat?.resolvedName || "deepseek-chat"}${dimension ? `；${dimension}` : ""}`;
    } else {
      els.aiSettingsStatus.textContent = `连接正常，发现 ${result.models?.length || 0} 个本地模型${dimension}${resolved}`;
    }
  } catch (error) { els.aiSettingsStatus.textContent = error.message || "连接失败"; }
  finally { els.aiTestBtn.disabled = false; }
});

els.aiSaveBtn?.addEventListener("click", async () => {
  els.aiSaveBtn.disabled = true;
  try {
    const result = await api.post("/api/ai/config", aiConfigPayload());
    state.ai.configDirty = false;
    setAiStatus(result.status);
    if (els.aiDeepseekApiKey) {
      els.aiDeepseekApiKey.value = "";
      els.aiDeepseekApiKey.placeholder = result.status?.deepseekApiKeyConfigured
        ? "已配置，留空则保持不变"
        : "sk-...";
    }
    showToast(result.rebuildRequired ? "配置已保存，正在重建语义索引" : "AI 配置已保存");
  } catch (error) {
    els.aiSettingsStatus.textContent = error.message || "保存失败";
    showToast(error.message || "保存失败");
  }
  finally { els.aiSaveBtn.disabled = false; }
});

els.aiDisableEmbeddingBtn?.addEventListener("click", async () => {
  els.aiDisableEmbeddingBtn.disabled = true;
  els.aiEmbeddingModel.value = "";
  state.ai.configDirty = true;
  els.aiSettingsStatus.textContent = "正在关闭向量索引并保留关键词检索…";
  try {
    const result = await api.post("/api/ai/config", aiConfigPayload(""));
    state.ai.configDirty = false;
    setAiStatus(result.status);
    showToast("已切换为仅关键词模式，可继续使用知识问答");
  } catch (error) {
    els.aiSettingsStatus.textContent = error.message || "切换失败";
    showToast(error.message || "切换失败");
  } finally {
    els.aiDisableEmbeddingBtn.disabled = false;
  }
});

els.aiReindexBtn?.addEventListener("click", async () => {
  els.aiReindexBtn.disabled = true;
  try {
    const result = await api.post("/api/ai/reindex", {});
    if (result.ok === false && result.error) {
      showToast(result.error);
    } else {
      setAiStatus(result.status);
      const skipped = result.skipped || 0;
      const total = result.totalFiles || 0;
      const parts = [`索引重建完成：${result.chunkCount} 分块，${result.documentCount} 文档`];
      if (skipped > 0) parts.push(`${skipped}/${total} 文件跳过`);
      showToast(parts.join("，"));
    }
  } catch (error) { showToast(error.message || "无法重建索引"); }
  finally { els.aiReindexBtn.disabled = false; }
});

els.standardizeFrontmatterBtn?.addEventListener("click", openFrontmatterPreview);
els.cancelFrontmatterBtn?.addEventListener("click", () => els.frontmatterModal.classList.add("hidden"));
els.applyFrontmatterBtn?.addEventListener("click", applyFrontmatterPreview);
els.frontmatterModal?.addEventListener("click", (event) => {
  if (event.target === els.frontmatterModal) els.frontmatterModal.classList.add("hidden");
});
els.createAgentPolicyBtn?.addEventListener("click", async () => {
  const workspaceId = state.activeWorkspaceId || state.defaultWorkspaceId;
  if (!await customConfirm("将在当前工作区的 .mytemple 目录创建 AGENTS.md。\nAI 写入仍需逐次确认，是否继续？", { title: "创建 AI 规则文件" })) return;
  try {
    await api.post("/api/agent/policy/create", { workspaceId, confirmed: true });
    await loadAgentPolicyStatus();
    showToast("AI 规则文件已创建");
  } catch (error) { showToast(error.message || "创建失败"); }
});

function renderDefaultWorkspaceChoices() {
  if (!els.defaultWorkspaceChoices) return;
  els.defaultWorkspaceChoices.innerHTML = state.workspaces
    .map((ws) => {
      const active = ws.id === state.defaultWorkspaceId ? "active" : "";
      return `<button type="button" data-id="${escapeHtml(ws.id)}" class="${active}">${escapeHtml(compactName(ws.name, 26))}</button>`;
    })
    .join("");
  els.defaultWorkspaceChoices.querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", async () => {
      try {
        const result = await api.post("/api/workspaces/set-default", { id: button.dataset.id });
        state.defaultWorkspaceId = result.defaultWorkspaceId || button.dataset.id;
        renderDefaultWorkspaceChoices();
        showToast("已设置默认工作路径");
      } catch (error) {
        showToast(error.message || "设置失败");
      }
    });
  });
}

function renderScreenshotSaveChoices() {
  if (!els.screenshotSaveChoices) return;
  const current = localStorage.getItem("screenshotSaveLocation") || "workspace";
  els.screenshotSaveChoices.querySelectorAll("button").forEach((button) => {
    button.classList.toggle("active", button.dataset.save === current);
  });
}

async function loadAboutInfo() {
  try {
    const result = await api.get("/api/version");
    if (result.version) {
      els.aboutVersion.textContent = result.version;
    }
    if (result.releaseDate) {
      els.aboutDate.textContent = "发布日期：" + result.releaseDate;
    }
    if (result.latestReleaseNotes || result.releaseNotes) {
      els.aboutReleaseNotes.textContent = result.latestReleaseNotes || result.releaseNotes;
    }
  } catch (error) {
    els.aboutVersion.textContent = "1.0.0";
    els.aboutDate.textContent = "";
    els.aboutReleaseNotes.textContent = "暂无更新日志";
  }
}

function loadKnowledgeSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem("knowledgeSettings") || "{}");
    if (els.kmReviewDays) els.kmReviewDays.value = saved.reviewDays || 30;
    if (els.kmEnableReminder) els.kmEnableReminder.checked = saved.enableReminder !== false;
  } catch {
    if (els.kmReviewDays) els.kmReviewDays.value = 30;
    if (els.kmEnableReminder) els.kmEnableReminder.checked = true;
  }
}

function persistKnowledgeSettings() {
  const next = {
    reviewDays: Math.max(7, Math.min(365, Number(els.kmReviewDays?.value) || 30)),
    enableReminder: Boolean(els.kmEnableReminder?.checked),
  };
  localStorage.setItem("knowledgeSettings", JSON.stringify(next));
}

function renderKmDocList(listEl, docs, stale = false) {
  if (!listEl) return;
  listEl.replaceChildren();
  if (!docs.length) {
    const empty = document.createElement("li");
    empty.className = "km-doc-empty";
    empty.textContent = "暂无待处理文档";
    listEl.append(empty);
    return;
  }
  for (const doc of docs) {
    const item = document.createElement("li");
    item.className = "km-doc-item";
    item.dataset.path = doc.path;
    const main = document.createElement("button");
    main.type = "button";
    main.className = "km-doc-open";
    const title = document.createElement("span");
    title.className = "km-doc-title";
    title.textContent = doc.title || doc.path;
    main.append(title);
    const meta = document.createElement("span");
    meta.className = "km-doc-meta";
    if (doc.workspace) meta.textContent += doc.workspace;
    if (stale) {
      const label = doc.daysSince < 0 ? "从未浏览" : `${doc.daysSince} 天未浏览`;
      meta.textContent += (meta.textContent ? " · " : "") + label;
    }
    if (meta.textContent) main.append(meta);
    main.addEventListener("click", () => {
      els.settingsModal?.classList.add("hidden");
      openDoc(doc.path);
    });
    item.append(main);
    listEl.append(item);
  }
}

async function loadKnowledgeHealth() {
  loadKnowledgeSettings();
  if (els.kmStats) els.kmStats.textContent = "正在分析知识脉络…";
  if (els.kmStatus) els.kmStatus.textContent = "正在分析知识脉络…";
  const days = Math.max(7, Math.min(365, Number(els.kmReviewDays?.value) || 30));
  try {
    const result = await api.get(`/api/knowledge/health?days=${days}`);
    const stats = result.stats || {};
    const reminderOn = els.kmEnableReminder?.checked !== false;
    if (els.kmStats) {
      els.kmStats.innerHTML = [
        `<div><span>文档总数</span><strong>${stats.documents || 0}</strong></div>`,
        `<div><span>缺标签</span><strong>${stats.missingTags || 0}</strong></div>`,
        `<div><span>缺链接</span><strong>${stats.missingLinks || 0}</strong></div>`,
        `<div><span>待温习</span><strong>${stats.staleDocs || 0}</strong></div>`,
      ].join("");
    }
    renderKnowledgeHealthScore(stats);
    if (els.kmMissingTagsCount) els.kmMissingTagsCount.textContent = String(stats.missingTags || 0);
    if (els.kmMissingLinksCount) els.kmMissingLinksCount.textContent = String(stats.missingLinks || 0);
    if (els.kmStaleCount) els.kmStaleCount.textContent = String(stats.staleDocs || 0);
    renderKmDocList(els.kmMissingTagsList, result.missingTags || []);
    renderKmDocList(els.kmMissingLinksList, result.missingLinks || []);
    renderKmDocList(els.kmStaleList, reminderOn ? (result.staleDocs || []) : [], true);
    if (els.kmStatus) {
      const tip = reminderOn
        ? `已分析 ${stats.documents || 0} 篇文档：${stats.missingTags || 0} 篇缺标签、${stats.missingLinks || 0} 篇缺链接、${stats.staleDocs || 0} 篇建议温习。`
        : `温习提醒已关闭。已分析 ${stats.documents || 0} 篇文档。`;
      els.kmStatus.textContent = tip;
    }
  } catch (error) {
    if (els.kmStats) els.kmStats.textContent = "";
    renderKnowledgeHealthScore(null);
    if (els.kmStatus) els.kmStatus.textContent = error.message || "分析失败";
  }
}

function renderKnowledgeHealthScore(stats) {
  const root = els.kmHealthScore;
  if (!root) return;
  if (!stats) {
    root.innerHTML = '<p class="muted">暂未分析</p>';
    return;
  }
  const score = Math.max(0, Math.min(100, Number(stats.healthScore) || 0));
  const breakdown = stats.scoreBreakdown || {};
  const level = score >= 85 ? { label: "优秀", cls: "km-score-excellent" }
    : score >= 70 ? { label: "良好", cls: "km-score-good" }
    : score >= 50 ? { label: "一般", cls: "km-score-fair" }
    : { label: "待改进", cls: "km-score-poor" };
  const items = ["link", "tag", "fresh", "concept"].map((key) => {
    const item = breakdown[key] || { score: 0, max: 0, label: "" };
    const pct = item.max > 0 ? Math.round((item.score / item.max) * 100) : 0;
    return `<div class="km-score-item">
      <div class="km-score-item-head"><span>${escapeHtml(item.label)}</span><strong>${item.score}/${item.max}</strong></div>
      <div class="km-score-bar"><span style="width:${pct}%"></span></div>
    </div>`;
  }).join("");
  root.innerHTML = `
    <div class="km-score-overview">
      <div class="km-score-ring ${level.cls}">
        <div class="km-score-ring-value">${score}</div>
        <div class="km-score-ring-label">${level.label}</div>
      </div>
      <div class="km-score-breakdown">${items}</div>
    </div>
    <p class="muted km-score-tip">满分 100 分：链接密度（40 分）反映文档双向链接建立程度；标签覆盖（30 分）反映知识脉络梳理程度；知识活跃（20 分）反映近期温习覆盖；概念关联（10 分）反映语义概念关联覆盖。</p>
  `;
}

if (els.kmRefreshBtn) {
  els.kmRefreshBtn.addEventListener("click", () => loadKnowledgeHealth());
}
if (els.kmReviewDays) {
  els.kmReviewDays.addEventListener("change", () => {
    persistKnowledgeSettings();
    loadKnowledgeHealth();
  });
}
if (els.kmEnableReminder) {
  els.kmEnableReminder.addEventListener("change", () => {
    persistKnowledgeSettings();
    loadKnowledgeHealth();
  });
}

els.closeSettingsBtn.addEventListener("click", () => {
  if (startupLicensePending) return;
  els.settingsModal.classList.add("hidden");
});
els.settingsModal.addEventListener("click", (event) => {
  if (startupLicensePending) return;
  if (event.target === els.settingsModal) els.settingsModal.classList.add("hidden");
});

document.querySelectorAll(".settings-nav-item").forEach((tab) => {
  tab.addEventListener("click", () => {
    const target = tab.dataset.settingsTab;
    document.querySelectorAll(".settings-nav-item").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".settings-panel").forEach((p) => {
      p.classList.toggle("active", p.dataset.settingsPanel === target);
    });
    if (target === "about") {
      loadAboutInfo();
    }
    if (target === "knowledge") {
      loadKnowledgeHealth();
    }
    if (target === "lan") {
      refreshLanShareUI();
    }
  });
});

// ── 局域网共享（设置面板 ⇄ 后端 /api/lan/*） ─────────────────

const lanEls = {
  toggle: document.getElementById("lanShareToggle"),
  info: document.getElementById("lanShareInfo"),
  url: document.getElementById("lanShareUrl"),
  pin: document.getElementById("lanSharePin"),
  copyBtn: document.getElementById("lanCopyBtn"),
  pinRegenBtn: document.getElementById("lanPinRegenBtn"),
  modeChoices: document.getElementById("lanModeChoices"),
  guests: document.getElementById("lanGuests"),
  wsList: document.getElementById("lanWsList"),
};

let lanShareFirstEnable = true;

// /api/lan/* 管理端点走 json_ok（{ok, data:{...}}），而 api 层（fetchOrInvoke）不做解包；
// 访客协议与 /api/workspaces 是平铺的。这里统一兜一层，两种形态都接受。
function lanUnwrap(r) {
  if (r && typeof r === "object" && !("enabled" in r) && r.data && typeof r.data === "object") {
    return r.data;
  }
  return r || {};
}

// 工作区多选缓存（refreshLanShareUI 每次刷新）
let lanWsCache = [];
let lanWsShared = []; // 共享白名单（空 = 全部共享）

function lanShareRender(sRaw) {
  const s = lanUnwrap(sRaw);
  if (!s || typeof s !== "object") return;
  lanEls.toggle.checked = !!s.enabled;
  // 注意用 .hidden 类（带 !important）：HTML hidden 属性会被 .settings-section 的
  // display 规则覆盖导致隐藏不掉（2026-11-12 用户实测教训）。
  lanEls.info.classList.toggle("hidden", !s.enabled);
  const ip = (s.ips && s.ips[0]) || "";
  lanEls.url.textContent = s.enabled && ip ? `http://${ip}:${s.port}/` : "—";
  lanEls.pin.textContent = s.enabled ? (s.pin || "—") : "—";
  if (s.enabled && (s.ips || []).length > 1) {
    lanEls.url.title = "其他候选地址：" + s.ips.slice(1).join("、");
  } else {
    lanEls.url.title = "";
  }
  lanEls.guests.textContent = s.enabled
    ? `当前已配对访客：${s.activeGuests} 人${s.lockedFor > 0 ? `（口令已锁定 ${s.lockedFor} 秒）` : ""}`
    : "—";
  lanEls.modeChoices.querySelectorAll("button").forEach((b) => {
    const ro = b.dataset.lanMode === "true";
    b.classList.toggle("active", s.enabled && ro === !!s.readOnly);
  });
  if (Array.isArray(s.sharedWorkspaces)) lanWsShared = s.sharedWorkspaces;
  renderLanWsList();
}

function renderLanWsList() {
  if (!lanEls.wsList) return;
  lanEls.wsList.textContent = "";
  if (!lanWsCache.length) {
    const p = document.createElement("p");
    p.className = "muted lan-ws-empty";
    p.textContent = "尚未添加工作区";
    lanEls.wsList.appendChild(p);
    return;
  }
  const shared = new Set(lanWsShared);
  for (const ws of lanWsCache) {
    const label = document.createElement("label");
    label.className = "lan-ws-item";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = ws.id;
    box.checked = shared.size === 0 || shared.has(ws.id);
    box.addEventListener("change", async () => {
      const ids = Array.from(lanEls.wsList.querySelectorAll("input:checked")).map((b) => b.value);
      try {
        lanShareRender(await api.post("/api/lan/workspaces", { ids }));
        showToast(ids.length
          ? `已更新共享范围（${ids.length} 个工作区）`
          : "未勾选任何工作区：当前共享全部工作区");
      } catch (err) {
        showToast(`更新共享范围失败：${err?.message || "未知错误"}`);
      }
    });
    const name = document.createElement("span");
    name.textContent = ws.name || ws.id;
    name.title = ws.root || "";
    label.appendChild(box);
    label.appendChild(name);
    lanEls.wsList.appendChild(label);
  }
  const hint = document.createElement("p");
  hint.className = "muted lan-ws-hint";
  hint.textContent = "不勾选任何工作区 = 共享全部；勾选后访客只能看到所选工作区。";
  lanEls.wsList.appendChild(hint);
}

async function refreshLanShareUI() {
  try {
    const [status, wsData] = await Promise.all([
      api.get("/api/lan/status"),
      api.get("/api/workspaces").catch(() => null),
    ]);
    const s = lanUnwrap(status);
    if (wsData && Array.isArray(wsData.workspaces)) {
      lanWsCache = wsData.workspaces.filter((w) => w.visible !== false);
    }
    lanShareRender(s);
  } catch (err) {
    showToast(`读取共享状态失败：${err?.message || "未知错误"}`);
  }
}

if (lanEls.toggle) {
  lanEls.toggle.addEventListener("change", async () => {
    const on = lanEls.toggle.checked;
    if (on && lanShareFirstEnable) {
      lanShareFirstEnable = false;
      showToast("若 Windows 防火墙弹出提示，请选择「允许访问」");
    }
    try {
      lanShareRender(await api.post(on ? "/api/lan/enable" : "/api/lan/disable", {
        readOnly: lanEls.modeChoices.querySelector("button.active")?.dataset.lanMode === "true",
      }));
      showToast(on ? "局域网共享已开启" : "局域网共享已关闭，端口已断开");
    } catch (err) {
      lanEls.toggle.checked = !on;
      showToast(`操作失败：${err?.message || "未知错误"}`);
    }
  });
}

if (lanEls.modeChoices) {
  lanEls.modeChoices.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        lanShareRender(await api.post("/api/lan/mode", { readOnly: b.dataset.lanMode === "true" }));
        showToast(b.dataset.lanMode === "true" ? "访客已切换为只读" : "访客已切换为可编辑");
      } catch (err) {
        showToast(`切换失败：${err?.message || "未知错误"}`);
      }
    });
  });
}

if (lanEls.pinRegenBtn) {
  lanEls.pinRegenBtn.addEventListener("click", async () => {
    try {
      lanShareRender(await api.post("/api/lan/regenerate-pin", {}));
      showToast("口令已重新生成，原访客连接已全部失效");
    } catch (err) {
      showToast(`操作失败：${err?.message || "未知错误"}`);
    }
  });
}

if (lanEls.copyBtn) {
  lanEls.copyBtn.addEventListener("click", async () => {
    const url = lanEls.url.textContent;
    if (!url || url === "—") return;
    try {
      await navigator.clipboard.writeText(url);
      showToast("访客地址已复制");
    } catch (_e) {
      showToast(`复制失败，请手动选择：${url}`);
    }
  });
}

const resetEditorLayoutBtn = document.querySelector("#resetEditorLayoutBtn");
if (resetEditorLayoutBtn) {
  resetEditorLayoutBtn.addEventListener("click", () => {
    localStorage.removeItem("editorPaneLayout");
    if (typeof applyEditorSplitterLayout === "function") applyEditorSplitterLayout();
    showToast("编辑器布局已重置");
  });
}
const showSpellcheckToggle = document.querySelector("#showSpellcheckToggle");
if (showSpellcheckToggle) {
  showSpellcheckToggle.checked = !!state.showSpellcheck;
  showSpellcheckToggle.addEventListener("change", () => {
    state.showSpellcheck = showSpellcheckToggle.checked;
    localStorage.setItem('mt_showSpellcheck', JSON.stringify(state.showSpellcheck));
    showToast(state.showSpellcheck ? "拼写纠错已开启" : "拼写纠错已关闭");
    schedulePreviewUpdate();
    if (typeof renderReaderContent === "function" && state.mode === "view") renderReaderContent(state.currentContent);
  });
}

// ── 屏幕捕获快捷键开关 ──
const enableCaptureShortcutToggle = document.querySelector("#enableCaptureShortcutToggle");
if (enableCaptureShortcutToggle) {
  enableCaptureShortcutToggle.checked = !!state.enableCaptureShortcut;
  enableCaptureShortcutToggle.addEventListener("change", () => {
    state.enableCaptureShortcut = enableCaptureShortcutToggle.checked;
    localStorage.setItem('mt_enableCaptureShortcut', state.enableCaptureShortcut);
    showToast(state.enableCaptureShortcut ? "Alt+A 区域截图快捷键已开启" : "Alt+A 区域截图快捷键已关闭");
  });
}
const enableRecordShortcutToggle = document.querySelector("#enableRecordShortcutToggle");
if (enableRecordShortcutToggle) {
  enableRecordShortcutToggle.checked = !!state.enableRecordShortcut;
  enableRecordShortcutToggle.addEventListener("change", () => {
    state.enableRecordShortcut = enableRecordShortcutToggle.checked;
    localStorage.setItem('mt_enableRecordShortcut', state.enableRecordShortcut);
    showToast(state.enableRecordShortcut ? "Alt+M 区域录屏快捷键已开启" : "Alt+M 区域录屏快捷键已关闭");
  });
}

// 关于内容已内联到设置「关于」面板，切换至该 Tab 时由 settings-nav-item 处理器自动加载。

// 启动时自动检查更新：延迟 3 秒执行，有新版本时弹出更新对话框
function checkUpdateOnStartup() {
  // 距离上次主动检查不足 1 小时则跳过（避免频繁弹窗）
  const lastCheck = parseInt(localStorage.getItem("lastUpdateCheck") || "0", 10);
  if (Date.now() - lastCheck < 60 * 60 * 1000) return;
  setTimeout(async () => {
    try {
      const checkRes = await api.post("/api/update/check", {});
      localStorage.setItem("lastUpdateCheck", String(Date.now()));
      if (checkRes.upToDate) return;
      // 有新版本，填充并弹出更新对话框
      if (els.updateCurrentVersion) els.updateCurrentVersion.textContent = checkRes.currentVersion || "--";
      if (els.updateLatestVersion) els.updateLatestVersion.textContent = checkRes.latestVersion || "--";
      if (els.updateReleaseNotes) {
        els.updateReleaseNotes.textContent = checkRes.latestReleaseNotes || checkRes.releaseNotes || "暂无更新说明";
      }
      if (els.updateDownloadBtn && checkRes.downloadUrl) {
        els.updateDownloadBtn.dataset.url = checkRes.downloadUrl;
      }
      els.updateModal?.classList.remove("hidden");
    } catch (_) {
      // 检查失败静默处理，不打扰用户
    }
  }, 3000);
}

els.checkUpdateBtn?.addEventListener("click", async () => {
  showToast("正在检查更新...");
  try {
    const checkRes = await api.post("/api/update/check", {});
    localStorage.setItem("lastUpdateCheck", String(Date.now()));
    // 刷新关于页的版本信息（本地 version.json）
    await loadAboutInfo();

    if (checkRes.upToDate) {
      showToast(checkRes.warning ? `已是最新版本（${checkRes.warning}）` : "已是最新版本");
      return;
    }

    // 有新版本，弹出更新对话框
    if (els.updateCurrentVersion) els.updateCurrentVersion.textContent = checkRes.currentVersion || "--";
    if (els.updateLatestVersion) els.updateLatestVersion.textContent = checkRes.latestVersion || "--";
    if (els.updateReleaseNotes) {
      els.updateReleaseNotes.textContent = checkRes.latestReleaseNotes || checkRes.releaseNotes || "暂无更新说明";
    }
    if (els.updateDownloadBtn && checkRes.downloadUrl) {
      els.updateDownloadBtn.dataset.url = checkRes.downloadUrl;
    }
    els.updateModal?.classList.remove("hidden");
  } catch (error) {
    showToast(error.message || "检查更新失败");
  }
});

els.coffeeBtn = document.querySelector("#coffeeBtn");
els.donationModal = document.querySelector("#donationModal");
els.closeDonationBtn = document.querySelector("#closeDonationBtn");

els.coffeeBtn.addEventListener("click", () => {
  els.donationModal.classList.remove("hidden");
});

// ── 显示修复（渲染自愈）：窗口只剩背景、界面不画（合成层丢失）时的用户出口。──
// 第一次点击：本地先做内容级强制提交（合成器「脏但不提交」卡死态只有内容布局
// 变化能踢出，v2.3.11 实测 Ctrl+Q 切侧栏同理），再 POST /api/window/nudge 让
// WebView2 重绘整棵视觉树（DOM 不动、不丢状态）；
// 5 秒内再次点击：认为自愈无效，直接 location.reload() 兜底。
els.renderFixBtn = document.querySelector("#renderFixBtn");
let renderFixLastAt = 0;
if (els.renderFixBtn) {
  els.renderFixBtn.addEventListener("click", async () => {
    const now = Date.now();
    const isFirst = now - renderFixLastAt > 5000;
    renderFixLastAt = now;
    try { if (window.__forceContentRepaint) window.__forceContentRepaint(); } catch (_) {}
    let nudged = false;
    try {
      const res = await fetch("/api/window/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await res.json().catch(() => null);
      nudged = !!(body && body.ok);
    } catch (_) { /* 本地服务不可达时保持 false */ }
    if (isFirst) {
      showToast(nudged
        ? "已强制界面重绘，若仍空白请在 5 秒内再次点击刷新页面"
        : "重绘指令不可用，再次点击将刷新页面");
    } else {
      try { sessionStorage.setItem("mtStartupReload", "0"); } catch (_) {}
      window.location.reload();
    }
  });
}

els.closeDonationBtn.addEventListener("click", () => {
  els.donationModal.classList.add("hidden");
});

els.donationModal.addEventListener("click", (event) => {
  if (event.target === els.donationModal) {
    els.donationModal.classList.add("hidden");
  }
});

// ── 更新对话框 ──
els.updateModal = document.querySelector("#updateModal");
els.closeUpdateBtn = document.querySelector("#closeUpdateBtn");
els.updateLaterBtn = document.querySelector("#updateLaterBtn");
els.updateDownloadBtn = document.querySelector("#updateDownloadBtn");
els.updateCurrentVersion = document.querySelector("#updateCurrentVersion");
els.updateLatestVersion = document.querySelector("#updateLatestVersion");
els.updateReleaseNotes = document.querySelector("#updateReleaseNotes");

function closeUpdateModal() {
  els.updateModal?.classList.add("hidden");
}

els.closeUpdateBtn?.addEventListener("click", closeUpdateModal);
els.updateLaterBtn?.addEventListener("click", closeUpdateModal);
els.updateModal?.addEventListener("click", (event) => {
  if (event.target === els.updateModal) closeUpdateModal();
});

els.updateDownloadBtn?.addEventListener("click", async () => {
  const url = els.updateDownloadBtn.dataset.url || "https://mytemple.fshby.cc/downloads/MyTempleKnowledge_Setup.exe";
  const originalText = els.updateDownloadBtn.textContent;
  els.updateDownloadBtn.disabled = true;
  els.updateDownloadBtn.textContent = "正在下载并安装…";
  try {
    const invoke = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke;
    if (invoke) {
      await invoke("api_update_download_and_install", { url });
      showToast("正在启动安装程序，应用即将退出…");
    } else {
      // 非 Tauri 环境：退回浏览器下载
      await api.post("/api/open-url", { url });
      showToast("已在浏览器中打开下载页面");
    }
  } catch (err) {
    showToast(err?.message || "下载安装失败，将打开浏览器下载");
    // 失败兜底：打开浏览器下载
    try { await api.post("/api/open-url", { url }); } catch {}
    els.updateDownloadBtn.disabled = false;
    els.updateDownloadBtn.textContent = originalText;
  }
  closeUpdateModal();
});

document.querySelectorAll(".copy-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const text = btn.dataset.copy;
    navigator.clipboard.writeText(text).then(() => {
      const originalHTML = btn.innerHTML;
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>';
      btn.style.color = "var(--accent)";
      btn.style.borderColor = "var(--accent)";
      setTimeout(() => {
        btn.innerHTML = originalHTML;
        btn.style.color = "";
        btn.style.borderColor = "";
      }, 2000);
    }).catch(() => {
      customAlert("复制失败，请手动复制");
    });
  });
});
els.themeChoices.addEventListener("click", (event) => {
  const button = event.target.closest("[data-theme]");
  if (!button) return;
  localStorage.setItem("docTheme", button.dataset.theme);
  applySettings();
});
els.screenshotSaveChoices?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-save]");
  if (!button) return;
  localStorage.setItem("screenshotSaveLocation", button.dataset.save);
  renderScreenshotSaveChoices();
  showToast(button.dataset.save === "workspace" ? "截图将保存到文档所属工作区" : "截图将保存到默认工作路径");
});

function initPdfExportSettings() {
  const saved = JSON.parse(localStorage.getItem("pdfExportSettings") || "{}");
  els.pdfShowDate.checked = saved.showDate !== false;
  els.pdfShowAuthor.checked = saved.showAuthor !== false;
  els.pdfShowFooter.checked = saved.showFooter !== false;
  if (els.pdfAuthorText) els.pdfAuthorText.value = saved.authorText || "郑堃逢";
  if (els.pdfFooterText) els.pdfFooterText.value = saved.footerText || "MyTemple Knowledge · 本地 Markdown 知识库";
  if (els.pdfWatermarkText) els.pdfWatermarkText.value = saved.watermarkText || "MyTemple Knowledge";
  const persist = () => {
    const next = {
      showDate: els.pdfShowDate.checked,
      showAuthor: els.pdfShowAuthor.checked,
      authorText: (els.pdfAuthorText?.value || "").trim() || "郑堃逢",
      showFooter: els.pdfShowFooter.checked,
      footerText: (els.pdfFooterText?.value || "").trim() || "MyTemple Knowledge · 本地 Markdown 知识库",
      watermarkText: (els.pdfWatermarkText?.value || "").trim() || "MyTemple Knowledge",
    };
    localStorage.setItem("pdfExportSettings", JSON.stringify(next));
    if (els.pdfSettingsStatus) {
      els.pdfSettingsStatus.textContent = "已保存 · 下次导出生效";
      setTimeout(() => { if (els.pdfSettingsStatus) els.pdfSettingsStatus.textContent = ""; }, 2000);
    }
  };
  els.pdfShowDate.addEventListener("change", persist);
  els.pdfShowAuthor.addEventListener("change", persist);
  els.pdfShowFooter.addEventListener("change", persist);
  els.pdfAuthorText?.addEventListener("change", persist);
  els.pdfFooterText?.addEventListener("change", persist);
  els.pdfWatermarkText?.addEventListener("change", persist);
}

function readPdfExportSettings() {
  const saved = JSON.parse(localStorage.getItem("pdfExportSettings") || "{}");
  return {
    showDate: saved.showDate !== false,
    showAuthor: saved.showAuthor !== false,
    authorText: saved.authorText || "郑堃逢",
    showFooter: saved.showFooter !== false,
    footerText: saved.footerText || "MyTemple Knowledge · 本地 Markdown 知识库",
    watermarkText: saved.watermarkText || "MyTemple Knowledge",
  };
}

// 强制水印层：PDF/幻灯片导出叠加轻度斜向水印，保护软件推广，不可关闭。
function buildExportWatermark(text) {
  const label = escapeHtml(String(text || "MyTemple Knowledge")).slice(0, 40);
  // 用重复的固定定位层在每页铺满，透明度极低，不遮挡正文。
  const layer = `<div class="print-watermark" aria-hidden="true">${label}</div>`;
  return layer;
}

initPdfExportSettings();
initAiEditHintSettings();

// initEditorSplitters 内部的 applyLayout 通过此引用暴露给模块顶层的 resize 处理器
let _applyLayoutRef = null;

function initEditorSplitters() {
  if (!els.editorBody) return;
  const MIN_OUTLINE = 140;
  const MAX_OUTLINE = 400;
  const MIN_EDITOR = 280;
  const MIN_PREVIEW = 220;

  function loadLayout() {
    try {
      const saved = JSON.parse(localStorage.getItem("editorPaneLayout") || "{}");
      return {
        outlineWidth: saved.outlineWidth || 224,
        editorRatio: saved.editorRatio || 0.5,
      };
    } catch (_) {
      return { outlineWidth: 224, editorRatio: 0.5 };
    }
  }

  function saveLayout(layout) {
    localStorage.setItem("editorPaneLayout", JSON.stringify(layout));
  }

  function applyLayout() {
    const layout = loadLayout();
    const outlineVisible = !els.editorBody.classList.contains("outline-hidden");
    const previewVisible = !els.editorBody.classList.contains("preview-hidden");
    const r = Math.max(0.15, Math.min(0.85, layout.editorRatio || 0.5));
    if (outlineVisible) {
      const w = Math.max(MIN_OUTLINE, Math.min(MAX_OUTLINE, layout.outlineWidth));
      if (previewVisible) {
        els.editorBody.style.gridTemplateColumns = `${w}px 3px minmax(0, ${r}fr) 3px minmax(0, ${1 - r}fr)`;
      } else {
        els.editorBody.style.gridTemplateColumns = `${w}px 3px minmax(0, 1fr) 0 0`;
      }
    } else {
      if (previewVisible) {
        els.editorBody.style.gridTemplateColumns = `0 0 minmax(0, ${r}fr) 3px minmax(0, ${1 - r}fr)`;
      } else {
        els.editorBody.style.gridTemplateColumns = `0 0 minmax(0, 1fr) 0 0`;
      }
    }
  }
  // 暴露给模块顶层的 resize 处理器（此前它直接引用本函数，触发 ReferenceError）
  _applyLayoutRef = applyLayout;

  applyLayout();

  function startOutlineDrag(event) {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const layout = loadLayout();
    const startOutlineWidth = layout.outlineWidth;
    els.outlineSplitter.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    function onMove(e) {
      const delta = e.clientX - startX;
      const newWidth = Math.max(MIN_OUTLINE, Math.min(MAX_OUTLINE, startOutlineWidth + delta));
      const bodyWidth = els.editorBody.getBoundingClientRect().width;
      const rest = bodyWidth - newWidth - (els.editorBody.classList.contains("preview-hidden") ? 3 : 6);
      const minEditor = els.editorBody.classList.contains("preview-hidden") ? MIN_EDITOR : MIN_EDITOR + MIN_PREVIEW;
      if (rest < minEditor) return;
      layout.outlineWidth = newWidth;
      saveLayout(layout);
      applyLayout();
    }

    function onUp() {
      els.outlineSplitter.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    }

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function startPreviewDrag(event) {
    event.preventDefault();
    event.stopPropagation();
    const bodyWidth = els.editorBody.getBoundingClientRect().width;
    const startX = event.clientX;
    const layout = loadLayout();
    const isOutlineVisible = !els.editorBody.classList.contains("outline-hidden");
    const outlineWidth = isOutlineVisible ? layout.outlineWidth : 0;
    const splitterCount = isOutlineVisible ? 2 : 1;
    const available = bodyWidth - outlineWidth - splitterCount * 3;
    const startEditorWidth = Math.floor(available * layout.editorRatio);
    els.previewSplitter.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    function onMove(e) {
      const delta = e.clientX - startX;
      let newEditorWidth = startEditorWidth + delta;
      const maxEditorWidth = available - MIN_PREVIEW;
      newEditorWidth = Math.max(MIN_EDITOR, Math.min(maxEditorWidth, newEditorWidth));
      layout.editorRatio = Math.max(0.15, Math.min(0.85, newEditorWidth / available));
      saveLayout(layout);
      applyLayout();
    }

    function onUp() {
      els.previewSplitter.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    }

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  els.outlineSplitter?.addEventListener("mousedown", startOutlineDrag);
  els.previewSplitter?.addEventListener("mousedown", startPreviewDrag);

  window.applyEditorSplitterLayout = applyLayout;
}

initEditorSplitters();
els.bgImageInput.addEventListener("change", async () => {
  const file = els.bgImageInput.files?.[0];
  if (!file) return;
  try {
  const bitmap = await createBoundedImageBitmap(file, 1920);
    const maxSide = 1920;
    const ratio = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
    const ctx = canvas.getContext("2d", { alpha: true });
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.85));
    canvas.width = 1;
    canvas.height = 1;
    const compressedFile = blob || file;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        localStorage.setItem("docBgImage", reader.result);
      } catch (e) {
        alert("图片过大，即使压缩后仍超出存储限制，请选择更小的图片。");
        return;
      }
      localStorage.setItem("docTheme", "image");
      applySettings();
    };
    reader.readAsDataURL(compressedFile);
  } catch (e) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        localStorage.setItem("docBgImage", reader.result);
      } catch (err) {
        alert("图片过大，超出本地存储限制，请选择更小的图片。");
        return;
      }
      localStorage.setItem("docTheme", "image");
      applySettings();
    };
    reader.readAsDataURL(file);
  }
});
// 图片主题文字明暗切换：浅色文字适配深色背景图，深色文字适配浅色背景图。
els.imageTextMode?.addEventListener("change", () => {
  localStorage.setItem("imageTextMode", els.imageTextMode.value);
  applySettings();
});
// 柔光主题强调色自定义：实时应用并持久化，重置按钮恢复默认值。
els.glowAccentColor?.addEventListener("input", (event) => {
  const accent = event.target.value;
  document.documentElement.style.setProperty("--accent", accent);
  document.documentElement.style.setProperty("--accent-strong", accent);
  localStorage.setItem("glowAccentColor", accent);
});
els.resetGlowAccentBtn?.addEventListener("click", () => {
  document.documentElement.style.removeProperty("--accent");
  document.documentElement.style.removeProperty("--accent-strong");
  localStorage.removeItem("glowAccentColor");
  if (els.glowAccentColor) els.glowAccentColor.value = "#88a956";"#88a956";
  applySettings();
  showToast("柔光强调色已恢复默认");
});
// 从背景图取色：采样图片主色调并应用为强调色，让界面配色与图片协调。
els.pickImageColorBtn?.addEventListener("click", async () => {
  const bg = localStorage.getItem("docBgImage");
  if (!bg) return showToast("请先上传背景图片");
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = bg;
    await img.decode();
    const size = 32;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { alpha: true });
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    let r = 0, g = 0, b = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 32) continue;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; count += 1;
    }
    if (!count) return showToast("无法从图片取色");
    r = Math.round(r / count); g = Math.round(g / count); b = Math.round(b / count);
    // 提升饱和度形成强调色，避免取到灰调。
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    let accent = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    if (max - min < 30) accent = lum < 96 ? "#e15048" : "#c9302c";
    document.documentElement.style.setProperty("--accent", accent);
    localStorage.setItem("imageAccentColor", accent);
    showToast(`已取色：${accent}（已应用为强调色）`);
  } catch (e) {
    showToast("取色失败，请重试");
  }
});
els.globalFontSize.addEventListener("input", () => {
  localStorage.setItem("docFontSize", els.globalFontSize.value);
  applySettings();
});
els.docFontSize.addEventListener("input", () => {
  localStorage.setItem("docContentFontSize", els.docFontSize.value);
  applySettings();
});
if (els.windowZoom) {
  els.windowZoom.addEventListener("input", () => {
    const z = Number(els.windowZoom.value);
    localStorage.setItem("windowZoom", String(z));
    applyWindowZoom(z);
  });
}
els.globalFontFamily.addEventListener("change", () => {
  localStorage.setItem("docFontFamily", els.globalFontFamily.value);
  applySettings();
});
const markdownColorInputs = [
  ["heading", els.mdColorHeading],
  ["link", els.mdColorLink],
  ["code", els.mdColorCode],
  ["quote", els.mdColorQuote],
  ["table", els.mdColorTable],
  ["tag", els.mdColorTag],
];
markdownColorInputs.forEach(([key, input]) => {
  input?.addEventListener("input", () => {
    const settings = loadSettings();
    const next = withThemeColor(settings.markdownColors, settings.theme, key, input.value);
    settings.markdownColors = next;
    localStorage.setItem("markdownColors", JSON.stringify(next));
    applySettings(settings);
  });
});
// 一键恢复当前主题的 Markdown 高亮默认配色（只清当前主题的自定义，其他主题不受影响）
els.resetMdColorBtn?.addEventListener("click", () => {
  const settings = loadSettings();
  const next = withoutTheme(settings.markdownColors, settings.theme);
  settings.markdownColors = next;
  localStorage.setItem("markdownColors", JSON.stringify(next));
  applySettings(settings);
  showToast({ title: "已恢复默认颜色", message: "当前主题的 Markdown 文字高亮已恢复为主题默认配色。", kind: "ok" });
});
/* 分享链接对话框：生成 / 复制 / 撤销 / 列表 */
els.shareGenBtn?.addEventListener("click", () => generateShareLink());
els.shareCopyBtn?.addEventListener("click", () => {
  const url = els.shareUrlInput?.value;
  if (url) copyShareUrl(url);
});
els.shareCloseBtn?.addEventListener("click", () => closeShareLinkDialog());
els.shareTtlSelect?.addEventListener("change", () => {
  setShareTtlDays(els.shareTtlSelect.value);
  setShareStatus(`新链接按当前选择计时：${shareTtlDays() ? `${shareTtlDays()} 天` : "永久"}（点「生成分享链接」生效）`);
});
els.shareRevokeBtn?.addEventListener("click", () => doRevokeShare(els.shareRevokeBtn?.dataset.share));
els.shareList?.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-share-act]");
  if (!btn) return;
  const item = btn.closest("[data-share]");
  if (!item) return;
  if (btn.dataset.shareAct === "copy") copyShareUrl(item.dataset.shareUrl || "");
  else if (btn.dataset.shareAct === "revoke") doRevokeShare(item.dataset.share);
});
els.shareLinkModal?.addEventListener("click", (event) => {
  if (event.target === els.shareLinkModal) closeShareLinkDialog();
});
// 代码语法高亮颜色调整
const codeHighlightColorInputs = [
  ["keyword", els.hlColorKeyword],
  ["string", els.hlColorString],
  ["comment", els.hlColorComment],
  ["number", els.hlColorNumber],
  ["title", els.hlColorTitle],
  ["type", els.hlColorType],
  ["builtin", els.hlColorBuiltin],
  ["variable", els.hlColorVariable],
  ["attr", els.hlColorAttr],
  ["tag", els.hlColorTag],
  ["operator", els.hlColorOperator],
  ["meta", els.hlColorMeta],
];
codeHighlightColorInputs.forEach(([key, input]) => {
  input?.addEventListener("input", () => {
    const settings = loadSettings();
    const next = withThemeColor(settings.codeHighlightColors, settings.theme, key, input.value);
    settings.codeHighlightColors = next;
    localStorage.setItem("codeHighlightColors", JSON.stringify(next));
    applySettings(settings);
  });
});
// 一键恢复当前主题的代码高亮默认配色（只清当前主题的自定义，其他主题不受影响）
els.resetCodeHighlightBtn?.addEventListener("click", () => {
  const settings = loadSettings();
  const next = withoutTheme(settings.codeHighlightColors, settings.theme);
  settings.codeHighlightColors = next;
  localStorage.setItem("codeHighlightColors", JSON.stringify(next));
  applySettings(settings);
  showToast({ title: "已恢复默认颜色", message: "当前主题的代码语法高亮已恢复为主题默认配色。", kind: "ok" });
});
els.aiPptBtn?.addEventListener("click", () => exportCurrentDocToPpt());
els.normalizeMdBtn.addEventListener("click", openNormalizeMdModal);
if (els.semanticTagsBtn) els.semanticTagsBtn.addEventListener("click", openSemanticTagsModal);
if (els.cancelSemanticTagsBtn) els.cancelSemanticTagsBtn.addEventListener("click", closeSemanticTagsModal);
if (els.applySemanticTagsBtn) els.applySemanticTagsBtn.addEventListener("click", applySemanticTags);
if (els.semanticTagsMax) els.semanticTagsMax.addEventListener("change", previewSemanticTags);
if (els.cancelNormalizeMdBtn) {
  els.cancelNormalizeMdBtn.addEventListener("click", closeNormalizeMdModal);
}
if (els.confirmNormalizeMdBtn) {
  els.confirmNormalizeMdBtn.addEventListener("click", runNormalizeMd);
}
if (els.normalizeMdModal) {
  els.normalizeMdModal.addEventListener("click", (event) => {
    if (event.target === els.normalizeMdModal) closeNormalizeMdModal();
  });
}
if (els.semanticTagsModal) {
  els.semanticTagsModal.addEventListener("click", (event) => {
    if (event.target === els.semanticTagsModal) closeSemanticTagsModal();
  });
}
// 下拉面板迁移到 body 下：.editor-toolbar 设有 backdrop-filter（非 none），
// 根据规范会成为其后代 position:fixed 元素的包含块，配合 overflow-y:hidden
// 会让面板被裁剪而不可见。移到 body 后 fixed 相对视口定位，彻底脱离裁剪。
document.querySelectorAll(".toolbar-dropdown-panel").forEach((panel) => {
  document.body.appendChild(panel);
});
// document 级 mousedown：覆盖工具栏按钮与面板内按钮，preventDefault 防止
// 编辑器失焦导致选区塌缩（格式化仅对最后一行生效的根因）。
document.addEventListener("mousedown", (event) => {
  if (event.target.closest("[data-format]") || event.target.closest(".color-preset")) {
    event.preventDefault();
  }
});
els.editorToolbar.addEventListener("wheel", (event) => {
  const toolbar = els.editorToolbar;
  if (toolbar.scrollWidth <= toolbar.clientWidth) return;
  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  if (!delta) return;
  toolbar.scrollLeft += delta;
  event.preventDefault();
}, { passive: false });
document.addEventListener("click", (event) => {
  // 工具栏内直接格式化按钮（code/link/table 等）。面板已迁移到 body，
  // 故 #editorToolbar 内的 [data-format] 仅匹配工具栏直接按钮，不会误命中面板按钮。
  const toolbarFmt = event.target.closest("#editorToolbar [data-format]");
  if (toolbarFmt) {
    applyFormat(toolbarFmt.dataset.format);
    return;
  }
  // 下拉触发按钮
  const dropdownBtn = event.target.closest("[data-toolbar-dropdown]");
  if (dropdownBtn) {
    event.stopPropagation();
    const target = dropdownBtn.dataset.toolbarDropdown;
    const panel = document.querySelector(`.toolbar-dropdown-panel[data-panel="${target}"]`);
    if (!panel) return;
    const wasHidden = panel.classList.contains("hidden");
    document.querySelectorAll(".toolbar-dropdown-panel").forEach(p => p.classList.add("hidden"));
    if (wasHidden) {
      panel.classList.remove("hidden");
      const rect = dropdownBtn.getBoundingClientRect();
      const pw = panel.getBoundingClientRect().width;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - pw - 8));
      panel.style.left = left + "px";
      panel.style.top = (rect.bottom + 4) + "px";
    }
    return;
  }
  // 面板内格式化按钮（quote/ul/ol/task/hr/bold/italic 等）
  const panelFmt = event.target.closest(".toolbar-dropdown-panel [data-format]");
  if (panelFmt) {
    applyFormat(panelFmt.dataset.format);
    document.querySelectorAll(".toolbar-dropdown-panel").forEach(p => p.classList.add("hidden"));
    return;
  }
  // 面板内颜色预设
  const preset = event.target.closest(".toolbar-dropdown-panel .color-preset");
  if (preset) {
    event.stopPropagation();
    const color = preset.dataset.color;
    const grid = preset.closest(".color-preset-grid");
    const colorType = grid?.dataset.colorType;
    if (colorType === "textColor" && els.textColor) {
      els.textColor.value = color;
      const preview = document.getElementById("textColorPreview");
      if (preview) preview.style.background = color;
      applyFormat("color");
    } else if (colorType === "bgColor" && els.bgColor) {
      els.bgColor.value = color;
      const preview = document.getElementById("bgColorPreview");
      if (preview) preview.style.background = color;
      applyFormat("bg");
    }
    return;
  }
  // 外部点击关闭所有面板
  const inPanel = event.target.closest(".toolbar-dropdown-panel");
  if (!inPanel && !dropdownBtn) {
    document.querySelectorAll(".toolbar-dropdown-panel").forEach(p => p.classList.add("hidden"));
  }
});
// 面板采用 fixed 定位，滚动或窗口缩放时位置会失真，直接关闭避免错位。
["scroll", "resize"].forEach((evt) =>
  window.addEventListener(evt, () => {
    document.querySelectorAll(".toolbar-dropdown-panel:not(.hidden)").forEach(p => p.classList.add("hidden"));
  }, { passive: true, capture: true })
);
els.textColor?.addEventListener("change", (e) => {
  const preview = document.getElementById("textColorPreview");
  if (preview) preview.style.background = e.target.value;
  applyFormat("color");
});
els.bgColor?.addEventListener("change", (e) => {
  const preview = document.getElementById("bgColorPreview");
  if (preview) preview.style.background = e.target.value;
  applyFormat("bg");
});
const fontSizeSelectEl = document.getElementById("fontSizeSelect");
fontSizeSelectEl?.addEventListener("change", () => applyFormat("size"));
els.headingSelect?.addEventListener("change", (event) => {
  const val = event.target.value;
  if (val) {
    applyFormat(val);
    event.target.selectedIndex = 0;
  }
});
els.editorHideBtn?.addEventListener("click", () => {
  setEditorVisible(state.editorHidden);
});
els.newFolderBtn?.addEventListener("click", () => openCreateModal("folder"));
els.newDocBtn?.addEventListener("click", () => openCreateModal("doc"));
els.createForm.addEventListener("submit", submitCreate);
els.cancelCreateBtn.addEventListener("click", closeCreateModal);
els.createModal.addEventListener("click", (event) => {
  if (event.target === els.createModal) closeCreateModal();
});
els.cancelDeleteBtn.addEventListener("click", closeDeleteModal);
els.confirmDeleteBtn.addEventListener("click", confirmDeleteSelected);
els.deleteModal.addEventListener("click", (event) => {
  if (event.target === els.deleteModal) closeDeleteModal();
});
els.modeToggleBtn.addEventListener("click", async () => {
  if (state.mode === "view") {
    if (state.currentPath) setMode("edit");
  } else if (state.mode === "edit") {
    if (state.currentPath) {
      await saveCurrentDoc({ keepEditorState: false });
    }
    setMode("view");
  } else if (state.mode === "graph") {
    if (state.currentPath) setMode("view");
    else setMode("edit");
  }
});
els.graphBtn.addEventListener("click", () => setMode("graph"));
els.focusModeBtn.addEventListener("click", () => setImmersiveEditing(!state.immersive));
els.lowGpuToggle?.addEventListener("change", () => setLowGpuMode(els.lowGpuToggle.checked));
els.previewToggleBtn.addEventListener("click", () => setPreviewVisible(!state.previewVisible));
els.outlineToggleBtn?.addEventListener("click", () => setEditorOutlineVisible(!state.editorOutlineVisible));
els.editorOutline?.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-editor-outline-toggle]");
  if (toggle) {
    const groupId = toggle.dataset.editorOutlineToggle;
    const group = groupId && document.getElementById(groupId);
    if (group) {
      const collapsed = group.classList.toggle("is-collapsed");
      toggle.setAttribute("aria-expanded", String(!collapsed));
    }
    return;
  }
  const button = event.target.closest("[data-heading-text]");
  if (!button) return;
  const lineAttr = parseInt(button.dataset.headingLine, 10);
  const occurrence = parseInt(button.dataset.headingOccurrence, 10) || 0;
  // 隐藏编辑器后点击大纲标题：预览栏直接跳转到标题对应位置，
  // 不再依赖隐藏编辑器的滚动（编辑器不可见时滚动无法反映到预览）。
  if (state.editorHidden && state.previewVisible && state.mode === "edit") {
    scrollPreviewToHeading(button.dataset.headingText, occurrence);
    return;
  }
  if (Number.isFinite(lineAttr) && lineAttr >= 0) {
    const doc = els.editor.view?.state?.doc;
    if (doc && lineAttr < doc.lines) {
      const line = doc.line(lineAttr + 1);
      const text = line.text;
      const heading = text.match(/^(\s*)(#{1,6})\s+(.+)$/);
      const autoHeading = text.match(/^(\s*)([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
      const target = plainText(button.dataset.headingText).toLowerCase();
      if ((heading && plainText(heading[3]).toLowerCase() === target) ||
          (autoHeading && plainText(autoHeading[2]).toLowerCase() === target)) {
        els.editor.scrollToLine?.(lineAttr + 1);
        els.editor.focus?.();
        return;
      }
    }
    scrollEditorToHeading(button.dataset.headingText, occurrence);
    return;
  }
  scrollEditorToHeading(button.dataset.headingText, occurrence);
});
els.deleteBtn.addEventListener("click", deleteSelected);
els.exportPdfBtn?.addEventListener("click", exportCurrentDocToPdf);
els.copyWechatBtn?.addEventListener("click", copyCurrentDocAsWechat);
els.saveBtn.addEventListener("click", async () => {
  try {
    await saveCurrentDoc({ refreshTree: true });
  } catch (error) {
    setSaveStatus("\u4fdd\u5b58\u5931\u8d25", true);
    customAlert(error.message || "保存失败");
  }
});
els.formatBtn.addEventListener("click", (e) => {
  if (e.shiftKey) {
    state.showSpellcheck = !state.showSpellcheck;
    localStorage.setItem('mt_showSpellcheck', JSON.stringify(state.showSpellcheck));
    showToast(state.showSpellcheck ? "拼写纠错已开启" : "拼写纠错已关闭");
    schedulePreviewUpdate();
    return;
  }
  if (!state.currentPath) return;
  const result = formatDocument(els.editor.value);
  // 先通过 CodeMirror 原生事务同步，再回退到 value setter，确保长文档不丢失
  const oldLength = (els.editor.value || "").length;
  try {
    const view = els.editor.view;
    if (view && view.dispatch) {
      view.dispatch({
        changes: { from: 0, to: oldLength, insert: result.content },
        selection: { anchor: 0, head: 0 },
        scrollIntoView: true,
      });
      els.editor.value = result.content; // 二次同步，确保 bridge 的 getter 返回新内容
    } else {
      els.editor.value = result.content;
    }
  } catch (_) {
    els.editor.value = result.content;
  }
  state.currentContent = result.content;
  updateLargeDocumentState(result.content);
  recordUndo(result.content);
  schedulePreviewUpdate({ immediate: true });
  const msg = `已规范 ${result.formatFixed} 处格式${
    state.showSpellcheck
      ? `，发现 ${result.spellErrors} 处疑似错字${result.spellErrors ? '，可在预览中查看红色波浪线' : ''}`
      : ''
  }${
    result.headingChaotic && result.headingLevelCorrected > 0
      ? `（已智能优化 ${result.headingLevelCorrected} 处跳级标题层级）`
      : result.headingChaotic
        ? ''
        : '（标题层级完整规范，未做结构改动）'
  }`;
  showToast(msg);
});
els.fitGraphBtn.addEventListener("click", () => {
  fitGraphView();
});
els.graphZoomOutBtn.addEventListener("click", () => zoomGraph(0.82));
els.graphZoomInBtn.addEventListener("click", () => zoomGraph(1.22));
els.graphSearchInput.addEventListener("input", debounce(() => {
  state.graphView.query = els.graphSearchInput.value.trim().toLowerCase();
  scheduleGraphDraw();
}, 100));
els.graphScope.addEventListener("change", () => {
  if (els.graphScope.value === "local" && !state.currentPath) {
    els.graphScope.value = "global";
    showToast("请先打开一篇文档，再查看局部图谱");
  }
  state.graphView.scope = els.graphScope.value;
  els.graphDepth.value = state.graphView.scope === "local" ? String(state.graphView.depth) : "all";
  refreshGraphView(true);
});
els.graphDepth.addEventListener("change", () => {
  if (els.graphDepth.value === "all") {
    state.graphView.scope = "global";
    els.graphScope.value = "global";
    refreshGraphView(true);
    return;
  }
  if (!state.currentPath) {
    els.graphDepth.value = "all";
    state.graphView.scope = "global";
    els.graphScope.value = "global";
    showToast("请先打开一篇文档，再选择邻域深度");
    return;
  }
  state.graphView.depth = Number(els.graphDepth.value || 2);
  state.graphView.scope = "local";
  els.graphScope.value = "local";
  refreshGraphView(true);
});
els.graphShowTags.addEventListener("change", () => {
  state.graphView.showTags = els.graphShowTags.checked;
  applyGraphModeLayout();
});
els.graphShowKeywords.addEventListener("change", () => {
  state.graphView.showKeywords = els.graphShowKeywords.checked;
  applyGraphModeLayout();
});
els.graphShowOrphans.addEventListener("change", () => {
  state.graphView.showOrphans = els.graphShowOrphans.checked;
  applyGraphModeLayout();
});
els.graphShowMissing.addEventListener("change", () => {
  state.graphView.showMissing = els.graphShowMissing.checked;
  applyGraphModeLayout();
});
els.graphDynamic.addEventListener("change", () => {
  state.graphView.dynamic = els.graphDynamic.checked;
  localStorage.setItem("graphDynamic", state.graphView.dynamic ? "1" : "0");
  if (state.graphView.dynamic) {
    // 系统标记为 reduce 但用户显式开启动态时，记录覆盖意图，让图谱恢复运动。
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      localStorage.setItem("graphDynamicOverride", "1");
      showToast("已强制启用动态图谱（覆盖系统减少动画设置）");
    }
    startGraphSimulation();
  } else {
    localStorage.removeItem("graphDynamicOverride");
    stopGraphSimulation();
    scheduleGraphDraw();
  }
});
// 图谱物理参数调节：实时应用并持久化，重置按钮恢复默认值。
const graphPhysicsDefaults = { repulsion: 1.25, attraction: 1.0, breathing: 1.0, restore: 1.0 };
function syncGraphPhysicsControls() {
  const p = state.graphView.physics;
  if (els.graphRepulsion) els.graphRepulsion.value = p.repulsion;
  if (els.graphRepulsionValue) els.graphRepulsionValue.textContent = p.repulsion.toFixed(2);
  if (els.graphAttraction) els.graphAttraction.value = p.attraction;
  if (els.graphAttractionValue) els.graphAttractionValue.textContent = p.attraction.toFixed(2);
  if (els.graphBreathing) els.graphBreathing.value = p.breathing;
  if (els.graphBreathingValue) els.graphBreathingValue.textContent = p.breathing.toFixed(2);
  if (els.graphRestore) els.graphRestore.value = p.restore;
  if (els.graphRestoreValue) els.graphRestoreValue.textContent = p.restore.toFixed(2);
}
els.graphRepulsion?.addEventListener("input", (e) => {
  state.graphView.physics.repulsion = parseFloat(e.target.value);
  els.graphRepulsionValue.textContent = state.graphView.physics.repulsion.toFixed(2);
  localStorage.setItem("graphRepulsion", String(state.graphView.physics.repulsion));
});
els.graphAttraction?.addEventListener("input", (e) => {
  state.graphView.physics.attraction = parseFloat(e.target.value);
  els.graphAttractionValue.textContent = state.graphView.physics.attraction.toFixed(2);
  localStorage.setItem("graphAttraction", String(state.graphView.physics.attraction));
});
els.graphBreathing?.addEventListener("input", (e) => {
  state.graphView.physics.breathing = parseFloat(e.target.value);
  els.graphBreathingValue.textContent = state.graphView.physics.breathing.toFixed(2);
  localStorage.setItem("graphBreathing", String(state.graphView.physics.breathing));
});
els.graphRestore?.addEventListener("input", (e) => {
  state.graphView.physics.restore = parseFloat(e.target.value);
  els.graphRestoreValue.textContent = state.graphView.physics.restore.toFixed(2);
  localStorage.setItem("graphRestore", String(state.graphView.physics.restore));
});
els.resetGraphPhysicsBtn?.addEventListener("click", () => {
  Object.assign(state.graphView.physics, graphPhysicsDefaults);
  localStorage.removeItem("graphRepulsion");
  localStorage.removeItem("graphAttraction");
  localStorage.removeItem("graphBreathing");
  localStorage.removeItem("graphRestore");
  syncGraphPhysicsControls();
  showToast("图谱物理参数已恢复默认");
});
syncGraphPhysicsControls();
document.addEventListener("visibilitychange", () => {
  state.graphView.pageActive = !document.hidden;
  if (document.hidden) {
    stopGraphSimulation();
    _stopSystemTimeInterval();
  } else {
    startGraphSimulation();
    _startSystemTimeInterval();
    // 问题2: 页面恢复可见时节流刷新文件树，覆盖外部保存新文件场景
    refreshTreeThrottled("visibilitychange");
  }
  // 页面隐藏时立即保存草稿
  if (document.hidden) saveDraft();
  // 状态缓存失效
  _invalidateStatusCache();
});
window.addEventListener("pagehide", () => {
  // 页面关闭前同步保存草稿
  if (state.currentPath && state.mode === "edit" && els.editor.value !== state.lastSavedContent) {
    try { localStorage.setItem("draft:" + state.currentPath, els.editor.value); }
    catch (e) {
      // 页面即将关闭，toast 可能来不及显示，至少记录到 console
      console.error("[文档异常] stage=页面关闭草稿保存 path=" + state.currentPath, e);
    }
  }
});
window.addEventListener("blur", () => {
  state.graphView.pageActive = false;
  stopGraphSimulation();
});
window.addEventListener("focus", () => {
  state.graphView.pageActive = true;
  startGraphSimulation();
  // 问题2: 窗口聚焦时节流刷新文件树，覆盖从外部编辑器切回软件时的新增文件
  refreshTreeThrottled("window-focus");
});
// 问题2: 应用启动后启动 60s 低频定时刷新文件树兜底
startTreeRefreshInterval();
const graphMotionPreference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
graphMotionPreference?.addEventListener?.("change", () => {
  if (graphMotionReduced()) stopGraphSimulation();
  else startGraphSimulation();
});
els.canvas.addEventListener("pointerdown", (event) => {
  if (state.mode !== "graph") return;
  const node = hitGraph(event);
  if (node) {
    if (state.graphView.reboundAnimation) cancelAnimationFrame(state.graphView.reboundAnimation);
    state.graphView.reboundAnimation = 0;
    state.graphView.hoveredId = "";
    const graphPos = screenToGraph(event.clientX, event.clientY);
    state.graphDrag = {
      type: "node",
      node,
      offsetX: node.x - graphPos.x,
      offsetY: node.y - graphPos.y,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      previousPositions: new Map(state.graphView.visibleNodes.map((item) => [item.id, { x: item.x, y: item.y }])),
    };
  } else {
    state.graphDrag = {
      type: "pan",
      startX: event.clientX,
      startY: event.clientY,
      tx: state.graphView.tx,
      ty: state.graphView.ty,
      moved: false,
    };
  }
  els.canvas.classList.add("dragging");
  els.canvas.setPointerCapture?.(event.pointerId);
  state.graphView.lastInteraction = performance.now();
});
els.canvas.addEventListener("pointermove", (event) => {
  if (!state.graphDrag) {
    scheduleGraphHover(event.clientX, event.clientY);
    return;
  }
  const drag = state.graphDrag;
  drag.moved ||= Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4;
  if (drag.type === "node") {
    const graphPos = screenToGraph(event.clientX, event.clientY);
    const previousX = drag.node.x;
    const previousY = drag.node.y;
    const rect = els.canvas.getBoundingClientRect();
    const edgePadding = 20;
    drag.node.x = clamp(graphPos.x + drag.offsetX, (edgePadding - state.graphView.tx) / state.graphView.scale, (rect.width - edgePadding - state.graphView.tx) / state.graphView.scale);
    drag.node.y = clamp(graphPos.y + drag.offsetY, (edgePadding - state.graphView.ty) / state.graphView.scale, (rect.height - edgePadding - state.graphView.ty) / state.graphView.scale);
    if (drag.moved) exciteGraphNode(drag.node, drag.node.x - previousX, drag.node.y - previousY);
    relaxGraphCollisions(drag.node, 2);
  } else {
    state.graphView.tx = drag.tx + event.clientX - drag.startX;
    state.graphView.ty = drag.ty + event.clientY - drag.startY;
    constrainGraphPan();
  }
  state.graphView.fitted = true;
  els.graphTooltip.classList.add("hidden");
  scheduleGraphDraw();
});
els.canvas.addEventListener("pointerup", (event) => {
  if (!state.graphDrag) return;
  const drag = state.graphDrag;
  state.graphDrag = null;
  els.canvas.classList.remove("dragging");
  els.canvas.releasePointerCapture?.(event.pointerId);
  if (drag.type === "node" && drag.moved) {
    state.graphView.hoveredId = "";
    els.graphTooltip.classList.add("hidden");
    startGraphRebound();
  }
  if (!drag.moved && drag.type === "node") activateGraphNode(drag.node);
});
els.canvas.addEventListener("pointercancel", () => {
  state.graphDrag = null;
  els.canvas.classList.remove("dragging");
});
els.canvas.addEventListener("pointerleave", () => {
  if (!state.graphDrag) {
    state.graphView.hoveredId = "";
    els.graphTooltip.classList.add("hidden");
    scheduleGraphDraw();
  }
});
els.canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  zoomGraph(Math.exp(-event.deltaY * 0.0012), event.clientX, event.clientY);
}, { passive: false });
els.canvas.addEventListener("dblclick", (event) => {
  if (!hitGraph(event)) fitGraphView();
});
els.canvas.addEventListener("keydown", (event) => {
  const step = event.shiftKey ? 64 : 24;
  if (["+", "="].includes(event.key)) zoomGraph(1.2);
  else if (event.key === "-") zoomGraph(0.84);
  else if (event.key === "0") fitGraphView();
  else if (event.key === "ArrowLeft") state.graphView.tx += step;
  else if (event.key === "ArrowRight") state.graphView.tx -= step;
  else if (event.key === "ArrowUp") state.graphView.ty += step;
  else if (event.key === "ArrowDown") state.graphView.ty -= step;
  else return;
  event.preventDefault();
  scheduleGraphDraw();
});

// 顶栏菜单全局关闭。注意：initMenuBar IIFE 内部还有一个同名局部实现（用缓存的节点列表），
// 两者语义一致；此前 resize 处理器引用的是模块作用域的这一个，但它是后加的，
// 曾导致窗口一缩放就抛 ReferenceError: closeAllMenus is not defined。
function closeAllMenus() {
  document.querySelectorAll(".menu-item").forEach((m) => m.classList.remove("active"));
  document.querySelectorAll(".menu-dropdown").forEach((d) => d.classList.add("hidden"));
}

// 统一的 resize 去抖处理
let _resizeTimer = null;
window.addEventListener("resize", () => {
  if (_resizeTimer) return;
  _resizeTimer = setTimeout(() => {
    _resizeTimer = null;
    // 触发所有 resize 相关操作
    if (state.aiInline.visible) positionAiInlineDialog();
    const ph = document.getElementById("editorPlaceholder");
    if (ph && ph.classList.contains("visible") && state.mode === "edit" && state.currentPath) {
      _showPlaceholder();
    }
    closeAllMenus();
    updateMultiCursorDisplay();
    if (typeof _applyLayoutRef === "function") requestAnimationFrame(_applyLayoutRef);
    restoreSidebarWidth();
    if (state.mode === "graph") {
      resizeCanvas();
      fitGraphView();
    }
  }, 100);
});

if (els.recentDocs) {
  els.recentDocs.addEventListener("wheel", (event) => {
    if (event.deltaX === 0) {
      event.preventDefault();
      els.recentDocs.scrollLeft += event.deltaY;
    }
  }, { passive: false });
}

async function bootstrap(refresh = false) {
  try {
    loadSearchHistory();
    const data = await api.get(`/api/tree${refresh ? "?refresh=1" : ""}`);
    state.tree = data.tree;
    state.flatFiles = flatten(state.tree, []);
    if (data.workspaces && data.workspaces.length) state.workspaces = data.workspaces;
    if (data.defaultWorkspaceId) state.defaultWorkspaceId = data.defaultWorkspaceId;
    els.docCount.textContent = `${data.count || 0} ${text.docsUnit} / ${state.workspaces.filter((ws) => ws.visible).length} 个工作路径`;
    if (typeof updateSidebarDocCount === "function") updateSidebarDocCount();
    renderWorkspaceSummary();
    renderTree(state.tree);
    // 恢复上次打开的文档，保留用户工作上下文。
    if (!refresh) {
      try {
        const lastDoc = localStorage.getItem("lastOpenedDoc");
        if (lastDoc && state.flatFiles.some((file) => file.path === lastDoc)) {
          openDoc(lastDoc).then(() => {
            // 恢复上次的编辑模式
            try {
              const lastMode = localStorage.getItem("lastMode");
              if (lastMode && ["view", "edit", "graph"].includes(lastMode)) {
                setMode(lastMode);
              }
            } catch (_) {}
          }).catch((e) => console.warn("restore last doc failed:", e));
        }
      } catch (_) {}
    }
  } catch (err) {
    console.error("Bootstrap failed:", err);
    els.docCount.textContent = "加载失败";
    if (typeof updateSidebarDocCount === "function") updateSidebarDocCount();
  }
}

// 启动初始化——显示开机图片 logo.png，在图片展示期间并行加载服务，加载完成后直接进入应用
let startupLicensePending = true;
document.body.classList.add("license-locked");
const appSplash = document.querySelector("#appSplash");
const splashProgressFill = document.querySelector("#splashProgressFill");
const splashProgressPct = document.querySelector("#splashProgressPct");
const splashProgressText = document.querySelector("#splashProgressText");

let _splashProgress = 0;
let _licenseGateCheckPromise = null;

function showLicenseGate(message = "软件未授权，请完成授权后继续使用") {
  startupLicensePending = true;
  document.body.classList.add("license-locked");
  els.settingsModal?.classList.add("hidden");
  if (els.licenseStatus && message) {
    els.licenseStatus.textContent = message;
    els.licenseStatus.className = "license-status error";
  }
  els.licenseModal?.classList.remove("hidden");
  els.licenseModal?.classList.add("startup-block");
}

function clearLicenseGate() {
  startupLicensePending = false;
  document.body.classList.remove("license-locked");
  els.licenseModal?.classList.remove("startup-block");
  els.licenseModal?.classList.add("hidden");
}

window.addEventListener("license-required", async (event) => {
  // 快速路径：30秒内已验证授权有效，直接清除弹窗（瞬态错误）
  const recentlyValid = state.licenseValidatedAt > 0 && (Date.now() - state.licenseValidatedAt) < 30000;
  if (recentlyValid) {
    console.warn("License validated recently (<30s), treating 403 as transient error");
    clearLicenseGate();
    return;
  }

  // 去重：如果已有正在进行的验证请求，直接复用结果
  if (_licenseGateCheckPromise) return _licenseGateCheckPromise;

  _licenseGateCheckPromise = (async () => {
    try {
      // 重新验证授权状态，排除瞬态错误（如文件读取失败、机器码计算异常等）
      const result = await checkLicenseStatus({ first: true });
      if (result && result.activated) {
        // 授权仍然有效，只是之前的API请求出现了瞬态错误
        console.warn("License is still valid but API returned 403 LICENSE_REQUIRED — cleared gate");
        clearLicenseGate();
        return;
      }
      if (result && result._transient) {
        // 无法确认（超时/网络瞬断）：既不清门也不弹窗，交给周期检查接手
        console.warn("License re-verify inconclusive (transient), deferring to periodic check");
        return;
      }
      // 授权确实无效，显示授权弹窗
      showLicenseGate(event.detail?.error || "授权已失效，请重新授权");
    } catch (verifyErr) {
      console.error("License verification after 403 failed:", verifyErr);
      showLicenseGate(event.detail?.error || "授权状态验证失败，请重新授权");
    } finally {
      _licenseGateCheckPromise = null;
    }
  })();
  return _licenseGateCheckPromise;
});

function setSplashProgress(pct, text) {
  _splashProgress = pct;
  if (splashProgressFill) splashProgressFill.style.width = pct + "%";
  if (splashProgressPct) splashProgressPct.textContent = pct + "%";
  if (text && splashProgressText) splashProgressText.textContent = text;
}

try { applySettings(); } catch (e) { console.error("applySettings failed:", e); }
try { if (state.lowGpuMode) { document.body.classList.add("low-gpu-mode"); if (els.lowGpuToggle) els.lowGpuToggle.checked = true; } } catch (e) { console.error("lowGpuMode restore failed:", e); }
try { restoreWindowZoom(); } catch (e) { console.error("restoreWindowZoom failed:", e); }
try { restoreSidebarWidth(); } catch (e) { console.error("restoreSidebarWidth failed:", e); }
try { restoreSidebarCollapsed(); } catch (e) { console.error("restoreSidebarCollapsed failed:", e); }

const _deferIdle = window.requestIdleCallback || ((fn) => setTimeout(fn, 50));
_deferIdle(() => {
  try { loadAiHistory(); } catch (e) { console.error("loadAiHistory failed:", e); }
  try { renderAiMessages(); } catch (e) { console.error("renderAiMessages failed:", e); }
  try { loadRecentDocs(); } catch (e) { console.error("loadRecentDocs failed:", e); }
  try { renderRecentDocs(); } catch (e) { console.error("renderRecentDocs failed:", e); }
});
// 启动时把低显存模式同步到 WebView2 运行时（Rust 侧读不到 localStorage，需前端告知）。
// 无论开关状态都要调用一次：用户此前手动关闭过时也要把运行时恢复 NORMAL。
// 放在首次空闲时机，避开启动关键路径；失败静默（云端页无 /api 后端）。
_deferIdle(() => {
  try { fetchOrInvoke("POST", "/api/memory/target", { low: Boolean(state.lowGpuMode) }).catch(() => {}); } catch (_) {}
});

// 启动流程：开机图片 logo.png 立即显示，后台并行加载服务，加载完成后直接进入应用。
async function beginLoading() {
  // 双 splash 合并：Rust 端 splash.html 已展示过进度，导航到 /?skipSplash=1
  // 时前端跳过 appSplash 进度条并立即移除启动层；但**不**在这里标记 appStarted ——
  // 启动完成标记由 hideSplash() 在 bootstrap 成功（或授权门禁就绪）后设置。
  // 否则 license/bootstrap 阶段抛错会被全局钩子当成「运行时错误」静默吞掉，
  // 用户只看到一片空白（v2.3.8 实测缺陷）。
  try {
    const skip = new URLSearchParams(window.location.search).get("skipSplash") === "1";
    if (skip) {
      _splashProgress = 100;
      if (splashProgressFill) splashProgressFill.style.width = "100%";
      if (appSplash && !appSplash.classList.contains("hidden")) {
        appSplash.classList.add("hidden");
        appSplash.remove();
      }
    }
  } catch (e) { console.warn("skipSplash detection failed:", e); }
  // 直接启动授权与文档库加载，与开机图片并行进行。
  try {
    await startupLicenseCheck();
  } catch (e) {
    const msg = (e && e.message) || String(e || "未知错误");
    console.error("[startup] 启动流程异常:", e);
    // 不 rethrow：避免 unhandledrejection 再触发一次；浮层本身带 10s 自动刷新。
    if (typeof window.__showStartupGuard === "function") {
      window.__showStartupGuard("启动流程异常", "初始化中断，可尝试恢复或重新加载。", msg, true);
    }
  }
}
function hideSplash() {
  // 标记应用启动完成：此后运行时错误不再触发自动刷新，避免打断编辑心流。
  if (typeof window.__markAppStarted === "function") window.__markAppStarted();
  // 启动完成后做一次静默 layout flush，唤醒 WebView2 主图层合成（零视觉改动）。
  if (typeof window.__kickRepaint === "function") window.__kickRepaint();
  if (appSplash && !appSplash.classList.contains("hidden")) {
    setSplashProgress(100, "加载完成");
    // 立即移除启动图层，避免窗口缩放时 WebView 重新合成出旧的背景图。
    appSplash.classList.add("hidden");
    appSplash.remove();
    showWelcomeIfNeeded();
  } else {
    showWelcomeIfNeeded();
  }
}

function showWelcomeIfNeeded() {
  const dontShow = localStorage.getItem("welcomeDontShow");
  if (dontShow === "1") return;
  const overlay = document.getElementById("welcomeOverlay");
  if (!overlay) return;
  const startBtn = document.getElementById("welcomeStartBtn");
  const dontShowCb = document.getElementById("welcomeDontShow");
  const tabs = overlay.querySelectorAll(".welcome-tab");
  const panels = overlay.querySelectorAll(".welcome-panel");

  tabs.forEach(tab => {
    tab.addEventListener("click", () => {
      const idx = tab.dataset.welcomeTab;
      tabs.forEach(t => t.classList.toggle("active", t === tab));
      panels.forEach(p => p.classList.toggle("active", p.dataset.welcomePanel === idx));
    });
  });

  if (startBtn) {
    startBtn.addEventListener("click", () => {
      if (dontShowCb && dontShowCb.checked) {
        localStorage.setItem("welcomeDontShow", "1");
      }
      overlay.classList.add("hidden");
      setTimeout(() => overlay.remove(), 400);
    });
  }

  overlay.classList.remove("hidden");
}

async function startupLicenseCheck() {
  setSplashProgress(15, "正在初始化…");

  // 首屏：本地缓存优先（skipNetwork），避免等 HTTP/网络。5 分钟内的有效缓存直接用。
  let result = await checkLicenseStatus({ skipNetwork: true });
  let usedCache = !!result.activated;
  if (!usedCache) {
    // 缓存未命中（首次启动 / 5 分钟 TTL 过期 / 明确未授权）→ 联网校验。
    // 首次校验放宽超时：后端此时可能正在算 WMI 硬件指纹（冷启动 2~5s，慢机器更久）。
    result = await checkLicenseStatus({ first: true });
    // 仍无确定结论（超时/瞬断）→ 短暂重试几次再下判断，避免把「正在算」误判成「未授权」
    for (let i = 0; i < 6 && result && result._transient; i += 1) {
      setSplashProgress(30 + i * 4, "正在确认授权…");
      await new Promise((r) => setTimeout(r, 1200));
      result = await checkLicenseStatus();
    }
  }

  setSplashProgress(55, result.activated ? "正在加载文档库…" : "等待授权…");

  if (result.activated) {
    // 并行启动：bootstrap +（若用了缓存）后台联网二次确认授权
    const bootPromise = (async () => {
      await bootstrap();
      clearLicenseGate();
      setSplashProgress(85, "正在完成初始化…");
      await Promise.resolve();
      setSplashProgress(100, "加载完成");
      hideSplash();
      startPeriodicLicenseCheck();
      // 启动后延迟检查更新（不阻塞用户操作），有新版本时提示
      checkUpdateOnStartup();
    })();

    if (usedCache) {
      // fire-and-forget：联网确认结果若发现授权实际失效 → 出弹窗。不阻塞 bootstrap。
      (async () => {
        try {
          const netResult = await checkLicenseStatus();
          if (netResult.activated || netResult._transient) return; // 无法确认时交给周期检查
          state.licenseValidatedAt = 0;
          showLicenseGate(netResult.error || "授权已失效，请重新授权");
        } catch (_) { /* ignore — network issue, let periodic re-check take over */ }
      })();
    }
    await bootPromise;
  } else {
    state.tree = [];
    state.flatFiles = [];
    renderTree([]);
    // 重试后仍无法确认：显示「确认中」而不是「未授权」，并继续轮询直到出结论
    showLicenseGate(result && result._transient ? "授权状态确认中，请稍候…" : undefined);
    hideSplash();
    await new Promise((resolve) => {
      const check = setInterval(async () => {
        const r = await checkLicenseStatus();
        if (r.activated) {
          clearInterval(check);
          clearLicenseGate();
          resolve();
        }
      }, 1500);
    });
    await bootstrap();
  }
}

function startPeriodicLicenseCheck() {
  const INTERVAL_MS = 5 * 60 * 1000; // 每5分钟
  setInterval(async () => {
    try {
      const result = await checkLicenseStatus();
      if (!result.activated && !result._transient && state.licenseValidatedAt > 0) {
        state.licenseValidatedAt = 0;
        showLicenseGate(result.error || "授权已失效，请重新授权");
      }
    } catch (_) {
    }
    // 同时进行安全检查
    if (window.__TAURI__?.core?.invoke) {
      try {
        const sec = await window.__TAURI__.core.invoke("api_security_check");
        if (sec && !sec.secure) {
          if (sec.debuggerDetected) {
            console.warn("[security] 检测到调试器/逆向工具");
          }
          if (sec.binaryTampered) {
            console.error("[security] 二进制可能被篡改");
          }
        }
      } catch (_) {
      }
    }
  }, INTERVAL_MS);
}

// —— 图片预览系统 ——
const imagePreviewState = { scale: 1, rotation: 0, src: "", alt: "", tx: 0, ty: 0 };

function openImagePreview(src, alt) {
  const modal = document.getElementById("imagePreviewModal");
  const img = document.getElementById("imagePreviewImg");
  const download = document.getElementById("imagePreviewDownload");
  if (!modal || !img) return;
  imagePreviewState.scale = 1;
  imagePreviewState.rotation = 0;
  imagePreviewState.tx = 0;
  imagePreviewState.ty = 0;
  imagePreviewState.src = src;
  imagePreviewState.alt = alt || "";
  img.src = src;
  img.alt = alt || "";
  img.style.transform = "";
  // 重置矢量缩放残留（applyImagePreviewTransform 的矢量分支会写 width/maxWidth/height）
  img.style.width = "";
  img.style.maxWidth = "";
  img.style.height = "";
  img.style.cursor = "zoom-in";
  if (download) {
    try {
      const url = new URL(src, location.href);
      const filename = src.split("/").pop() || "image";
      download.href = src;
      download.download = filename;
      download.style.display = url.protocol === "blob:" || url.protocol === "data:" ? "none" : "inline-flex";
    } catch {
      download.style.display = "none";
    }
  }
  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

function closeImagePreview() {
  const modal = document.getElementById("imagePreviewModal");
  if (!modal) return;
  modal.classList.add("hidden");
  document.body.style.overflow = "";
  imagePreviewState.scale = 1;
  imagePreviewState.rotation = 0;
  imagePreviewState.tx = 0;
  imagePreviewState.ty = 0;
  const img = document.getElementById("imagePreviewImg");
  if (img) {
    img.style.transform = "";
    img.style.width = "";
    img.style.maxWidth = "";
    img.style.height = "";
    img.style.cursor = "zoom-in";
  }
}

function applyImagePreviewTransform() {
  const img = document.getElementById("imagePreviewImg");
  if (!img) return;
  const { scale, rotation, tx, ty } = imagePreviewState;
  // 矢量图（SVG data URL）放大时改布局宽度而非 transform: scale：
  // transform 只拉伸首次光栅化的纹理（放大即糊），改 width 会让浏览器按目标尺寸重新光栅化，保持矢量清晰。
  // 缩小（scale <= 1）不会损失细节，仍走 transform 保持 CSS 自适应与过渡动画。
  const isVector = (imagePreviewState.src || "").startsWith("data:image/svg+xml");
  const pan = (tx || ty) ? ` translate(${tx}px, ${ty}px)` : "";
  if (isVector && scale > 1 && img.naturalWidth > 0) {
    img.style.width = Math.round(img.naturalWidth * scale) + "px";
    img.style.maxWidth = "none";
    img.style.height = "auto";
    img.style.transform = `${pan}${rotation ? ` rotate(${rotation}deg)` : ""}`.trim() || "none";
  } else {
    if (isVector) {
      img.style.width = "";
      img.style.maxWidth = "";
      img.style.height = "";
    }
    img.style.transform = `${pan} scale(${scale}) rotate(${rotation}deg)`;
  }
  img.style.cursor = scale > 1 ? "grab" : "zoom-in";
}

document.addEventListener("keydown", (event) => {
  const modal = document.getElementById("imagePreviewModal");
  if (!modal || modal.classList.contains("hidden")) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeImagePreview();
  } else if (event.key === "+" || event.key === "=") {
    event.preventDefault();
    imagePreviewState.scale = Math.min(imagePreviewState.scale + 0.25, 5);
    applyImagePreviewTransform();
  } else if (event.key === "-" || event.key === "_") {
    event.preventDefault();
    imagePreviewState.scale = Math.max(imagePreviewState.scale - 0.25, 0.25);
    applyImagePreviewTransform();
  } else if (event.key === "0") {
    event.preventDefault();
    imagePreviewState.scale = 1;
    imagePreviewState.rotation = 0;
    imagePreviewState.tx = 0;
    imagePreviewState.ty = 0;
    applyImagePreviewTransform();
  }
});

const ipModal = document.getElementById("imagePreviewModal");
const ipImg = document.getElementById("imagePreviewImg");
const ipClose = ipModal?.querySelector(".image-preview-close");
const ipBackdrop = ipModal?.querySelector(".image-preview-backdrop");
const ipToolbar = ipModal?.querySelector(".image-preview-toolbar");

ipClose?.addEventListener("click", closeImagePreview);
ipBackdrop?.addEventListener("click", closeImagePreview);

ipImg?.addEventListener("click", () => {
  if (imagePreviewState.scale <= 1) {
    imagePreviewState.scale = 2;
    applyImagePreviewTransform();
  }
  // 放大状态下单击不再重置：缩放由滚轮/工具栏/ESC 控制，鼠标拖动用于平移
});

// 放大后拖拽平移（transform translate，不与矢量 width 缩放冲突）
let ipDrag = null;
ipImg?.addEventListener("pointerdown", (event) => {
  if (imagePreviewState.scale <= 1) return;
  ipDrag = { x: event.clientX, y: event.clientY, tx: imagePreviewState.tx, ty: imagePreviewState.ty, moved: false };
  ipImg.setPointerCapture(event.pointerId);
  ipImg.style.cursor = "grabbing";
});
ipImg?.addEventListener("pointermove", (event) => {
  if (!ipDrag) return;
  const dx = event.clientX - ipDrag.x;
  const dy = event.clientY - ipDrag.y;
  if (Math.abs(dx) + Math.abs(dy) > 2) ipDrag.moved = true;
  imagePreviewState.tx = ipDrag.tx + dx;
  imagePreviewState.ty = ipDrag.ty + dy;
  applyImagePreviewTransform();
});
const ipDragEnd = (event) => {
  if (!ipDrag) return;
  try { ipImg.releasePointerCapture(event.pointerId); } catch (_) {}
  ipDrag = null;
  ipImg.style.cursor = imagePreviewState.scale > 1 ? "grab" : "zoom-in";
};
ipImg?.addEventListener("pointerup", ipDragEnd);
ipImg?.addEventListener("pointercancel", ipDragEnd);

ipImg?.addEventListener("wheel", (event) => {
  event.preventDefault();
  const delta = event.deltaY > 0 ? -0.1 : 0.1;
  imagePreviewState.scale = Math.max(0.25, Math.min(5, imagePreviewState.scale + delta));
  applyImagePreviewTransform();
}, { passive: false });

ipToolbar?.addEventListener("click", (event) => {
  const btn = event.target.closest(".image-preview-btn");
  if (!btn) return;
  const action = btn.dataset.action;
  if (!action) return;
  event.preventDefault();
  switch (action) {
    case "zoom-in":
      imagePreviewState.scale = Math.min(imagePreviewState.scale + 0.25, 5);
      break;
    case "zoom-out":
      imagePreviewState.scale = Math.max(imagePreviewState.scale - 0.25, 0.25);
      break;
    case "zoom-reset":
      imagePreviewState.scale = 1;
      imagePreviewState.rotation = 0;
      imagePreviewState.tx = 0;
      imagePreviewState.ty = 0;
      break;
    case "rotate-left":
      imagePreviewState.rotation -= 90;
      break;
    case "rotate-right":
      imagePreviewState.rotation += 90;
      break;
  }
  applyImagePreviewTransform();
});

/* ══ 体验层：工作区空间色 + 侧栏触缘浮出 ══════════════════════════════════
   借鉴 Arc/ArcMD 的空间美学，但全部落在「表现层」：
     · 不新增后端字段 / API / 数据文件；颜色偏好只存 localStorage；
     · 侧栏浮出是纯 CSS :has 状态机 —— 本模块**不注册任何指针监听器、不设定时器**；
     · 空间色切换只写 4 个 CSS 变量，且有「同一工作区不重复写」的短路，
       树重绘时不会引发无谓的样式重算。
   与既有功能的关系：只增调用，不修改任何既有 handler 的内部逻辑。 */

let appliedAccentWsId = "";

function currentWsAccentId() {
  if (appliedAccentWsId) return appliedAccentWsId;
  const raw = String(state.activeWorkspaceId || state.defaultWorkspaceId || "");
  if (raw) return raw.split(/[:/]/)[0];
  const first = (state.workspaces || []).find((ws) => ws && ws.visible);
  return first ? String(first.id) : "";
}

function setActiveWorkspaceAccent(wsId, force = false) {
  const id = String(wsId || "").split(/[:/]/)[0];
  if (!id || (!force && id === appliedAccentWsId)) return;
  appliedAccentWsId = id;
  try { applyWorkspaceAccent(id); } catch (_) { /* 纯展示增强，失败静默降级 */ }
}

function applyActiveWorkspaceAccent() {
  setActiveWorkspaceAccent(state.activeWorkspaceId || state.defaultWorkspaceId);
}

function syncWorkspaceAccentFromTree(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const active = list.find((n) => n && n.type === "workspace" && n.workspaceId === state.activeWorkspaceId);
  const fallback = list.find((n) => n && n.type === "workspace");
  const wsId = (active || fallback)?.workspaceId;
  if (wsId) setActiveWorkspaceAccent(wsId);
}

function renderWsAccentPicker() {
  const picker = els.wsAccentPicker;
  if (!picker) return;
  const active = accentForWorkspace(currentWsAccentId());
  picker.querySelectorAll(".ws-accent-swatch").forEach((node) => node.remove());
  const frag = document.createDocumentFragment();
  for (const accent of WORKSPACE_ACCENTS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ws-accent-swatch";
    btn.dataset.accent = accent.id;
    btn.style.background = accent.hex;
    btn.title = accent.name;
    btn.setAttribute("aria-label", `空间色：${accent.name}`);
    btn.setAttribute("aria-pressed", String(accent.id === active.id));
    frag.appendChild(btn);
  }
  picker.appendChild(frag);
  if (els.wsAccentLabel) els.wsAccentLabel.textContent = `当前：${active.name}`;
}

function initExperienceLayer() {
  // 工作区树：一个委托监听覆盖所有点击路径，不动既有 handler。
  els.tree?.addEventListener("click", (event) => {
    const panel = event.target.closest(".tree-workspace");
    if (panel?.dataset.workspaceId) setActiveWorkspaceAccent(panel.dataset.workspaceId);
  }, { capture: true, passive: true });

  // 空间色板：点色点即存偏好并立刻生效。
  els.wsAccentPicker?.addEventListener("click", (event) => {
    const btn = event.target.closest(".ws-accent-swatch");
    if (!btn?.dataset.accent) return;
    const wsId = currentWsAccentId();
    if (!wsId) return;
    setWorkspaceAccent(wsId, btn.dataset.accent);
    setActiveWorkspaceAccent(wsId, true);
    renderWsAccentPicker();
  }, { passive: true });

  renderWsAccentPicker();
  setActiveWorkspaceAccent(state.defaultWorkspaceId || "default");
}

initExperienceLayer();

// 启动入口：开机图片已在 HTML 中直接渲染显示，立即并行加载后台服务。
// 双保险：beginLoading 内部已捕获启动异常，这里再兜一层，避免任何未捕获的 rejection。
beginLoading().catch((e) => {
  console.error("[startup] 未捕获的启动异常:", e);
  if (typeof window.__showStartupGuard === "function") {
    window.__showStartupGuard("启动流程异常", "初始化中断，可尝试恢复或重新加载。",
      (e && e.message) || String(e), true);
  }
});
