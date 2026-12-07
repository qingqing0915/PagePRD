#!/usr/bin/env node
/*
 * check-consistency.js —— V2.0 编号映射 + 页面加载结构自检
 *
 * 用法：
 *   node check-consistency.js <index.html>
 *
 * 做了什么：
 *   1. 从左侧原型模板（protoTpl）抽取每个菜单视图里出现的功能点编号（badge / 按钮上的 data-k，以及可选的 data-fn）
 *   2. 从右侧说明区（#specBody）每个 menu-pane 抽取功能点卡片编号（.fn.item[data-k]）
 *   3. 按菜单比对两侧编号集合，发现"原型有但说明没卡片 / 说明有但原型没入口"
 *   4. 检查 Vue / Tailwind 资源与 v-cloak 等页面加载前置
 *
 * 边界：本脚本不理解业务语义，不能证明字段、状态、筛选、排序、交互文案已同步。
 * 这些仍必须按 add-menu-checklist.md 人工对照。
 *
 * 退出码：
 *   0 = 一致；3 = 有需要人工确认的差异
 */
'use strict';
const fs = require('fs');
const path = require('path');

/* ---------------- 通用提取（与 edit-spec.js 同源） ---------------- */

function findSpecBody(html) {
  const start = html.indexOf('<div id="specBody"');
  if (start < 0) return null;
  const re = /<div\b[^>]*>|<\/div>/g;
  re.lastIndex = start;
  let depth = 0, end = -1, m;
  while ((m = re.exec(html)) !== null) {
    if (m[0].slice(0, 2) === '</') {
      depth--;
      if (depth === 0) { end = m.index + m[0].length; break; }
    } else { depth++; }
  }
  if (end < 0) return null;
  return { start, end, content: html.slice(start, end) };
}

function attrOf(tag, name) {
  const m = tag.match(new RegExp('\\b' + name + '\\s*=\\s*(["\\\'])([\\s\\S]*?)\\1', 'i'));
  return m ? m[2] : '';
}

function hasClass(tag, name) {
  return attrOf(tag, 'class').split(/\s+/).indexOf(name) >= 0;
}

function splitPanes(specHtml) {
  const marks = [];
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(specHtml)) !== null) {
    if (!hasClass(m[0], 'menu-pane')) continue;
    const menu = attrOf(m[0], 'data-menu');
    if (menu) marks.push({ i: m.index, menu, label: attrOf(m[0], 'data-label') || menu });
  }
  if (!marks.length) return [];
  return marks.map((x, idx) => ({
    menu: x.menu,
    label: x.label,
    html: specHtml.slice(x.i, idx + 1 < marks.length ? marks[idx + 1].i : specHtml.length)
  }));
}

/** 右侧某 pane 内所有功能点卡片的编号 */
function fnKeysOf(paneHtml) {
  const out = [];
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(paneHtml)) !== null) {
    if (!hasClass(m[0], 'fn') || !hasClass(m[0], 'item')) continue;
    const key = attrOf(m[0], 'data-k');
    if (key && out.indexOf(key) < 0) out.push(key);
  }
  return out;
}

/** 左侧原型模板 */
function extractProtoTpl(html) {
  const s = html.indexOf('<script type="text/x-template" id="protoTpl">');
  if (s < 0) return '';
  const e = html.indexOf('</script>', s);
  return html.slice(s, e >= 0 ? e : html.length);
}

function balancedDiv(tpl, start) {
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = start;
  let depth = 0, m;
  while ((m = re.exec(tpl)) !== null) {
    if (/^<\/div/i.test(m[0])) {
      depth--;
      if (depth === 0) return tpl.slice(start, re.lastIndex);
    } else depth++;
  }
  return tpl.slice(start);
}

