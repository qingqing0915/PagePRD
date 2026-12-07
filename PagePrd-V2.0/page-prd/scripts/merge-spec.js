#!/usr/bin/env node
/*
 * merge-spec.js —— 把用户在浏览器里改过的需求说明，合并回原型原文件（方案 A：导出回传）
 *
 * 用法：
 *   node merge-spec.js <用户导出的 html> <原型 index.html> [--dry-run]
 *
 * 做了什么：
 *   1. 只把来源中带 data-user-edited 的可编辑单元格和 user-section 合并回目标，不整块覆盖 #specBody
 *   2. 绑定结构检查：逐菜单比较功能点编号/名称、子项、表头和锁定单元格；不同则默认中止
 *   3. 自动备份原文件到 <原文件目录>/_archive/
 *   4. 换 PROTO_KEY，防止用户浏览器里的旧缓存把合并结果盖回去
 *   5. 输出差异报告：新增章节、人工定稿标记数、菜单清单
 */
'use strict';
const fs = require('fs');
const path = require('path');

/* ---------------- 提取工具 ---------------- */

/** 精确定位 #specBody 的起止位置（用 div 深度配平，避免正则贪婪吞错） */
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
    } else {
      depth++;
    }
  }
  if (end < 0) return null;
  return { start, end, content: html.slice(start, end) };
}

/** 菜单清单 */
function attrOf(tag, name) {
  const m = tag.match(new RegExp('\\b' + name + '\\s*=\\s*(["\\\'])([\\s\\S]*?)\\1', 'i'));
  return m ? m[2] : '';
}

function hasClass(tag, name) {
  return attrOf(tag, 'class').split(/\s+/).indexOf(name) >= 0;
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function balancedTag(html, start, tagName) {
  const re = new RegExp('<' + tagName + '\\b[^>]*>|<\\/' + tagName + '>', 'gi');
  re.lastIndex = start;
  let depth = 0, m;
  while ((m = re.exec(html)) !== null) {
    if (new RegExp('^<\\/' + tagName, 'i').test(m[0])) {
      depth--;
      if (depth === 0) return { start, end: re.lastIndex, closeStart: m.index, html: html.slice(start, re.lastIndex) };
    } else depth++;
  }
  return null;
}

function blocksByClass(html, tagName, className, offset) {
  const out = [];
  const re = new RegExp('<' + tagName + '\\b[^>]*>', 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!hasClass(m[0], className)) continue;
    const b = balancedTag(html, m.index, tagName);
    if (!b) continue;
    b.start += offset || 0;
    b.end += offset || 0;
    b.closeStart += offset || 0;
    out.push(b);
    re.lastIndex = b.end - (offset || 0);
  }
  return out;
}

/** 用户自建章节不属于原型绑定结构，合并时允许来源多出这些内容。 */
function removeUserSections(html) {
  const blocks = blocksByClass(html, 'section', 'user-section', 0);
  let out = html;
  blocks.slice().reverse().forEach(b => { out = out.slice(0, b.start) + out.slice(b.end); });
  return out;
}

/** 按菜单切分；属性顺序和 class 追加不影响识别。 */
function splitPanes(html) {
  const marks = [];
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (!hasClass(m[0], 'menu-pane')) continue;
    const menu = attrOf(m[0], 'data-menu');
    if (menu) marks.push({ i: m.index, menu, label: attrOf(m[0], 'data-label') || menu });
  }
  return marks.map((x, i) => ({
    menu: x.menu,
    label: x.label,
    html: html.slice(x.i, i + 1 < marks.length ? marks[i + 1].i : html.length)
  }));
}

function textsOf(html, tagName, predicate) {
  const out = [];
  const re = new RegExp('<' + tagName + '\\b[^>]*>[\\s\\S]*?<\\/' + tagName + '>', 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const open = (m[0].match(new RegExp('^<' + tagName + '\\b[^>]*>', 'i')) || [''])[0];
    if (!predicate || predicate(open)) out.push(stripTags(m[0]));
  }
  return out;
}

/**
 * 只提取与左侧原型强绑定的结构。可编辑文案和 user-section 不进入指纹。
 * 比较按菜单进行，避免不同菜单的同名功能点互相抵消。
 */
