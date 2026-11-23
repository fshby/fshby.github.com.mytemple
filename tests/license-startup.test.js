/* 启动提速回归锁（v2.3.18）
 * A 硬件指纹磁盘缓存 / B 缓存 TTL / C 取消阻塞重试 / D 文档与授权并行。
 * 行为验证在 .verify/license-startup-check.cjs；本文件锁「契约」防回退。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8").replace(/\r\n/g, "\n");

const app = read("public/app.js");
const lic = read("src-tauri/src/license.rs");
const lib = read("src-tauri/src/lib.rs");
const slc = app.slice(app.indexOf("async function startupLicenseCheck()"), app.indexOf("\nfunction startPeriodicLicenseCheck()"));

test("A① 硬件指纹落盘缓存存在且带 MachineGuid 防克隆校验", () => {
  assert.match(lic, /\.hwcache/, "必须有 .hwcache 磁盘缓存文件");
  assert.match(lic, /fn machine_guid_raw\(\)/, "必须读取 MachineGuid 作为校验因子");
  assert.match(lic, /RegQueryValueExW/, "MachineGuid 必须走注册表原生 API（约 3ms，非 PowerShell）");
  assert.match(lic, /if c\.v != 1 \|\| c\.mg != mg \|\| c\.hw\.is_empty\(\)/, "缓存必须校验版本 + MachineGuid + 非空指纹");
  assert.match(lic, /load_hw_cache\(\)/, "get_hardware_identifiers 必须先尝试读缓存");
});

test("A② 机器码算法未变 + cache 未命中才回退 WMI，已签发授权码继续有效", () => {
  assert.match(lic, /get_or_init\(\|\| \{\s*\/\/ 磁盘缓存命中[\s\S]*?if let Some\(c\) = load_hw_cache\(\)/,
    "缓存 miss 时才计算 WMI");
  assert.match(lic, /let hw = compute_hardware_identifiers\(\);\s*save_hw_cache\(Some\(&hw\), None\);/,
    "WMI 结果必须回写缓存");
  assert.match(lic, /hex_to_base36/, "机器码 Base36 算法保持不变");
  // MachineGuid 只做缓存校验，绝不进入指纹哈希：否则所有已签发授权码失效
  assert.doesNotMatch(
    lic.slice(lic.indexOf("fn get_hardware_identifiers()"), lic.indexOf("/// 仅供回归测试")),
    /machine_guid/,
    "MachineGuid 不得参与硬件指纹/机器码计算");
});

test("A③ data_root 在预热前注入，缓存路径可用", () => {
  const iInject = lib.indexOf("init_license(&data_root)");
  const iSpawn = lib.indexOf("crate::license::prewarm_caches()");
  assert.ok(iInject > 0 && iSpawn > 0, "必须注入 data_root 且启动预热线程");
  assert.ok(iInject < iSpawn, "init_license 必须在 prewarm 之前，否则缓存目录不可用");
});

test("A④ OS 安装时间也走磁盘缓存（免 ~1.1s WMI）", () => {
  assert.match(lic, /fn compute_system_reference_time\(\)[\s\S]*?if let Some\(c\) = load_hw_cache\(\)[\s\S]*?if c\.srt > 0/,
    "系统参考时间必须优先读缓存的 srt 字段");
  assert.match(lic, /save_hw_cache\(None, Some\(resolved\)\)/, "计算的 srt 必须回写缓存");
});

test("B 缓存 TTL 延长到 24h，且保留周期检查兜底", () => {
  assert.match(app, /LICENSE_CACHE_TTL_MS = 24 \* 60 \* 60 \* 1000/, "TTL 必须为 24h");
  assert.match(app, /const INTERVAL_MS = 5 \* 60 \* 1000/, "5 分钟周期检查必须保留（失效授权兜底）");
  assert.match(slc, /checkLicenseStatus\(\)/, "后台二次确认必须保留");
});

test("C 取消 6 次串行重试，最多一次 300ms 快速重试", () => {
  assert.doesNotMatch(slc, /i < 6/, "不得保留 6 次循环重试");
  assert.doesNotMatch(slc, /setTimeout\(r, 1200\)/, "不得保留 1.2s 等待");
  assert.match(slc, /result && result\._transient[\s\S]*?setTimeout\(r, 300\)/, "最多一次 300ms 快速重试");
});

test("D 文档树与授权校验并行，splash 等待两者而非串行", () => {
  assert.match(slc, /const bootPromise = bootstrap\(\);/, "bootstrap 必须在授权校验前并行发起");
  const iBoot = slc.indexOf("const bootPromise = bootstrap()");
  const iCheck = slc.indexOf("checkLicenseStatus({ skipNetwork: true })");
  assert.ok(iBoot < iCheck, "bootstrap 必须早于授权校验发起");
  assert.match(slc, /await bootPromise; \/\/ D: 授权与文档此时都已就绪/, "activated 分支必须汇合并行文档加载");
  // 未授权分支：必须等并行文档落地再清空，避免异步覆盖空视图
  assert.match(slc, /await bootPromise;[\s\S]*?state\.tree = \[\];/, "未授权分支先等 bootPromise 再清空");
  assert.match(slc, /await bootstrap\(\); \/\/ 激活成功后加载文档树/, "激活成功后仍加载文档树");
});
