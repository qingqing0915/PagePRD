/**
 * Tailwind 构建配置（仅用于「离线自包含版」预编译 CSS，不参与页面运行）。
 * 只扫描通用骨架源 template.cdn.html，不引用任何本机业务原型路径。
 * 改了模板里的 class 后，先重建 assets/tailwind.css，再跑 scripts/build-offline.js 刷新 template.html。
 */
const path = require('path');

module.exports = {
  content: [
    path.join(__dirname, 'template.cdn.html'),
  ],
  theme: { extend: {} },
  // 页面里用到的伪元素（如占位符）按需在下方补充；当前未用到特殊插件。
  plugins: [],
};