function structureManifest(specHtml) {
  const clean = removeUserSections(specHtml);
  return splitPanes(clean).map(p => {
    const fnKeys = [];
    const divRe = /<div\b[^>]*>/gi;
    let d;
    while ((d = divRe.exec(p.html)) !== null) {
      if (hasClass(d[0], 'fn') && hasClass(d[0], 'item')) fnKeys.push(attrOf(d[0], 'data-k'));
    }
    return {
      menu: p.menu,
      label: p.label,
      fnKeys,
      fnNames: textsOf(p.html, 'span', tag => hasClass(tag, 'fn-name')),
      subKeys: textsOf(p.html, 'div', tag => hasClass(tag, 'sub-k')),
      headers: textsOf(p.html, 'th'),
      lockedCells: textsOf(p.html, 'td', tag => hasClass(tag, 'lock'))
    };
  });
}

function structuralDiff(srcManifest, dstManifest) {
  const diffs = [];
  const srcByMenu = Object.fromEntries(srcManifest.map(x => [x.menu, x]));
  const dstByMenu = Object.fromEntries(dstManifest.map(x => [x.menu, x]));
  Object.keys(dstByMenu).forEach(menu => {
    if (!srcByMenu[menu]) { diffs.push('来源缺少菜单 data-menu="' + menu + '"'); return; }
    const a = srcByMenu[menu], b = dstByMenu[menu];
    ['fnKeys', 'fnNames', 'subKeys', 'headers', 'lockedCells'].forEach(k => {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) diffs.push('菜单 ' + menu + ' 的 ' + k + ' 与目标不同');
    });
  });
  Object.keys(srcByMenu).forEach(menu => {
    if (!dstByMenu[menu]) diffs.push('来源多出菜单 data-menu="' + menu + '"');
  });
  return diffs;
}

function paneBlocks(specHtml) {
  const out = [];
  const re = /<div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(specHtml)) !== null) {
    if (!hasClass(m[0], 'menu-pane')) continue;
    const menu = attrOf(m[0], 'data-menu');
    const b = balancedTag(specHtml, m.index, 'div');
    if (menu && b) {
      b.menu = menu;
      b.label = attrOf(m[0], 'data-label') || menu;
      out.push(b);
      re.lastIndex = b.end;
    }
  }
  return out;
}

function insideAny(pos, ranges) {
  return ranges.some(r => pos >= r.start && pos < r.end);
}

function editableElements(specHtml) {
  const userRanges = blocksByClass(specHtml, 'section', 'user-section', 0);
  const out = [];
  const re = /<([a-z][\w:-]*)\b[^>]*\bdata-edit\b[^>]*>/gi;
  let m;
  while ((m = re.exec(specHtml)) !== null) {
    if (insideAny(m.index, userRanges)) continue;
    const b = balancedTag(specHtml, m.index, m[1]);
    if (!b) continue;
    b.open = m[0];
    b.userEdited = /\bdata-user-edited(?:\s*=|\s|>)/i.test(m[0]);
    out.push(b);
    re.lastIndex = b.end;
  }
  return out;
}

function applyOperations(text, operations) {
  const sorted = operations.slice().sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  sorted.forEach(op => { out = out.slice(0, op.start) + op.text + out.slice(op.end); });
  return out;
}

/** 只合并用户明确改过的单元格和用户章节，未标记内容继续以目标新版为准。 */
function buildSafeMerge(srcSpec, dstSpec) {
  const srcEdits = editableElements(srcSpec);
  const dstEdits = editableElements(dstSpec);
  if (srcEdits.length !== dstEdits.length) {
    return { error: '可编辑单元格数量不同（来源 ' + srcEdits.length + '，目标 ' + dstEdits.length + '），无法安全定位用户改动' };
  }

  const operations = [];
  let editedCells = 0;
  srcEdits.forEach((srcEl, i) => {
    if (!srcEl.userEdited) return;
    const dstEl = dstEdits[i];
    if (srcEl.html !== dstEl.html) operations.push({ start: dstEl.start, end: dstEl.end, text: srcEl.html });
    editedCells++;
  });

  const srcPanes = paneBlocks(srcSpec);
  const dstPanes = paneBlocks(dstSpec);
  const dstByMenu = Object.fromEntries(dstPanes.map(p => [p.menu, p]));
  let userSections = 0, preservedSections = 0;
  srcPanes.forEach(srcPane => {
    const dstPane = dstByMenu[srcPane.menu];
    if (!dstPane) return;
    const srcSections = blocksByClass(srcPane.html, 'section', 'user-section', 0);
    const dstSections = blocksByClass(dstPane.html, 'section', 'user-section', dstPane.start);
    const common = Math.min(srcSections.length, dstSections.length);
    for (let i = 0; i < common; i++) {
      if (srcSections[i].html !== dstSections[i].html) {
        operations.push({ start: dstSections[i].start, end: dstSections[i].end, text: srcSections[i].html });
      }
      userSections++;
    }
    if (srcSections.length > dstSections.length) {
      const extra = srcSections.slice(dstSections.length).map(x => '\n' + x.html).join('');
      operations.push({ start: dstPane.closeStart, end: dstPane.closeStart, text: extra });
      userSections += srcSections.length - dstSections.length;
    }
    if (dstSections.length > srcSections.length) preservedSections += dstSections.length - srcSections.length;
  });

  return {
    content: applyOperations(dstSpec, operations),
    editedCells,
    userSections,
    preservedSections,
    operations: operations.length
  };
}