/** 从带 v-if / v-else-if 菜单条件的视图块抽取功能点编号。 */
function parseProtoMenus(tpl) {
  const out = {};
  const branchRe = /<div\b[^>]*\bv-(?:if|else-if)\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi;
  let m;
  while ((m = branchRe.exec(tpl)) !== null) {
    const cond = m[2];
    const cm = cond.match(/\bmenu\s*={2,3}\s*(["'])(.*?)\1/);
    if (!cm) continue;
    const menu = cm[2];
    if (!out[menu]) out[menu] = [];
    const blob = balancedDiv(tpl, m.index);
    const tagRe = /<[^>]+>/g;
    let tag;
    while ((tag = tagRe.exec(blob)) !== null) {
      const key = attrOf(tag[0], 'data-k') || attrOf(tag[0], 'data-fn');
      if (key && out[menu].indexOf(key) < 0) out[menu].push(key);
    }
  }
  return out;
}

/* ---------------- 结构健康守卫（V2.1 新增：拦住"打开空白"类回归） ---------------- */
function checkHealth(html) {
  const issues = [];
  // 1. v-cloak 残留：#app 带 v-cloak + [v-cloak]{display:none} 会在 Vue 未挂载时整块 display:none → 空白
  if (/id="app"[^>]*\bv-cloak\b/.test(html) || /\[v-cloak\]\{display:none\}/.test(html)) {
    issues.push('发现 v-cloak 残留（#app 属性或 [v-cloak]{display:none} 规则）—— file:// 下若 Vue 未挂载会整块空白，必须移除');
  }
  // 2. Vue 未加载：既没有 CDN 也没有内联 Vue → 左侧原型永远空白
  const hasVue = /<script\b[^>]*src=["'][^"']*(?:unpkg\.com\/vue@|vue\.global(?:\.prod)?\.js)[^"']*["']/i.test(html) ||
                 /var\s+Vue\s*=\s*\(function\s*\(exports\)/.test(html);
  if (!hasVue) issues.push('未检测到 Vue 加载（CDN 或内联均无）—— 左侧原型无法渲染');
  // 3. Tailwind 未加载：样式会丢
  const hasTw = /<script\b[^>]*src=["']https:\/\/cdn\.tailwindcss\.com["']/i.test(html) ||
                /\/\*!\s*tailwindcss v|--tw-border-spacing-x/.test(html);
  if (!hasTw) issues.push('未检测到 Tailwind 加载 —— 样式会丢失');
  return issues;
}

/* ---------------- 主流程 ---------------- */

const argv = process.argv.slice(2);
const file = argv.filter(a => a.indexOf('--') !== 0)[0];
if (!file) {
  console.error('用法：node check-consistency.js <index.html>');
  process.exit(1);
}
const fpath = path.resolve(file);
if (!fs.existsSync(fpath)) { console.error('找不到文件：' + fpath); process.exit(1); }

const html = fs.readFileSync(fpath, 'utf8');
const body = findSpecBody(html);
if (!body) { console.error('找不到 <div id="specBody">，这不是本 skill 生成的原型：' + fpath); process.exit(1); }
const tpl = extractProtoTpl(html);
if (!tpl) { console.error('找不到 protoTpl，原型结构异常：' + fpath); process.exit(1); }

const rightByMenu = {};
const panes = splitPanes(body.content);
panes.forEach(p => { rightByMenu[p.menu] = fnKeysOf(p.html); });
const leftByMenu = parseProtoMenus(tpl);
const health = checkHealth(html);
if (!panes.length) health.push('未识别到任何 .menu-pane[data-menu]，无法执行编号映射检查');
if (!Object.keys(leftByMenu).length) health.push('未识别到任何带菜单条件的 v-if / v-else-if 原型视图，无法执行编号映射检查');

console.log('');
console.log('=== V2.0 编号映射 + 页面加载结构自检 ===');
console.log('文件：' + fpath);
console.log('');

const allMenus = Array.from(new Set([...Object.keys(leftByMenu), ...Object.keys(rightByMenu)]));
let mismatch = 0;

allMenus.forEach(mn => {
  const left = leftByMenu[mn] || [];
  const right = rightByMenu[mn] || [];
  const onlyLeft = left.filter(k => right.indexOf(k) < 0);   // 原型有、说明没补
  const onlyRight = right.filter(k => left.indexOf(k) < 0);  // 说明有、原型没入口
  const label = (splitPanes(body.content).find(p => p.menu === mn) || {}).label || mn;

  console.log('[' + label + ']  (data-menu="' + mn + '")');
  console.log('  左侧原型编号：' + (left.join(' ') || '（无）'));
  console.log('  右侧说明编号：' + (right.join(' ') || '（无）'));

  if (!onlyLeft.length && !onlyRight.length) {
    console.log('  ✅ 编号映射一致');
  } else {
    mismatch++;
    console.log('  ⚠️  不一致：');
    onlyLeft.forEach(k => console.log('      → 原型有 ' + k + '，但右侧说明缺对应功能点卡片（说明没补）'));
    onlyRight.forEach(k => console.log('      ← 右侧有 ' + k + '，但左侧原型找不到对应入口/编号气泡（原型可能漏做或编号对不上）'));
  }
  console.log('');
});

if (mismatch === 0 && health.length === 0) {
  console.log('✅ 自检通过：左右功能点编号已映射，页面加载前置结构正常。');
  console.log('ℹ️  边界：通过不代表业务内容已同步；字段、状态、筛选、排序和交互仍需按 checklist 人工对照。');
  console.log('');
  process.exit(0);
} else {
  if (health.length) {
    console.log('⚠️  页面加载/可检查性告警（必须处理）：');
    health.forEach(h => console.log('      • ' + h));
    console.log('');
  }
  console.log('⚠️  有 ' + mismatch + ' 个菜单存在编号映射问题' + (health.length ? '，且' + health.length + ' 个加载/可检查性问题' : '') + '，交付前请处理。');
  console.log('');
  process.exit(3);
}
