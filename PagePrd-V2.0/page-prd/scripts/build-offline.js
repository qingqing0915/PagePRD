#!/usr/bin/env node
/**
 * build-offline.js —— PagePrd 离线自包含构建
 *
 * 把一个「CDN 版」HTML（用 <script src="cdn..."> 引入 Vue + Tailwind）转换成
 * 「自包含离线版」：把完整版 Vue 内联、把预编译的 Tailwind 静态 CSS 内联。
 * 转换后双击即可在 file:// 下离线打开，不再依赖网络或 Web Worker（Tailwind 引擎）。
 *
 * 用法：
 *   node scripts/build-offline.js [input.html] [output.html]
 *   默认 input = assets/template.cdn.html , output = assets/template.html
 *
 * 依赖（构建时一次性）：
 *   - assets/vue.global.js        : 完整版 Vue（含模板编译器），由 npx 阶段下载
 *   - assets/tailwind.css         : 预编译 Tailwind 静态 CSS
 *     重新生成： npx tailwindcss@3.4.19 -i assets/tailwind-input.css -o assets/tailwind.css -c assets/tailwind-build.config.js --minify
 *
 * 注意：本脚本只做确定性内联，不会自动下载或编译 Tailwind。
 * 改了 class 时必须先执行上面的 Tailwind 命令，再执行本脚本。
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const input = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'assets', 'template.cdn.html');
const output = process.argv[3] ? path.resolve(process.argv[3]) : path.join(root, 'assets', 'template.html');

if (!fs.existsSync(input)) { console.error('❌ 输入文件不存在:', input); process.exit(1); }

let html = fs.readFileSync(input, 'utf8');

// 1) 内联完整版 Vue
const vuePath = path.join(root, 'assets', 'vue.global.js');
if (!fs.existsSync(vuePath)) { console.error('❌ 缺少 assets/vue.global.js（完整版 Vue）'); process.exit(1); }
let vue = fs.readFileSync(vuePath, 'utf8');
// 关键：内联 JS 里会触发 HTML 解析器「脚本双转义」陷阱的字面序列必须转义，否则 file:// 下整段脚本被吞、页面空白（与网络无关）。
//  - <!--  是进入「脚本转义态」的唯一入口，必须转成 \u003c!-- 才能阻断整条链路（Vue 源码字符串里含 "Unexpected '<!--' in comment."）
//  - <script / </script 一并转义做防御（Vue 源码里也含 "<script setup>" 等字符串）
// JS 语义不变（\u003c 等价于 <，<\/script 等价于 </script），但浏览器解析器再也认不出这些字面量。
vue = vue
  .replace(/<!--/g, '\\u003c!--')
  .replace(/<script/g, '\\u003cscript')
  .replace(/<\/script/g, '<\\/script>');

// 2) 内联预编译 Tailwind 静态 CSS
const cssPath = path.join(root, 'assets', 'tailwind.css');
if (!fs.existsSync(cssPath)) { console.error('❌ 缺少 assets/tailwind.css（预编译 Tailwind）'); process.exit(1); }
const css = fs.readFileSync(cssPath, 'utf8');

// 3) 替换 CDN 引入
const cdnTailwind = /<script\s+src="https:\/\/cdn\.tailwindcss\.com"><\/script>/g;
const cdnVue = /<script\s+src="https:\/\/unpkg\.com\/vue@[^"]*dist\/vue\.global\.js"><\/script>/g;

const twMatches = html.match(cdnTailwind) || [];
const vueMatches = html.match(cdnVue) || [];
if (twMatches.length !== 1 || vueMatches.length !== 1) {
  console.error('❌ CDN 源结构异常：Tailwind 引入 ' + twMatches.length + ' 处，Vue 引入 ' + vueMatches.length + ' 处（都必须恰好 1 处）');
  process.exit(2);
}

html = html
  .replace(cdnTailwind, () => `<style>\n${css}\n</style>`)
  .replace(cdnVue, () => `<script>\n${vue}\n</script>`);

fs.writeFileSync(output, html, 'utf8');

// 校验
const stillCdn = /src="https:\/\/cdn\.tailwindcss\.com"|src="https:\/\/unpkg\.com\/vue/.test(html);
const hasVue = /var\s+Vue\s*=\s*\(function\s*\(exports\)/.test(html);
const hasCss = html.includes('/*! tailwindcss v') && html.includes('--tw-border-spacing-x');
const badScript = (html.match(/<\/script>/g) || []).length !== (html.match(/<script/g) || []).length;
console.log('✅ 生成自包含离线版:', path.relative(root, output));
console.log('   大小:', fs.statSync(output).size, 'bytes');
console.log('   残留 CDN 引用:', stillCdn ? '是 ❌' : '否 ✅');
console.log('   Vue 已内联:', hasVue ? '是 ✅' : '否 ❌');
console.log('   Tailwind CSS 已内联:', hasCss ? '是 ✅' : '否 ❌');
console.log('   script 标签配平:', badScript ? '否 ❌' : '是 ✅');
if (stillCdn || !hasVue || !hasCss || badScript) process.exit(2);