function countUserSections(html) {
  const tags = html.match(/<section\b[^>]*>/gi) || [];
  return tags.filter(tag => hasClass(tag, 'user-section')).length;
}
function countUserEdited(html) {
  return (html.match(/data-user-edited/g) || []).length;
}
function pad(n) { return String(n).length < 2 ? '0' + n : '' + n; }
function stamp() {
  const d = new Date();
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
         pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + String(d.getMilliseconds()).padStart(3, '0');
}
function diffOf(a, b) { return a.filter(x => b.indexOf(x) < 0); }

/* ---------------- 主流程 ---------------- */

const argv = process.argv.slice(2);
const flags = argv.filter(a => a.indexOf('--') === 0);
const files = argv.filter(a => a.indexOf('--') !== 0);
const dryRun = flags.indexOf('--dry-run') >= 0;
const unknownFlags = flags.filter(a => a !== '--dry-run');

if (unknownFlags.length) {
  console.error('不支持的参数：' + unknownFlags.join(', '));
  console.error('结构不一致时不能强制绕过；请从最新版重新修改并导出。');
  process.exit(1);
}

if (files.length < 2) {
  console.error('用法：node merge-spec.js <用户导出的 html> <原型 index.html> [--dry-run]');
  process.exit(1);
}

const srcPath = path.resolve(files[0]);
const dstPath = path.resolve(files[1]);

for (const p of [srcPath, dstPath]) {
  if (!fs.existsSync(p)) { console.error('找不到文件：' + p); process.exit(1); }
}

const src = fs.readFileSync(srcPath, 'utf8');
const dst = fs.readFileSync(dstPath, 'utf8');

const srcBody = findSpecBody(src);
const dstBody = findSpecBody(dst);

if (!srcBody) { console.error('导出文件里找不到 <div id="specBody">，它可能不是本原型导出的 HTML。' + '\n  文件：' + srcPath); process.exit(1); }
if (!dstBody) { console.error('目标文件里找不到 <div id="specBody">，它可能不是本 skill 生成的原型。' + '\n  文件：' + dstPath); process.exit(1); }
if (!dst.includes('id="protoTpl"')) {
  console.error('目标文件缺少 id="protoTpl"，看起来不是 PagePrd 生成的原型：' + dstPath);
  process.exit(1);
}

/* --- 结构对比 --- */
const srcManifest = structureManifest(srcBody.content), dstManifest = structureManifest(dstBody.content);
const srcPanes = srcManifest.map(x => ({ menu: x.menu, label: x.label }));
const dstPanes = dstManifest.map(x => ({ menu: x.menu, label: x.label }));
const srcMenus = srcPanes.map(p => p.menu), dstMenus = dstPanes.map(p => p.menu);

const missMenus = diffOf(dstMenus, srcMenus);
const newMenus = diffOf(srcMenus, dstMenus);
const structureDiffs = structuralDiff(srcManifest, dstManifest);

console.log('');
console.log('=== 合并报告 ===');
console.log('来源（你导出的）：' + srcPath);
console.log('目标（原型原文件）：' + dstPath);
console.log('');
console.log('[结构检查]');
console.log('  菜单一致：' + (missMenus.length === 0 && newMenus.length === 0 ? '是' : '有差异'));
console.log('    目标：' + (dstMenus.join(', ') || '（无）'));
console.log('    来源：' + (srcMenus.join(', ') || '（无）'));

