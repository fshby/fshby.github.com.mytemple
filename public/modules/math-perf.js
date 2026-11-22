/* 公式渲染性能层：KaTeX 结果缓存 + 块级公式视口外等高延后/屏外卸载。
 * 双栏输入时预览是整篇 innerHTML 替换，同一公式会被反复排版：缓存命中后直接复用 HTML，
 * 块级公式先用实测高度占位，滚动离开视口后再卸载真实 DOM，回到附近时由观察器补回。
 * 行号同步、复制、打印、错误提示的功能语义与旧版一致。
 */
const _katexHtmlCache = new Map();
const _MAX_CACHE_LIMIT = 2000;
let _mathCacheLimit = 400;
const _mathDeferredObservers = new WeakMap();
// 归一化后的公式源码挂在元素上：data-math 仍是原文，观察器不能再次读它当缓存键。
const _mathElKeys = new WeakMap();
const _mathPerfStats = {
  cacheHits: 0, cacheMisses: 0, rendered: 0, deferred: 0, flushed: 0,
  virtualized: 0, cacheLimit: _mathCacheLimit,
};
if (typeof window !== "undefined") window.__mathPerfStats = _mathPerfStats;
let _virtualizationPaused = false;

function normalizeMathKey(math) {
  // 只折叠 ASCII 空白：KaTeX 数学模式下多余空格本就不绘制，\text{} 内的连续空格
  // 经 HTML 渲染后也只显示一个。\, \; \! 等语义空格是反斜杠命令，不受影响。
  return String(math || "").trim().replace(/[ \t\r\n]+/g, " ");
}

export function mathCacheKey(math, isBlock) {
  return (isBlock ? "b:" : "i:") + normalizeMathKey(math);
}

export function setMathElementKey(el, math) {
  if (el) _mathElKeys.set(el, String(math || ""));
}

// 只升不降：沉浸模式多个块各自调用时，不能把主文档已预热的大容量缩回去。
export function ensureMathCacheCapacity(count) {
  const n = Math.min(Math.max(Number(count) || 0, _mathCacheLimit), _MAX_CACHE_LIMIT);
  if (n > _mathCacheLimit) { _mathCacheLimit = n; _mathPerfStats.cacheLimit = n; }
  return _mathCacheLimit;
}

export function katexCacheGet(math, isBlock) {
  const key = mathCacheKey(math, isBlock);
  const cached = _katexHtmlCache.get(key);
  if (!cached) { _mathPerfStats.cacheMisses++; return null; }
  _mathPerfStats.cacheHits++;
  // 命中移到末尾，超限时淘汰最久未用的条目，长会话不会无限增长
  _katexHtmlCache.delete(key);
  _katexHtmlCache.set(key, cached);
  return cached;
}

export function katexCachePut(math, isBlock, html, height, error = false) {
  const key = mathCacheKey(math, isBlock);
  _katexHtmlCache.delete(key);
  _katexHtmlCache.set(key, { html, height, error });
  while (_katexHtmlCache.size > _mathCacheLimit) {
    _katexHtmlCache.delete(_katexHtmlCache.keys().next().value);
  }
  _mathPerfStats.cacheLimit = _mathCacheLimit;
}

export function mathNearViewport(el) {
  const rect = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  return rect.bottom >= -400 && rect.top <= vh + 400;
}

export function fillMathElement(el, cached) {
  el.innerHTML = cached.html;
  el.style.minHeight = "";
  el.style.boxSizing = "";
  el.style.color = cached.error ? "#ef4444" : "";
  el.removeAttribute("data-math-deferred");
}

// 屏外卸载：真实 KaTeX DOM 换成等高占位，节点量降到视口内公式的规模。
// 没有实测高度的公式（首次渲染还没量到、错误公式）不卸载，避免塌陷或丢红字。
export function unloadMathElement(el) {
  if (_virtualizationPaused || !el || el.hasAttribute("data-math-deferred")) return false;
  const cached = deferredMathCache(el);
  if (!cached || !(cached.height > 0)) return false;
  el.innerHTML = "";
  el.style.boxSizing = "border-box";
  el.style.minHeight = cached.height + "px";
  el.setAttribute("data-math-deferred", "1");
  return true;
}

export function deferredMathCache(el) {
  const math = _mathElKeys.get(el) ?? el.getAttribute("data-math") ?? "";
  return _katexHtmlCache.get(mathCacheKey(math, el.classList.contains("math-block")));
}

export function mathDeferredObserver(container) {
  let io = _mathDeferredObservers.get(container);
  if (io) return io;
  io = new IntersectionObserver((entries) => {
    if (_virtualizationPaused) return;
    for (const entry of entries) {
      const el = entry.target;
      const cached = deferredMathCache(el);
      if (!cached) continue;
      if (entry.isIntersecting) {
        if (el.hasAttribute("data-math-deferred")) {
          fillMathElement(el, cached);
          _mathPerfStats.flushed++;
        }
      } else if (unloadMathElement(el)) {
        _mathPerfStats.virtualized++;
      }
    }
  }, { rootMargin: "400px 0px" });
  _mathDeferredObservers.set(container, io);
  return io;
}

// 复制、打印前把延迟公式补回真实 DOM：剪贴板与纸面内容必须与优化前完全一致。
// 这两个窗口内暂停屏外卸载，避免观察器在快照生成过程中又把公式换回占位。
export function flushDeferredMath(root = document) {
  const nodes = [...root.querySelectorAll('[data-math-deferred="1"]')];
  if (typeof root.matches === "function" && root.matches('[data-math-deferred="1"]')) nodes.unshift(root);
  for (const el of nodes) {
    const cached = deferredMathCache(el);
    if (!cached) continue;
    fillMathElement(el, cached);
    _mathPerfStats.flushed++;
  }
}
document.addEventListener("copy", () => { _virtualizationPaused = true; setTimeout(() => { _virtualizationPaused = false; }, 0); }, true);
document.addEventListener("copy", () => flushDeferredMath(), true);
document.addEventListener("beforeprint", () => { _virtualizationPaused = true; }, true);
document.addEventListener("beforeprint", () => flushDeferredMath(), true);
window.addEventListener("afterprint", () => { _virtualizationPaused = false; }, true);

// KaTeX 字体异步加载：字体就绪后实测高度可能与回退字体略有差异，
// 统一刷新一次缓存高度，保证后续视口外等高占位与真实渲染严丝合缝。
function refreshMathCacheHeights() {
  for (const el of document.querySelectorAll(".math-block[data-math], .math-inline[data-math]")) {
    if (el.hasAttribute("data-math-deferred")) continue;
    const h = el.getBoundingClientRect().height;
    if (h <= 0) continue;
    const math = _mathElKeys.get(el) ?? el.getAttribute("data-math") ?? "";
    const cached = _katexHtmlCache.get(mathCacheKey(math, el.classList.contains("math-block")));
    if (cached && Math.abs(cached.height - h) > 0.5) cached.height = h;
  }
}
if (typeof document !== "undefined" && document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(refreshMathCacheHeights);
    else setTimeout(refreshMathCacheHeights, 0);
  }).catch(() => {});
}

// 仅真浏览器回归脚本使用：便于对比缓存命中与节点量，不参与产品逻辑
if (typeof window !== "undefined") window.__mathCache = _katexHtmlCache;
