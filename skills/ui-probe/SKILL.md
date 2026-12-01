---
name: ui-probe
description: 无界面并发检测前端组件与页面的悬停闪动、DOM无意义重建、伪状态布局抖动与溢出问题。在新建或修改 HTML/CSS/前端交互代码后，或排查鼠标悬停闪动、抖动、点击失灵时使用。
---

# ui-probe

使用本地无界面命令行工具 `ui-probe` 并发检测页面渲染稳定性、伪状态几何变化与交互可用性。

## 1. 环境检查

```bash
ui-probe doctor
```

若提示找不到命令，请安装并全局链接 CLI：

```bash
git clone https://github.com/hrhgit/ui-probe
cd ui-probe && npm install && npx playwright-core install chromium && npm link
```

## 2. 运行检测

- **项目已有 `ui-probe.config.mjs`**：
  ```bash
  ui-probe run --json
  ui-probe run --filter <目标或状态名> --mouse --json
  ```
- **无配置直接检测页面或静态文件**：
  ```bash
  ui-probe run <url-或html路径/glob> --viewports 375x667,1280x800 --themes light,dark --json
  ```
- **需要启动本地服务、模拟原生桥接（Electron / Tauri / WebView）或提供多组状态数据**：在项目根目录创建 `ui-probe.config.mjs` 和 `preload` 脚本：
  ```js
  // ui-probe.config.mjs
  export default {
    // start: { command: 'npm run dev', url: 'http://127.0.0.1:3000' }, // 纯静态可省略
    root: '.',
    preload: './tools/ui-probe/shim.js',
    ignore: [],
    targets: [
      {
        name: 'panel',
        path: 'index.html',
        viewports: ['360x480', '1280x800'],
        themes: ['light', 'dark'],
        states: { default: {}, updating: { live: true } }, // shim 通过 window.__UI_PROBE_CONTEXT__.data 读取
      },
    ],
  };
  ```

## 3. 报告阅读与常见修复

关注 JSON 输出中 `ok`、`summary` 和 `jobs[].findings[]`（包含 `layer`、`rule`、`selector`、`message`、`hint`、`screenshot`）：

| 规则 (`rule`) | 含义 | 修复方向 |
|---|---|---|
| `dom-churn-recreate` | 空闲或轮询期间元素被销毁重建，导致 `:hover`/动画重置与点击丢失 | 改为按稳定 key 复用并原地更新文本/属性/类名，不用 `replaceChildren()` 或 `innerHTML` 全量重建 |
| `hover-pointer-escape` | `:hover` 时命中边界内缩或位移脱离指针，易引发边缘闪烁 | 悬停时保持元素几何中心与边界稳定，或仅使用 `outline`/`box-shadow`/向外观扩 `scale` |
| `sibling-layout-shift` | 触发 `:hover`/`:active`/`:focus-visible` 时挤压相邻元素发生位移 | 悬停态不改 `border-width`、`padding`、`margin`、`font-weight` 或宽高；用透明边框占位或 `transform` |
| `layout-overflow` / `hover-layout-overflow` | 初始或悬停态超出视口或被非滚动容器裁切 | 为 flex 子项补 `min-width: 0`，内容区加 `overflow: auto`，刻意装饰加 `data-allow-overflow` |
| `hover-dwell-unstable` / `hover-edge-oscillation` / `slow-click-dropped` | 第 2 层真实鼠标复核失败（节点中途卸载、边缘事件震荡、`mousedown` 到 `mouseup` 间元素被替换） | 结合第 0/1 层报告消除 DOM 重建与命中区回缩 |
| `http-error` / `page-error` / `console-error` | 页面返回 4xx/5xx、运行时报错或未 mock 的原生接口异常 | 核对目标路径与路由，修复页面异常，或在 `preload` 脚本中补齐无副作用的桥接 mock |

## 4. 复验闭环

1. 根据报告中的 `selector`、`rule` 和失败截图修复代码。
2. 重新执行 `ui-probe run --json`（必要时加 `--mouse`）确认 `ok: true` 且 `errors === 0`。
3. 若项目另有专用视觉验证命令（如 `./gadget shot <name>`），一并执行通过后再交付。