if (missMenus.length || newMenus.length || structureDiffs.length) {
  console.log('');
  console.log('  [中止] 来源与目标的原型绑定结构不一致，可能是基于旧版修改，或锁定内容被改动：');
  if (missMenus.length) console.log('    缺失菜单：' + missMenus.join(', '));
  if (newMenus.length) console.log('    多出菜单：' + newMenus.join(', '));
  structureDiffs.slice(0, 12).forEach(x => console.log('    结构差异：' + x));
  if (structureDiffs.length > 12) console.log('    其余差异：' + (structureDiffs.length - 12) + ' 项');
  console.log('');
  console.log('  为避免丢失新版内容，本次不会写入。');
  console.log('  请重新打开最新版的原型页面修改并导出，再执行合并；不要绕过结构检查。');
  process.exit(2);
}

if (srcBody.content === dstBody.content) {
  console.log('');
  console.log('  两份说明完全一致，没有需要合并的改动。');
  console.log('  （如果确实改过，多半是没点「导出 HTML」，改动还在浏览器缓存里）');
  process.exit(0);
}

const safeMerge = buildSafeMerge(srcBody.content, dstBody.content);
if (safeMerge.error) {
  console.log('\n  [中止] ' + safeMerge.error + '。');
  console.log('  请用最新原型重新编辑并导出，不要整块覆盖 #specBody。');
  process.exit(2);
}
if (safeMerge.operations === 0) {
  console.log('\n  [中止] 两份说明有差异，但来源中没有可合并的 data-user-edited 标记或用户章节。');
  console.log('  这通常表示文件被手工改源码，或并非从页面的编辑模式导出。未写入任何内容。');
  process.exit(2);
}

console.log('');
console.log('[本次改动]');
const userSectionsSrc = countUserSections(srcBody.content);
const userSectionsDst = countUserSections(dstBody.content);
const editedCells = countUserEdited(srcBody.content);
console.log('  自定义章节：' + userSectionsSrc + ' 个' + (userSectionsDst !== userSectionsSrc ? '（原文件 ' + userSectionsDst + ' 个）' : ''));
console.log('  人工定稿标记（你改过的单元格）：' + editedCells + ' 处');
console.log('  实际应用的定稿单元格：' + safeMerge.editedCells + ' 处');
console.log('  合并的用户章节：' + safeMerge.userSections + ' 个');
if (safeMerge.preservedSections) console.log('  为避免误删，保留了目标中来源未携带的用户章节：' + safeMerge.preservedSections + ' 个');
console.log('  说明区体积：' + dstBody.content.length + ' → ' + safeMerge.content.length + ' 字符');

if (dryRun) {
  console.log('');
  console.log('[--dry-run] 未写入任何文件。确认无误后去掉 --dry-run 再跑一次。');
  process.exit(0);
}

const oldKey = (dst.match(/var PROTO_KEY = "([^"]*)"/) || [])[1];
if (!oldKey) {
  console.error('\n[中止] 目标文件缺少可识别的 PROTO_KEY，未写入任何内容。');
  process.exit(1);
}

/* --- 备份 --- */
const archiveDir = path.join(path.dirname(dstPath), '_archive');
if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, { recursive: true });
const backupPath = path.join(archiveDir, 'index-before-merge-' + stamp() + '.html');
fs.copyFileSync(dstPath, backupPath);

/* --- 只回写用户定稿单元格 / 用户章节 --- */
let merged = dst.slice(0, dstBody.start) + safeMerge.content + dst.slice(dstBody.end);

/* --- 换 key --- */
const newKey = 'proto-' + Math.random().toString(36).slice(2, 10);
merged = merged.replace(/var PROTO_KEY = "[^"]*"/, 'var PROTO_KEY = "' + newKey + '"');

fs.writeFileSync(dstPath, merged, 'utf8');

console.log('');
console.log('[已写入]');
console.log('  原文件备份：' + backupPath);
console.log('  PROTO_KEY：' + (oldKey || '（无）') + ' → ' + newKey + '（防止浏览器旧缓存盖回来）');
  console.log('  左侧原型：未改动；右侧仅回写用户定稿单元格 / 用户章节');
console.log('');
console.log('完成。请在浏览器刷新 ' + path.basename(dstPath) + ' 查看结果。');
console.log('后续迭代注意：带 data-user-edited 标记的内容是你的定稿，Agent 不得覆盖。');
console.log('');
