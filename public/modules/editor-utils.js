import { headingId, plainText } from "./path-utils.js";

// 从 Markdown 源码提取大纲（标题 + 自动识别的中文序号/数字序号标题），纯函数。
export function extractOutline(source) {
  const outline = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let inCode = false;
  let h1Index = 0;
  let h2Index = 0;
  let h3Index = 0;
  let h4Index = 0;
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo];
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const heading = line.match(/^(\s*)(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[2].length;
      if (level > 3) continue; // 4级及以下小标题不纳入大纲
      let index;
      if (level === 1) {
        index = h1Index++;
        h2Index = 0;
        h3Index = 0;
        h4Index = 0;
      } else if (level === 2) {
        index = `sub-${h2Index++}`;
        h3Index = 0;
        h4Index = 0;
      } else if (level === 3) {
        index = `h3-${h3Index++}`;
        h4Index = 0;
      } else {
        index = `h4-${h4Index++}`;
      }
      outline.push({ id: headingId(heading[3], index), title: plainText(heading[3]), level, line: lineNo });
      continue;
    }
    const autoHeading = line.match(/^(\s*)([一二三四五六七八九十]{1,4}[、.．]\s*.+)$/);
    if (autoHeading) {
      const level = 2;
      outline.push({ id: headingId(autoHeading[2], `auto-${h2Index++}`), title: plainText(autoHeading[2]), level, line: lineNo });
      h3Index = 0;
      h4Index = 0;
      continue;
    }
    const dottedHeading = line.match(/^(\s*)(\d+(?:\.\d+)+)[、.．]\s*([^-*].+)$/);
    if (dottedHeading) {
      const level = 3;
      outline.push({ id: headingId(dottedHeading[3], `num-h3-${h3Index++}`), title: plainText(dottedHeading[3]), level, line: lineNo });
      h4Index = 0;
      continue;
    }

    const numHeading = line.match(/^(\s*)(\((?:\d{1,3})\)|(\d{1,3})([、.．)]))\s*([^-*].+)$/);
    if (numHeading && !/^\s*\d+[.)]\s+\[[ xX]\](?:\s|$)/.test(line)) {
      const level = 4;
      continue; // 4级数字标题也不纳入大纲
      // 以下代码已废弃，仅为保持逻辑参考
      // outline.push({ id: headingId(numHeading[5], `num-h4-${h4Index++}`), title: plainText(numHeading[5]), level, line: lineNo });
    }
  }
  return outline;
}

// 中英文之间自动补空格，纯函数。
export function addCnEnSpaces(text) {
  let result = text;
  result = result.replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, "$1 $2");
  result = result.replace(/([A-Za-z0-9])([\u4e00-\u9fa5])/g, "$1 $2");
  result = result.replace(/([\u4e00-\u9fa5])\s+([，。！？；：、）》】])/g, "$1$2");
  result = result.replace(/([（《【])\s+([\u4e00-\u9fa5])/g, "$1$2");
  return result;
}

export function outdentAtCursor(editor) {
  const value = editor.value;
  const start = editor.selectionStart ?? value.length;
  const end = editor.selectionEnd ?? start;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  let lineEnd = value.indexOf("\n", end);
  if (lineEnd === -1) lineEnd = value.length;
  // 选区恰好结束在行首时，不把下一行算进来
  if (end > start && value[end - 1] === "\n") lineEnd = end - 1;
  const lines = value.slice(lineStart, lineEnd).split("\n");
  let removed = 0;
  const nextLines = lines.map((line) => {
    const match = /^( {1,4}|\t)/.exec(line);
    if (!match) return line;
    removed += match[0].length;
    return line.slice(match[0].length);
  });
  if (!removed) return true; // 行首无缩进：吞掉按键、不改文档（与主流编辑器一致）
  const nextBlock = nextLines.join("\n");
  // 原位置 → 新位置映射：逐行累计删除量，选区两端都跟随各自所在的行。
  const mapPos = (pos) => {
    if (pos > lineEnd) return pos - removed;
    let oldAcc = lineStart;
    let newAcc = lineStart;
    for (let i = 0; i < lines.length; i += 1) {
      const oldLen = lines[i].length;
      const newLen = nextLines[i].length;
      // 行首删除发生在光标之前：同位置必须减去本行已删字符数，否则光标停在原偏移。
      if (pos <= oldAcc + oldLen) {
        return newAcc + Math.max(0, pos - oldAcc - (oldLen - newLen));
      }
      oldAcc += oldLen + 1;
      newAcc += newLen + 1;
    }
    return lineStart + nextBlock.length;
  };
  const nextStart = mapPos(start);
  const nextEnd = end === start ? nextStart : mapPos(end);
  editor.setRangeText(nextBlock, lineStart, lineEnd, "select");
  editor.setSelectionRange(nextStart, nextEnd);
  editor.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}
