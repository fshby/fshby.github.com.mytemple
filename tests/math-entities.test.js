// 公式实体还原回归：KaTeX 入参必须先把 HTML 实体还原成关系运算符。
// 截图症状：x&gt;0 / 12-3x&lt;x+8 被 KaTeX 判为语法错误并标红显示源码。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeMathEntities } from "../public/modules/math-entities.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("桌面与云端实体还原实现逐字节一致", () => {
  const desktop = read("../public/modules/math-entities.js");
  const cloud = read("../cloud/math-entities.js");
  assert.equal(cloud, desktop, "两端必须共用同一份解码规则");
});

test("截图中的实体被还原，LaTeX 对齐符 & 不受影响", () => {
  assert.equal(decodeMathEntities("x&gt;0,y&gt;0"), "x>0,y>0");
  assert.equal(decodeMathEntities("12-3x&lt;x+8\\Rightarrow -4x&lt;-4"), "12-3x<x+8\\Rightarrow -4x<-4");
  assert.equal(decodeMathEntities("\\Delta=(a+b)^2-8&amp;gt;0"), "\\Delta=(a+b)^2-8>0");
  assert.equal(decodeMathEntities("\\begin{aligned}a&amp;=b\\end{aligned}"), "\\begin{aligned}a&=b\\end{aligned}");
  assert.equal(decodeMathEntities("\\frac{a}{b}"), "\\frac{a}{b}");
});

test("五个 KaTeX 渲染入口都在入参处解码 data-math", () => {
  const targets = [
    ["public/app.js", 2],
    ["public/guest.js", 2],
    ["cloud/app.js", 1],
    ["cloud/share.js", 1],
  ];
  for (const [path, minCalls] of targets) {
    const src = read(`../${path}`);
    assert.match(src, /decodeMathEntities/, `${path} 必须引入解码函数`);
    const calls = src.match(/decodeMathEntities\((?:el|node)\.getAttribute\("data-math"\) \|\| ""\)/g) || [];
    assert.ok(calls.length >= minCalls, `${path} 至少 ${minCalls} 处从 data-math 解码，实际 ${calls.length}`);
  }
});

test("云端缓存戳已随新模块递增", () => {
  for (const p of ["../cloud/app.js", "../cloud/share.js", "../cloud/index.html", "../cloud/share.html"]) {
    const src = read(p);
    assert.ok(!src.includes("cloud-27"), `${p} 不应残留旧戳`);
    assert.match(src, /cloud-28/, `${p} 必须使用新戳`);
  }
});
