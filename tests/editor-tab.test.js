// 回归锁：编辑模式 Tab / Shift+Tab 缩进行为
// 背景：Tab 分支原先不判断 shiftKey，Shift+Tab 也走 insertAtCursor("    ")，
// 表现为「只能缩进、不能反缩进」。这里从 public/app.js 抽取真实函数执行，
// 断言行为结果（不是断言源码字符串），并锁住 Tab 既有行为不变。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const appSrc = readFileSync(new URL("../public/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const indentSrc = readFileSync(new URL("../public/modules/editor-utils.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function extract(src, startMark, endMark, label) {
  const s = src.indexOf(startMark);
  const e = s < 0 ? -1 : endMark ? src.indexOf(endMark, s) : src.length;
  assert.ok(s >= 0 && e > s, `无法抽取 ${label}`);
  return src.slice(s, e);
}

const INSERT = extract(appSrc, "function insertAtCursor(value) {", "\n\nconst chineseDigits", "insertAtCursor");
const OUTDENT = extract(indentSrc, "export function outdentAtCursor(editor) {", null, "outdentAtCursor").replace(/^export /, "");

// 模拟 textarea 的选区/替换语义（只模拟 DOM API，不重写被测业务逻辑）
class MockEditor {
  constructor(value, start = 0, end = start) {
    this.value = value;
    this.selectionStart = start;
    this.selectionEnd = end;
    this.inputEvents = 0;
  }
  setRangeText(text, start = this.selectionStart, end = this.selectionEnd, mode = "preserve") {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    if (mode === "select") {
      this.selectionStart = start;
      this.selectionEnd = start + text.length;
    } else {
      this.selectionStart = start + text.length;
      this.selectionEnd = this.selectionStart;
    }
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  dispatchEvent() { this.inputEvents += 1; }
}

function loadFns() {
  const context = { els: { editor: null }, Event: class {}, console };
  vm.createContext(context);
  vm.runInContext(INSERT + "\n" + OUTDENT + "\nthis.insert = insertAtCursor; this.outdent = outdentAtCursor;", context);
  return {
    insert: (editor, value) => { context.els.editor = editor; context.insert(value); },
    outdent: (editor) => { context.outdent(editor); },
  };
}

test("Shift+Tab：单行删除一个缩进单位，光标跟随", () => {
  const fns = loadFns();
  const ed = new MockEditor("    alpha beta", 8, 8);
  fns.outdent(ed);
  assert.equal(ed.value, "alpha beta");
  assert.equal(ed.selectionStart, 4);
  assert.equal(ed.selectionEnd, 4);
  assert.equal(ed.inputEvents, 1, "必须触发 input，否则自动保存链路不更新");
});

test("Shift+Tab：8 空格只退一级，不带 indent 的行原样不动", () => {
  const fns = loadFns();
  const deep = new MockEditor("        deep", 10, 10);
  fns.outdent(deep);
  assert.equal(deep.value, "    deep");

  const plain = new MockEditor("plain", 2, 2);
  fns.outdent(plain);
  assert.equal(plain.value, "plain");
  assert.equal(plain.selectionStart, 2);
});

test("Shift+Tab：多行选区逐行反缩进，选区两端跟随", () => {
  const fns = loadFns();
  const ed = new MockEditor("    one\n        two\nthree", 2, 19);
  fns.outdent(ed);
  assert.equal(ed.value, "one\n    two\nthree");
  assert.equal(ed.selectionStart, 0);
  assert.equal(ed.selectionEnd, 11);
});

test("Shift+Tab：行首 Tab 算一个单位；选区结束在行首不误伤下一行", () => {
  const fns = loadFns();
  const tabbed = new MockEditor("\ttabbed", 4, 4);
  fns.outdent(tabbed);
  assert.equal(tabbed.value, "tabbed");

  const edge = new MockEditor("    one\n    two", 2, 8);
  fns.outdent(edge);
  assert.equal(edge.value, "one\n    two");
});

test("Tab 既有行为逐字节不变：仍插入 4 空格且光标在插入末尾", () => {
  const fns = loadFns();
  const ed = new MockEditor("abc", 1, 1);
  fns.insert(ed, "    ");
  assert.equal(ed.value, "a    bc");
  assert.equal(ed.selectionStart, 5);
  assert.equal(ed.selectionEnd, 5);
});

test("LAN 访客页：Tab 插入 4 空格，Shift+Tab 复用同一反缩进函数", () => {
  const guest = readFileSync(new URL("../public/guest.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(guest, /import \{ outdentAtCursor \} from "\/modules\/editor-utils\.js\?v=[^"]+"/, "访客页必须导入反缩进函数");
  const s = guest.indexOf('if (e.key === "Tab") {');
  assert.ok(s > 0, "访客页编辑器必须有 Tab 键处理");
  const body = guest.slice(s, guest.indexOf("\n    }", s));
  assert.match(body, /e\.shiftKey/, "必须区分 Shift+Tab");
  assert.match(body, /outdentAtCursor\(state\.editor\)/, "Shift+Tab 必须调用反缩进");
  assert.match(body, /setRangeText\("    "/, "普通 Tab 仍插入 4 空格");
  assert.match(body, /schedulePreview\(true\)/, "缩进后必须同步预览");

  const lan = readFileSync(new URL("../src-tauri/src/lan.rs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  for (const mod of ["modules/editor-utils.js", "modules/path-utils.js"]) {
    assert.ok(lan.includes(`"${mod}"`), `LAN 白名单缺少 ${mod}（ES import 401 会让整个 guest.js 不执行）`);
  }
});

test("keydown 接线：Shift+Tab 走反缩进，普通 Tab 保持原分支", () => {
  const s = appSrc.indexOf('if (event.key === "Tab") {');
  assert.ok(s > 0, "必须存在 Tab 键处理分支");
  const body = appSrc.slice(s, appSrc.indexOf("\n    }", s));
  assert.match(body, /event\.shiftKey/, "Tab 分支必须识别 shiftKey");
  assert.match(body, /outdentAtCursor\(els\.editor\)/, "Shift+Tab 必须调用反缩进函数");
  assert.match(appSrc, /import \{ extractOutline, addCnEnSpaces, outdentAtCursor \} from "\.\/modules\/editor-utils\.js"/, "必须从编辑器工具模块导入反缩进函数");
  assert.match(body, /insertAtCursor\("    "\)/, "普通 Tab 的 4 空格插入行为不得改动");
});
