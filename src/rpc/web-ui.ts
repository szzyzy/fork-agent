/**
 * ForkAgent 零构建、零第三方依赖内嵌 Web UI（Tokyo Night 暗夜风格）：
 * - 左侧历史会话侧边栏（新建 / 刷新 / 切换回放 / 折叠）
 * - 实时流式 Markdown 渲染（标题、代码块+一键复制、表格、列表、引用、行内代码、链接，防 XSS）
 * - 完整多模态图片发送：浏览器直接 Cmd+V / Ctrl+V 贴截图、拖拽图片、点击选图，支持缩略图预览、一键删除与 Lightbox 放大
 * - 折叠式思考过程卡片 & 工具调用执行卡片 & 上下文预算进度条
 */
export const WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ForkAgent Web UI</title>
<style>
  :root {
    --bg: #161722; --panel: #1d2030; --sidebar: #13141d; --card: #24283b;
    --border: #2c3148; --fg: #c8d3f5; --muted: #7a82a6; --accent: #7aa2f7;
    --accent-soft: rgba(122, 162, 247, 0.14); --green: #9ece6a; --purple: #bb9af7;
    --red: #f7768e; --yellow: #e0af68; --code-bg: #12131c; --code-head: #1a1c29;
    --code-fg: #d5defa; --inline-code: #73daca; --link: #7dcfff;
    --user-bg: linear-gradient(135deg, #262c44, #22263b); --user-border: #353c5c;
    --quote-fg: #a9b1d6; --btn-primary-fg: #13141d; --shadow: 0 10px 30px rgba(0,0,0,0.38);
  }
  html[data-theme="light"] {
    --bg: #f6f8fa; --panel: #ffffff; --sidebar: #f0f3f7; --card: #ffffff;
    --border: #d8dee6; --fg: #1f2328; --muted: #656d76; --accent: #0969da;
    --accent-soft: rgba(9, 105, 218, 0.10); --green: #1a7f37; --purple: #8250df;
    --red: #cf222e; --yellow: #9a6700; --code-bg: #f3f5f8; --code-head: #eaeef2;
    --code-fg: #24292f; --inline-code: #0a3069; --link: #0969da;
    --user-bg: linear-gradient(135deg, #eaf3ff, #e2eeff); --user-border: #b6d4fe;
    --quote-fg: #4b5563; --btn-primary-fg: #ffffff; --shadow: 0 10px 28px rgba(15,23,42,0.10);
  }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 999px; }
  ::-webkit-scrollbar-thumb:hover { background: var(--muted); }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    background: var(--bg); color: var(--fg); height: 100dvh; display: flex; overflow: hidden;
    transition: background-color 0.26s ease, color 0.26s ease;
  }
  aside {
    width: 272px; min-width: 272px; background: var(--sidebar); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; transition: margin-left 0.18s ease;
  }
  aside.collapsed { margin-left: -272px; }
  .side-head {
    padding: 12px; border-bottom: 1px solid var(--border); display: flex; gap: 8px; align-items: center;
  }
  .btn-new {
    flex: 1; background: var(--accent); color: var(--btn-primary-fg); border: none; border-radius: 8px;
    padding: 8px 12px; font-weight: 600; font-size: 13px; cursor: pointer; transition: opacity 0.2s ease, transform 0.2s ease;
  }
  .btn-new:hover { opacity: 0.92; }
  .btn-icon {
    background: var(--card); color: var(--fg); border: 1px solid var(--border); border-radius: 8px;
    padding: 6px 10px; cursor: pointer; font-size: 13px; display: inline-flex; align-items: center; justify-content: center;
    transition: border-color 0.2s ease, color 0.2s ease, background-color 0.2s ease;
  }
  .btn-icon:hover { border-color: var(--accent); color: var(--accent); }
  .session-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
  .session-item {
    padding: 10px 11px; border-radius: 9px; cursor: pointer; border: 1px solid transparent;
    display: flex; flex-direction: column; gap: 4px; transition: background 0.12s, border-color 0.12s;
  }
  .session-item:hover { background: var(--panel); }
  .session-item.active { background: var(--accent-soft); border-color: var(--accent); }
  .session-title {
    font-size: 13px; font-weight: 500; color: var(--fg);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .session-meta { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; font-family: ui-monospace, monospace; }

  .workspace { flex: 1; min-width: 0; display: flex; flex-direction: column; height: 100dvh; position: relative; }
  .workspace.dragover::after {
    content: "松开即可添加图片附件"; position: absolute; inset: 12px; border-radius: 14px;
    background: rgba(22, 23, 34, 0.85); border: 2px dashed var(--accent); color: var(--accent);
    display: flex; align-items: center; justify-content: center; font-size: 18px; font-weight: 600; z-index: 40;
    pointer-events: none;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 18px; background: var(--panel); border-bottom: 1px solid var(--border);
    font-size: 13px; gap: 12px; flex-wrap: wrap;
  }
  .brand { font-weight: 700; color: var(--accent); display: flex; align-items: center; gap: 10px; font-size: 14px; }
  .meta { color: var(--muted); display: flex; gap: 10px; align-items: center; font-family: ui-monospace, monospace; font-size: 12px; flex-wrap: wrap; }
  select.ctrl-select {
    background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 7px;
    padding: 4px 8px; font-size: 12px; font-family: ui-monospace, monospace; outline: none; cursor: pointer; max-width: 210px;
  }
  select.ctrl-select:hover, select.ctrl-select:focus { border-color: var(--accent); }
  .modal-mask {
    position: fixed; inset: 0; background: rgba(10, 11, 18, 0.78); z-index: 90;
    display: none; align-items: center; justify-content: center; padding: 20px;
  }
  .modal-mask.show { display: flex; }
  .modal-card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    width: min(680px, 94vw); max-height: 82vh; display: flex; flex-direction: column; overflow: hidden;
  }
  .modal-head {
    padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center;
    font-weight: 600; color: var(--accent);
  }
  .modal-body { padding: 14px 16px; overflow-y: auto; flex: 1; }
  .tree-pre {
    margin: 0; padding: 12px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px;
    font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; line-height: 1.6; color: var(--fg); white-space: pre-wrap;
  }
  .tree-actions { margin-top: 12px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .tree-input {
    background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 7px;
    padding: 6px 10px; font-size: 12.5px; font-family: ui-monospace, monospace; outline: none;
  }
  .tree-input:focus { border-color: var(--accent); }
  .ctx-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 999px; background: var(--bg); border: 1px solid var(--border); }
  .ctx-bar { width: 52px; height: 6px; border-radius: 3px; background: var(--border); overflow: hidden; }
  .ctx-bar-fill { height: 100%; background: var(--green); transition: width 0.25s; }

  main { flex: 1; overflow-y: auto; padding: 22px 20px; display: flex; flex-direction: column; gap: 16px; max-width: 960px; width: 100%; margin: 0 auto; }
  .empty-tip {
    color: var(--muted); text-align: center; margin: auto; max-width: 620px; width: 100%;
    padding: 30px 26px; border-radius: 16px; background: var(--panel); border: 1px solid var(--border);
    box-shadow: var(--shadow); line-height: 1.75; font-size: 14px;
  }
  .empty-tip h2 { margin: 0 0 8px; color: var(--accent); font-size: 19px; letter-spacing: 0.2px; }
  .quick-chips {
    margin-top: 18px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; text-align: left;
  }
  .quick-chip {
    background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; cursor: pointer; font-size: 12.5px; line-height: 1.45; text-align: left;
    transition: border-color 0.22s ease, background-color 0.22s ease, transform 0.22s ease;
  }
  .quick-chip:hover { border-color: var(--accent); background: var(--accent-soft); transform: translateY(-1px); }
  .quick-chip b { display: block; color: var(--accent); font-size: 12.5px; margin-bottom: 2px; }

  @keyframes msgFadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
  .msg { padding: 14px 16px; border-radius: 12px; line-height: 1.65; font-size: 14px; word-break: break-word; animation: msgFadeIn 0.22s ease; }
  .msg.user {
    background: var(--user-bg); border: 1px solid var(--user-border);
    align-self: flex-end; max-width: 82%; white-space: pre-wrap;
  }
  .msg.assistant { background: var(--panel); border: 1px solid var(--border); align-self: stretch; }
  .msg-images { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  .msg-images img {
    max-width: 220px; max-height: 160px; border-radius: 8px; border: 1px solid var(--border);
    cursor: zoom-in; object-fit: cover; background: var(--code-bg);
  }

  /* 思考过程与工具卡片 */
  details.thinking {
    margin-bottom: 10px; padding: 8px 12px; border-radius: 8px;
    background: rgba(122, 162, 247, 0.06); border: 1px solid var(--border); font-size: 12.5px; color: var(--muted);
  }
  details.thinking summary { cursor: pointer; font-weight: 600; color: var(--muted); user-select: none; }
  .thinking-body { margin-top: 6px; white-space: pre-wrap; line-height: 1.5; }
  .tool-card {
    margin: 8px 0; padding: 8px 11px; border-radius: 8px; background: var(--code-bg);
    border: 1px solid var(--border); border-left: 3px solid var(--purple);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted);
  }
  .tool-card .ok { color: var(--green); font-weight: 600; }
  .tool-card .err { color: var(--red); font-weight: 600; }

  /* Markdown 排版样式 */
  .md-body > :first-child { margin-top: 0; }
  .md-body > :last-child { margin-bottom: 0; }
  .md-body h1, .md-body h2, .md-body h3 { color: var(--accent); margin: 14px 0 8px; line-height: 1.35; }
  .md-body h1 { font-size: 1.35em; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
  .md-body h2 { font-size: 1.18em; }
  .md-body h3 { font-size: 1.05em; color: var(--yellow); }
  .md-body p { margin: 8px 0; }
  .md-body ul, .md-body ol { margin: 8px 0; padding-left: 22px; }
  .md-body li { margin: 4px 0; }
  .md-body blockquote {
    margin: 10px 0; padding: 6px 12px; border-left: 3px solid var(--accent);
    background: var(--accent-soft); border-radius: 0 6px 6px 0; color: var(--quote-fg);
  }
  .md-body hr { border: none; border-top: 1px solid var(--border); margin: 14px 0; }
  .md-body a { color: var(--link); text-decoration: none; border-bottom: 1px dashed var(--link); }
  .md-body a:hover { border-bottom-style: solid; }
  .md-body code.inline-code {
    background: var(--code-bg); color: var(--inline-code); padding: 2px 6px; border-radius: 5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; border: 1px solid var(--border);
  }
  .code-block {
    margin: 10px 0; border-radius: 9px; overflow: hidden; border: 1px solid var(--border); background: var(--code-bg);
  }
  .code-head {
    display: flex; justify-content: space-between; align-items: center; padding: 5px 12px;
    background: var(--code-head); border-bottom: 1px solid var(--border); font-size: 11.5px; color: var(--muted);
    font-family: ui-monospace, monospace;
  }
  .btn-copy {
    background: transparent; color: var(--muted); border: 1px solid var(--border); border-radius: 5px;
    padding: 2px 8px; font-size: 11px; cursor: pointer;
  }
  .btn-copy:hover { color: var(--fg); border-color: var(--accent); }
  .code-block pre {
    margin: 0; padding: 12px 14px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px; line-height: 1.55; color: var(--code-fg);
  }
  .table-wrap { margin: 10px 0; overflow-x: auto; border-radius: 8px; border: 1px solid var(--border); }
  .md-body table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .md-body th, .md-body td { padding: 8px 12px; border-bottom: 1px solid var(--border); text-align: left; }
  .md-body th { background: var(--code-head); color: var(--accent); font-weight: 600; }
  .md-body tr:nth-child(even) td { background: rgba(128,128,128,0.04); }

  /* 底部输入与图片预览区 */
  footer { background: var(--panel); border-top: 1px solid var(--border); padding: 12px 18px; }
  .composer-wrap { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 8px; }
  .attach-bar { display: none; flex-wrap: wrap; gap: 10px; padding: 6px 2px; }
  .attach-bar.show { display: flex; }
  .attach-chip {
    position: relative; width: 78px; height: 78px; border-radius: 9px; overflow: hidden;
    border: 1px solid var(--border); background: var(--code-bg); flex-shrink: 0;
  }
  .attach-chip img { width: 100%; height: 100%; object-fit: cover; cursor: zoom-in; display: block; }
  .attach-del {
    position: absolute; top: 3px; right: 3px; width: 20px; height: 20px; border-radius: 50%;
    border: none; background: rgba(19, 20, 29, 0.85); color: var(--red); font-weight: 700;
    cursor: pointer; font-size: 12px; line-height: 20px; text-align: center; padding: 0;
  }
  .attach-del:hover { background: var(--red); color: #13141d; }
  .composer { display: flex; gap: 8px; align-items: flex-end; }
  textarea {
    flex: 1; min-height: 44px; max-height: 200px; resize: none;
    background: var(--bg); color: var(--fg); border: 1px solid var(--border);
    border-radius: 10px; padding: 11px 14px; font-size: 14px; font-family: inherit; outline: none; line-height: 1.5;
  }
  textarea:focus { border-color: var(--accent); }
  button.primary {
    background: var(--accent); color: var(--btn-primary-fg); font-weight: 600; border: none;
    border-radius: 10px; padding: 0 18px; cursor: pointer; height: 44px; font-size: 14px;
    transition: opacity 0.2s ease;
  }
  button.primary:hover { opacity: 0.92; }
  button.danger {
    background: var(--red); color: #ffffff; font-weight: 600; border: none;
    border-radius: 10px; padding: 0 16px; cursor: pointer; height: 44px; display: none; font-size: 14px;
  }
  .hint-row { font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; padding: 0 2px; }

  /* 优雅 Toast 通知栈 */
  .toast-stack {
    position: fixed; right: 20px; bottom: 86px; z-index: 120;
    display: flex; flex-direction: column; gap: 8px; pointer-events: none;
  }
  .toast-item {
    pointer-events: auto; min-width: 220px; max-width: 380px; padding: 10px 14px;
    border-radius: 10px; background: var(--panel); color: var(--fg);
    border: 1px solid var(--border); border-left: 3px solid var(--accent);
    box-shadow: var(--shadow); font-size: 13px; line-height: 1.5;
    animation: msgFadeIn 0.22s ease;
  }
  .toast-item.success { border-left-color: var(--green); }
  .toast-item.warn { border-left-color: var(--yellow); }
  .toast-item.error { border-left-color: var(--red); }

  /* 图片放大 Lightbox */
  .lightbox {
    position: fixed; inset: 0; background: rgba(10, 11, 18, 0.88); z-index: 100;
    display: none; align-items: center; justify-content: center; padding: 24px; cursor: zoom-out;
  }
  .lightbox.show { display: flex; }
  .lightbox img { max-width: 92vw; max-height: 90vh; border-radius: 10px; box-shadow: 0 12px 48px rgba(0,0,0,0.6); }
</style>
</head>
<body>
<aside id="sidebar">
  <div class="side-head">
    <button class="btn-new" id="btn-new">+ 新建对话</button>
    <button class="btn-icon" id="btn-refresh" title="刷新会话列表">↻</button>
  </div>
  <div style="padding:8px 12px;border-bottom:1px solid var(--border)">
    <input id="session-search" class="tree-input" placeholder="🔍 搜索历史会话..." style="width:100%;font-size:12px" />
  </div>
  <div class="session-list" id="session-list"></div>
</aside>

<div class="workspace" id="workspace">
  <header>
    <div class="brand">
      <button class="btn-icon" id="btn-toggle" title="折叠/展开左侧记录">☰</button>
      <span>✦ ForkAgent</span>
    </div>
    <div class="meta">
      <select class="ctrl-select" id="sel-model" title="切换大脑模型"></select>
      <select class="ctrl-select" id="sel-prompt" title="切换 System Prompt 角色预设"></select>
      <select class="ctrl-select" id="sel-pattern" title="切换 Agent 执行范式 (ReAct / Plan-Execute / Reflexion / Workflow)"></select>
      <select class="ctrl-select" id="sel-reasoning" title="切换当前会话思考深度 (/think -s)" style="display:none"></select>
      <span class="ctx-pill">
        <span id="meta-ctx">◔ 0/64k</span>
        <span class="ctx-bar"><span class="ctx-bar-fill" id="meta-ctx-fill" style="width:0%"></span></span>
      </span>
      <span class="ctx-pill" id="meta-fast-health" style="display:none;border-color:var(--red);color:var(--red)" title="小脑模型健康告警"></span>
      <button class="btn-icon" id="btn-usage" title="查看费用、Prompt 缓存命中率、路由分流与 TTFT 遥测 (/usage)">📊 用量</button>
      <button class="btn-icon" id="btn-diff" title="审阅最近一次工作区文件改动 (/diff)">± Diff</button>
      <button class="btn-icon" id="btn-undo" title="一键回滚最近一步 AI 文件改动 (/undo)">⏪ Undo</button>
      <button class="btn-icon" id="btn-tree" title="查看会话分支树 / Fork 分叉 / Checkout">🌳 分支树</button>
      <button class="btn-icon" id="btn-export" title="将当前会话分支导出为 Markdown 文件 (/export)">⬇ 导出</button>
      <button class="btn-icon" id="btn-theme" title="切换浅色 / 深色主题">☀</button>
    </div>
  </header>

  <main id="chat">
    <div class="empty-tip">
      <h2>✦ ForkAgent 已就绪</h2>
      支持实时 Markdown 渲染、代码块一键复制、树形会话切换与多模态图片对话。<br/>
      可直接 <b>Cmd+V / Ctrl+V</b> 贴截图，或点击下方快捷入口开始：
      <div class="quick-chips">
        <button class="quick-chip" data-prompt="帮我梳理当前仓库的核心架构与模块分层"><b>🧭 架构速览</b>梳理核心目录、模块职责与数据流</button>
        <button class="quick-chip" data-prompt="检查最近 Git 改动并做一次严格的代码审查"><b>🔍 变更审查</b>检查近期 diff 的边界条件与风险</button>
        <button class="quick-chip" data-prompt="运行项目测试并定位任何失败或告警"><b>🧪 诊断测试</b>执行测试套件并汇总异常根因</button>
        <button class="quick-chip" data-prompt="先别改代码，帮我讨论并设计一个改造方案"><b>📐 方案讨论</b>只读调研并给出多方案权衡建议</button>
      </div>
    </div>
  </main>

  <footer>
    <div class="composer-wrap">
      <div class="attach-bar" id="attach-bar"></div>
      <div class="composer">
        <input type="file" id="file-input" accept="image/*" multiple style="display:none" />
        <button class="btn-icon" id="btn-img" title="上传图片（也支持直接 Cmd+V 贴截图或拖拽）" style="height:44px;width:44px;font-size:16px">🖼</button>
        <textarea id="input" rows="1" placeholder="输入消息... (Enter 发送 · Shift+Enter 换行 · Cmd+V 直接贴图)"></textarea>
        <button class="primary" id="btn-send">发送</button>
        <button class="danger" id="btn-stop">中止</button>
      </div>
      <div class="hint-row">
        <span>支持 Markdown 预览 · 代码块一键复制 · 图片粘贴/拖拽</span>
        <span id="attach-hint"></span>
      </div>
    </div>
  </footer>
</div>

<div class="lightbox" id="lightbox"><img id="lightbox-img" alt="preview" /></div>
<div class="toast-stack" id="toast-stack"></div>

<div class="modal-mask" id="tree-modal">
  <div class="modal-card">
    <div class="modal-head">
      <span>🌳 树形会话与分叉管理</span>
      <button class="btn-icon" id="btn-tree-close">×</button>
    </div>
    <div class="modal-body">
      <pre class="tree-pre" id="tree-pre">加载中...</pre>
      <div class="tree-actions">
        <input class="tree-input" id="tree-target" placeholder="节点 ID / 标签 / root" style="width:180px" />
        <input class="tree-input" id="tree-label" placeholder="可选分叉标签" style="width:140px" />
        <button class="btn-icon" id="btn-tree-checkout">Checkout 切换</button>
        <button class="btn-icon" id="btn-tree-fork">Fork 分叉</button>
      </div>
    </div>
  </div>
</div>

<div class="modal-mask" id="diff-modal">
  <div class="modal-card">
    <div class="modal-head">
      <span>± 工作区最近改动审阅 (/diff)</span>
      <button class="btn-icon" id="btn-diff-close">×</button>
    </div>
    <div class="modal-body">
      <pre class="tree-pre" id="diff-pre">加载中...</pre>
    </div>
  </div>
</div>

<div class="modal-mask" id="usage-modal">
  <div class="modal-card">
    <div class="modal-head">
      <span>📊 成本、Prompt 缓存与路由遥测 (/usage)</span>
      <button class="btn-icon" id="btn-usage-close">×</button>
    </div>
    <div class="modal-body">
      <pre class="tree-pre" id="usage-pre">加载中...</pre>
    </div>
  </div>
</div>

<script>
const sidebar = document.getElementById("sidebar");
const workspace = document.getElementById("workspace");
const sessionListEl = document.getElementById("session-list");
const chat = document.getElementById("chat");
const input = document.getElementById("input");
const attachBar = document.getElementById("attach-bar");
const attachHint = document.getElementById("attach-hint");
const fileInput = document.getElementById("file-input");
const btnImg = document.getElementById("btn-img");
const btnSend = document.getElementById("btn-send");
const btnStop = document.getElementById("btn-stop");
const btnNew = document.getElementById("btn-new");
const btnRefresh = document.getElementById("btn-refresh");
const sessionSearchInput = document.getElementById("session-search");
let sessionSearchTimer = null;
if (sessionSearchInput) {
  sessionSearchInput.addEventListener("input", () => {
    clearTimeout(sessionSearchTimer);
    const q = sessionSearchInput.value.trim();
    if (!q) {
      refreshSessions();
      return;
    }
    sessionSearchTimer = setTimeout(async () => {
      try {
        const res = await callRpc("session.search", { query: q, limit: 20 });
        const hits = (res && res.hits) || [];
        sessionListEl.innerHTML = "";
        if (hits.length === 0) {
          sessionListEl.innerHTML = '<div style="padding:16px;color:var(--muted);font-size:12px;text-align:center">未检索到匹配会话</div>';
          return;
        }
        for (const h of hits) {
          const s = h.summary;
          const div = document.createElement("div");
          div.className = "session-item" + (s.sessionId === currentSessionId ? " active" : "");
          div.innerHTML =
            '<div class="s-title">' + escapeHtml(s.title || s.sessionId) + '</div>' +
            '<div class="s-meta"><span>命中 ' + h.matchCount + ' 处</span><span>' + escapeHtml(h.snippet || "") + '</span></div>';
          div.onclick = () => switchSession(s.sessionId);
          sessionListEl.appendChild(div);
        }
      } catch {}
    }, 220);
  });
}
const btnToggle = document.getElementById("btn-toggle");
const lightbox = document.getElementById("lightbox");
const lightboxImg = document.getElementById("lightbox-img");
const selModel = document.getElementById("sel-model");
const selPrompt = document.getElementById("sel-prompt");
const selPattern = document.getElementById("sel-pattern");
const selReasoning = document.getElementById("sel-reasoning");
const btnDiff = document.getElementById("btn-diff");
const btnUndo = document.getElementById("btn-undo");
const diffModal = document.getElementById("diff-modal");
const diffPre = document.getElementById("diff-pre");
const btnDiffClose = document.getElementById("btn-diff-close");
const btnTree = document.getElementById("btn-tree");
const btnExport = document.getElementById("btn-export");
if (btnExport) {
  btnExport.onclick = async () => {
    try {
      const res = await callRpc("session.export");
      const md = (res && res.markdown) || "";
      if (!md.trim()) {
        alert("当前会话暂无可导出的对话内容。");
        return;
      }
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = (res && res.fileName) || "forkagent-session.md";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert("导出失败: " + err.message);
    }
  };
}
const treeModal = document.getElementById("tree-modal");
const treePre = document.getElementById("tree-pre");
const treeTarget = document.getElementById("tree-target");
const treeLabel = document.getElementById("tree-label");
const btnTreeClose = document.getElementById("btn-tree-close");
const btnTreeCheckout = document.getElementById("btn-tree-checkout");
const btnTreeFork = document.getElementById("btn-tree-fork");

let busy = false;
let currentUserName = "you";
let currentSessionId = "";
let pendingImages = []; // [{ mimeType, dataBase64, label, sizeBytes, dataUrl }]

function getAuthHeaders() {
  const token = new URLSearchParams(location.search).get("token") || "";
  return token ? { Authorization: "Bearer " + token } : {};
}

async function callRpc(method, params) {
  const res = await fetch("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...getAuthHeaders() },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params || {} }),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || "RPC Error");
  return data.result;
}

// ── 零依赖安全 Markdown 渲染器 ──
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderInlineMd(raw) {
  const codes = [];
  let s = escapeHtml(raw);
  s = s.replace(/\`([^\`\\n]+)\`/g, (_, c) => {
    const idx = codes.length;
    codes.push('<code class="inline-code">' + c + "</code>");
    return "\\x00C" + idx + "\\x00";
  });
  s = s.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\\*([^*\\n]+)\\*(?!\\*)/g, "$1<em>$2</em>");
  s = s.replace(/\\x00C(\\d+)\\x00/g, (_, i) => codes[Number(i)] || "");
  return s;
}

function renderMarkdown(md) {
  if (!md) return "";
  const lines = String(md).replace(/\\r\\n/g, "\\n").split("\\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 代码块 \`\`\`lang
    const fence = line.match(/^\\s*\`\`\`([a-zA-Z0-9_+-]*)/);
    if (fence) {
      const lang = fence[1] || "text";
      const codeLines = [];
      i++;
      while (i < lines.length && !/^\\s*\`\`\`\\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const rawCode = codeLines.join("\\n");
      const b64 = btoa(unescape(encodeURIComponent(rawCode)));
      out.push(
        '<div class="code-block"><div class="code-head"><span>' + escapeHtml(lang) +
        '</span><button class="btn-copy" data-copy="' + b64 + '">📋 复制</button></div><pre><code>' +
        escapeHtml(rawCode) + "</code></pre></div>"
      );
      continue;
    }

    // 表格
    if (line.includes("|") && i + 1 < lines.length && /^\\s*\\|?\\s*:?-{3,}:?\\s*(\\|\\s*:?-{3,}:?\\s*)+\\|?\\s*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(splitRow(lines[i]));
        i++;
      }
      let tbl = '<div class="table-wrap"><table><thead><tr>' +
        headers.map((h) => "<th>" + renderInlineMd(h) + "</th>").join("") +
        "</tr></thead><tbody>";
      for (const r of rows) {
        tbl += "<tr>" + headers.map((_, idx) => "<td>" + renderInlineMd(r[idx] || "") + "</td>").join("") + "</tr>";
      }
      tbl += "</tbody></table></div>";
      out.push(tbl);
      continue;
    }

    // 标题
    const h = line.match(/^(#{1,3})\\s+(.+)$/);
    if (h) {
      const lvl = h[1].length;
      out.push("<h" + lvl + ">" + renderInlineMd(h[2]) + "</h" + lvl + ">");
      i++;
      continue;
    }

    // 分隔线
    if (/^\\s*(---|\\*\\*\\*|___)\\s*$/.test(line)) {
      out.push("<hr/>");
      i++;
      continue;
    }

    // 引用块
    if (/^\\s*>\\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^\\s*>\\s?/.test(lines[i])) {
        q.push(renderInlineMd(lines[i].replace(/^\\s*>\\s?/, "")));
        i++;
      }
      out.push("<blockquote>" + q.join("<br/>") + "</blockquote>");
      continue;
    }

    // 无序列表
    if (/^\\s*[-*+]\\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
        items.push("<li>" + renderInlineMd(lines[i].replace(/^\\s*[-*+]\\s+/, "")) + "</li>");
        i++;
      }
      out.push("<ul>" + items.join("") + "</ul>");
      continue;
    }

    // 有序列表
    if (/^\\s*\\d+\\.\\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
        items.push("<li>" + renderInlineMd(lines[i].replace(/^\\s*\\d+\\.\\s+/, "")) + "</li>");
        i++;
      }
      out.push("<ol>" + items.join("") + "</ol>");
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    // 普通段落
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^\\s*\`\`\`/.test(lines[i]) &&
      !/^#{1,3}\\s+/.test(lines[i]) &&
      !/^\\s*[-*+]\\s+/.test(lines[i]) &&
      !/^\\s*\\d+\\.\\s+/.test(lines[i]) &&
      !/^\\s*>\\s?/.test(lines[i])
    ) {
      pLines.push(renderInlineMd(lines[i]));
      i++;
    }
    out.push("<p>" + pLines.join("<br/>") + "</p>");
  }
  return out.join("");
}

// 全局事件委托：代码块一键复制 + 图片点击放大
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".btn-copy");
  if (btn && btn.dataset.copy) {
    const raw = decodeURIComponent(escape(atob(btn.dataset.copy)));
    navigator.clipboard.writeText(raw).then(() => {
      const orig = btn.textContent;
      btn.textContent = "✓ 已复制";
      setTimeout(() => (btn.textContent = orig), 1200);
    });
    return;
  }
  if (e.target.tagName === "IMG" && (e.target.closest(".msg-images") || e.target.closest(".attach-chip"))) {
    lightboxImg.src = e.target.src;
    lightbox.classList.add("show");
  }
});
lightbox.onclick = () => lightbox.classList.remove("show");

// ── 图片附件处理（Cmd+V 粘贴 / 拖拽 / 选图） ──
function addImageFile(file) {
  if (!file || !file.type.startsWith("image/")) return;
  if (file.size > 10 * 1024 * 1024) {
    alert("图片不能超过 10MB");
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || "");
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return;
    pendingImages.push({
      mimeType: file.type || "image/png",
      dataBase64: dataUrl.slice(comma + 1),
      label: file.name || "paste-" + Date.now().toString(36) + ".png",
      sizeBytes: file.size,
      dataUrl,
    });
    renderAttachBar();
  };
  reader.readAsDataURL(file);
}

function renderAttachBar() {
  attachBar.innerHTML = "";
  if (pendingImages.length === 0) {
    attachBar.classList.remove("show");
    attachHint.textContent = "";
    return;
  }
  attachBar.classList.add("show");
  attachHint.textContent = "已选 " + pendingImages.length + " 张图片（点图可放大，点 × 删除）";
  pendingImages.forEach((img, idx) => {
    const chip = document.createElement("div");
    chip.className = "attach-chip";
    const el = document.createElement("img");
    el.src = img.dataUrl;
    el.title = img.label;
    const del = document.createElement("button");
    del.className = "attach-del";
    del.textContent = "×";
    del.onclick = () => {
      pendingImages.splice(idx, 1);
      renderAttachBar();
    };
    chip.append(el, del);
    attachBar.appendChild(chip);
  });
}

btnImg.onclick = () => fileInput.click();
fileInput.onchange = () => {
  for (const f of fileInput.files || []) addImageFile(f);
  fileInput.value = "";
};

// 浏览器直接 Cmd+V / Ctrl+V 粘贴截图！
input.addEventListener("paste", (e) => {
  const items = e.clipboardData?.items || [];
  let hasImg = false;
  for (const item of items) {
    if (item.type && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) {
        addImageFile(f);
        hasImg = true;
      }
    }
  }
  if (hasImg) e.preventDefault();
});

// 拖拽图片进页面
workspace.addEventListener("dragover", (e) => {
  e.preventDefault();
  workspace.classList.add("dragover");
});
workspace.addEventListener("dragleave", (e) => {
  if (e.target === workspace) workspace.classList.remove("dragover");
});
workspace.addEventListener("drop", (e) => {
  e.preventDefault();
  workspace.classList.remove("dragover");
  for (const f of e.dataTransfer?.files || []) addImageFile(f);
});

// 输入框自动增高
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = Math.min(200, Math.max(44, input.scrollHeight)) + "px";
});

// ── 会话侧边栏与聊天逻辑 ──
function formatRelTime(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return Math.floor(diffSec / 60) + "m 前";
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + "h 前";
  return Math.floor(diffSec / 86400) + "d 前";
}

function formatK(n) {
  return n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
}

function clearEmptyTip() {
  const tip = chat.querySelector(".empty-tip");
  if (tip) tip.remove();
}

function showEmptyTip() {
  chat.innerHTML = '<div class="empty-tip"><h2>✦ 新对话已就绪</h2>支持实时 Markdown 渲染、代码块一键复制、树形会话切换。<br/>可直接 <b>Cmd+V / Ctrl+V</b> 贴截图或拖拽图片进来多模态对话！</div>';
}

async function refreshInfo() {
  try {
    const res = await fetch("/api/info", { headers: getAuthHeaders() });
    if (!res.ok) return;
    const info = await res.json();
    currentSessionId = info.sessionId;
    if (![...selModel.options].some((o) => o.value === info.model)) {
      const opt = document.createElement("option");
      opt.value = info.model;
      opt.textContent = "◈ " + info.model;
      selModel.appendChild(opt);
    }
    selModel.value = info.model;
    if (![...selPrompt.options].some((o) => o.value === info.promptProfile)) {
      const opt = document.createElement("option");
      opt.value = info.promptProfile;
      opt.textContent = "🎭 " + info.promptProfile;
      selPrompt.appendChild(opt);
    }
    selPrompt.value = info.promptProfile;
    if (info.pattern && [...selPattern.options].some((o) => o.value === info.pattern)) {
      selPattern.value = info.pattern;
    }
    if (selReasoning) {
      const levels = Array.isArray(info.reasoningLevels) ? info.reasoningLevels : [];
      if (levels.length === 0) {
        selReasoning.style.display = "none";
      } else {
        const opts = ["auto", ...levels];
        const key = opts.join(",");
        if (selReasoning.dataset.levelsKey !== key) {
          selReasoning.innerHTML = "";
          for (const lvl of opts) {
            const opt = document.createElement("option");
            opt.value = lvl;
            opt.textContent = "🧠 " + lvl;
            selReasoning.appendChild(opt);
          }
          selReasoning.dataset.levelsKey = key;
        }
        selReasoning.value = opts.includes(info.reasoningEffort) ? info.reasoningEffort : "auto";
        selReasoning.style.display = "inline-block";
      }
    }
    if (info.userName) {
      currentUserName = info.userName;
    }
    const pct = Math.min(100, Math.round(info.context.ratio * 100));
    document.getElementById("meta-ctx").textContent =
      "◔ " + formatK(info.context.usedTokens) + "/" + formatK(info.context.maxTokens) + " (" + pct + "%)";
    const fill = document.getElementById("meta-ctx-fill");
    fill.style.width = pct + "%";
    fill.style.background = pct >= 75 ? "var(--red)" : pct >= 60 ? "var(--yellow)" : "var(--green)";
    const fhEl = document.getElementById("meta-fast-health");
    if (fhEl) {
      const fh = info.fastModelHealth;
      const cb = info.cerebellum;
      if (fh && fh.status === "error") {
        const cnt = fh.consecutiveFailures > 1 ? "×" + fh.consecutiveFailures : "";
        fhEl.textContent = "⚠ 小脑异常(" + (fh.shortReason || "异常") + cnt + ")";
        fhEl.title = fh.lastError || "小脑模型调用失败";
        fhEl.style.borderColor = fh.isFatal ? "var(--red)" : "var(--yellow)";
        fhEl.style.color = fh.isFatal ? "var(--red)" : "var(--yellow)";
        fhEl.style.display = "inline-flex";
      } else if (cb && cb.backpressureActive) {
        fhEl.textContent = "⏳ 小脑P3背压(待办" + (cb.pendingJobs || 0) + ")";
        fhEl.title = "规则拦截率 " + Math.round((cb.ruleHitRate || 0) * 100) + "% · 估算省 " + (cb.totalSavedTokens || 0) + " tok";
        fhEl.style.borderColor = "var(--yellow)";
        fhEl.style.color = "var(--yellow)";
        fhEl.style.display = "inline-flex";
      } else {
        fhEl.style.display = "none";
      }
    }
    refreshUsageBadge();
  } catch {}
}

async function refreshUsageBadge() {
  try {
    const u = await callRpc("usage.summary");
    const btn = document.getElementById("btn-usage");
    if (!btn || !u || !u.session) return;
    const cost = "$" + Number(u.session.estimatedCostUsd || 0).toFixed(4);
    const cacheTag = u.session.cacheHitRate > 0 ? " · 缓存" + u.session.cacheHitRate + "%" : "";
    btn.textContent = "📊 " + cost + cacheTag;
  } catch {}
}

async function loadSelectors() {
  try {
    const [mRes, pRes, patRes] = await Promise.all([
      callRpc("agent.models"),
      callRpc("agent.prompts"),
      callRpc("agent.patterns"),
    ]);
    const models = mRes.models || [];
    selModel.innerHTML = "";
    const modelIds = models.map((m) => m.id);
    if (mRes.currentModel && !modelIds.includes(mRes.currentModel)) {
      modelIds.unshift(mRes.currentModel);
    }
    for (const id of modelIds) {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = "◈ " + id;
      selModel.appendChild(opt);
    }
    if (mRes.currentModel) selModel.value = mRes.currentModel;

    const prompts = pRes.prompts || [];
    selPrompt.innerHTML = "";
    for (const p of prompts) {
      const opt = document.createElement("option");
      opt.value = p.name;
      opt.textContent = "🎭 " + p.name;
      selPrompt.appendChild(opt);
    }
    if (pRes.currentPrompt) selPrompt.value = pRes.currentPrompt;

    const pats = (patRes && patRes.patterns) || [];
    selPattern.innerHTML = "";
    for (const pat of pats) {
      const opt = document.createElement("option");
      opt.value = pat.name;
      opt.textContent = (pat.icon || "⚡") + " " + pat.label;
      opt.title = pat.description || "";
      selPattern.appendChild(opt);
    }
    if (patRes && patRes.currentPattern) selPattern.value = patRes.currentPattern;
  } catch {}
}

async function refreshSessions() {
  try {
    const res = await fetch("/api/sessions", { headers: getAuthHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    currentSessionId = data.currentSessionId || currentSessionId;
    const sessions = data.sessions || [];
    sessionListEl.innerHTML = "";
    if (sessions.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "color: var(--muted); font-size: 12px; padding: 14px; text-align: center;";
      empty.textContent = "暂无历史对话";
      sessionListEl.appendChild(empty);
      return;
    }
    for (const s of sessions) {
      const item = document.createElement("div");
      item.className = "session-item" + (s.sessionId === currentSessionId ? " active" : "");
      const title = document.createElement("div");
      title.className = "session-title";
      title.textContent = s.title || s.sessionId;
      const meta = document.createElement("div");
      meta.className = "session-meta";
      meta.innerHTML = "<span>" + s.nodeCount + " 节点</span><span>" + formatRelTime(s.updatedAt) + "</span>";
      item.append(title, meta);
      item.onclick = () => switchSession(s.sessionId);
      sessionListEl.appendChild(item);
    }
  } catch {}
}

function appendUser(text, imgs) {
  clearEmptyTip();
  const div = document.createElement("div");
  div.className = "msg user";
  const head = document.createElement("div");
  head.style.cssText = "font-size:11px;opacity:0.75;margin-bottom:4px;cursor:pointer;";
  head.title = "点击修改显示称呼（全局同步 CLI 与所有会话）";
  head.textContent = "❯ " + currentUserName;
  head.onclick = async () => {
    const next = prompt("修改你的显示称呼（留空或填 reset 恢复默认 you）：", currentUserName);
    if (next === null) return;
    await callRpc("agent.setUserName", { userName: next.trim() || "reset" });
    await refreshInfo();
    const s = await callRpc("session.get");
    renderMessageHistory(s.messages);
  };
  div.appendChild(head);
  if (text) {
    const t = document.createElement("div");
    t.textContent = text;
    div.appendChild(t);
  }
  if (imgs && imgs.length > 0) {
    const wrap = document.createElement("div");
    wrap.className = "msg-images";
    for (const img of imgs) {
      const el = document.createElement("img");
      if (img.dataUrl) {
        el.src = img.dataUrl;
      } else if (img.dataBase64) {
        el.src = "data:" + img.mimeType + ";base64," + img.dataBase64;
      } else if (img.filePath) {
        const fname = img.filePath.split(/[\\\\/]/).pop();
        const tk = new URLSearchParams(location.search).get("token") || "";
        el.src = "/api/attachments/" + encodeURIComponent(fname) + (tk ? "?token=" + encodeURIComponent(tk) : "");
      }
      el.alt = img.label || "image";
      wrap.appendChild(el);
    }
    div.appendChild(wrap);
  }
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function createAssistantBox() {
  clearEmptyTip();
  const box = document.createElement("div");
  box.className = "msg assistant";
  const thinking = document.createElement("details");
  thinking.className = "thinking";
  thinking.open = true;
  thinking.style.display = "none";
  const sum = document.createElement("summary");
  sum.textContent = "🧠 思考过程";
  const thinkingBody = document.createElement("div");
  thinkingBody.className = "thinking-body";
  thinking.append(sum, thinkingBody);

  const tools = document.createElement("div");
  const body = document.createElement("div");
  body.className = "md-body";
  box.append(thinking, tools, body);
  chat.appendChild(box);
  chat.scrollTop = chat.scrollHeight;
  return { box, thinking, thinkingBody, tools, body, rawMd: "" };
}

function renderMessageHistory(messages) {
  chat.innerHTML = "";
  if (!messages || messages.length === 0) {
    showEmptyTip();
    return;
  }
  let currentAssistantBox = null;
  for (const m of messages) {
    if (m.role === "user") {
      currentAssistantBox = null;
      appendUser(m.content || "", m.images || []);
    } else if (m.role === "assistant") {
      currentAssistantBox = createAssistantBox();
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          const card = document.createElement("div");
          card.className = "tool-card";
          card.dataset.id = tc.id;
          card.textContent = "⚙ [" + tc.name + "] " + (tc.arguments || "").slice(0, 140);
          currentAssistantBox.tools.appendChild(card);
        }
      }
      if (m.content) {
        currentAssistantBox.rawMd = m.content;
        currentAssistantBox.body.innerHTML = renderMarkdown(m.content);
      }
    } else if (m.role === "tool" && currentAssistantBox) {
      const card = currentAssistantBox.tools.querySelector('[data-id="' + m.toolCallId + '"]');
      if (card) {
        const span = document.createElement("span");
        span.className = "ok";
        span.textContent = " ✓ " + (m.content || "").replace(/\\s+/g, " ").slice(0, 80);
        card.appendChild(span);
      }
    }
  }
  chat.scrollTop = chat.scrollHeight;
}

async function switchSession(sessionId) {
  if (busy) return;
  try {
    const res = await callRpc("session.switch", { sessionId });
    currentSessionId = res.sessionId;
    renderMessageHistory(res.messages);
    await refreshInfo();
    await refreshSessions();
  } catch (err) {
    alert("切换会话失败: " + err.message);
  }
}

async function sendMessage() {
  const prompt = input.value.trim();
  if ((!prompt && pendingImages.length === 0) || busy) return;
  busy = true;
  const imagesToSend = pendingImages.map(({ mimeType, dataBase64, label, sizeBytes }) => ({
    mimeType, dataBase64, label, sizeBytes,
  }));
  const previewImgs = [...pendingImages];
  input.value = "";
  input.style.height = "44px";
  pendingImages = [];
  renderAttachBar();

  btnSend.style.display = "none";
  btnStop.style.display = "inline-block";

  appendUser(prompt, previewImgs);
  const ui = createAssistantBox();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getAuthHeaders() },
      body: JSON.stringify({
        prompt: prompt || "请分析这些图片",
        images: imagesToSend.length > 0 ? imagesToSend : undefined,
        sessionId: currentSessionId || undefined,
      }),
    });
    if (!res.ok || !res.body) {
      ui.body.textContent = "请求失败: " + res.status + " " + (await res.text());
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let eventName = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;
          const payload = JSON.parse(dataStr);
          if (eventName === "agent_event") {
            if (payload.type === "pattern_phase") {
              const card = document.createElement("div");
              card.className = "tool-card";
              card.textContent = "▸ [" + payload.pattern + "] " + payload.phase + (payload.detail ? " — " + payload.detail : "");
              ui.tools.appendChild(card);
            } else if (payload.type === "reasoning_delta") {
              ui.thinking.style.display = "block";
              ui.thinkingBody.textContent += payload.text;
            } else if (payload.type === "text_delta") {
              if (ui.thinking.style.display === "block" && ui.rawMd === "") {
                ui.thinking.open = false;
              }
              ui.rawMd += payload.text;
              ui.body.innerHTML = renderMarkdown(ui.rawMd);
            } else if (payload.type === "tool_call_start") {
              const card = document.createElement("div");
              card.className = "tool-card";
              card.dataset.id = payload.call.id;
              card.textContent = "⚙ [" + payload.call.name + "] " + (payload.call.arguments || "").slice(0, 140);
              ui.tools.appendChild(card);
            } else if (payload.type === "tool_call_end") {
              const card = ui.tools.querySelector('[data-id="' + payload.call.id + '"]');
              if (card) {
                const span = document.createElement("span");
                span.className = payload.result.isError ? "err" : "ok";
                span.textContent = (payload.result.isError ? " ✗ " : " ✓ ") + "(" + payload.durationMs + "ms)";
                card.appendChild(span);
              }
            }
          } else if (eventName === "error") {
            let errBlock = "\\n\\n> **错误**: " + payload.message;
            if (payload.diagnosis && payload.diagnosis.rootCause) {
              const tag = payload.diagnosis.analyzedBy === "fast-model" ? "🧠 小脑根因分析" : "⚡ 快速根因诊断";
              errBlock += "\\n> **" + tag + "**: " + payload.diagnosis.rootCause;
              if (Array.isArray(payload.diagnosis.suggestions) && payload.diagnosis.suggestions.length > 0) {
                errBlock += "\\n> 建议: " + payload.diagnosis.suggestions.join("；");
              }
            }
            ui.rawMd += errBlock;
            ui.body.innerHTML = renderMarkdown(ui.rawMd);
          }
          chat.scrollTop = chat.scrollHeight;
        }
      }
    }
  } catch (err) {
    ui.rawMd += "\\n\\n> **连接中断**: " + String(err);
    ui.body.innerHTML = renderMarkdown(ui.rawMd);
  } finally {
    busy = false;
    btnSend.style.display = "inline-block";
    btnStop.style.display = "none";
    await refreshInfo();
    await refreshSessions();
  }
}

btnSend.onclick = sendMessage;
btnStop.onclick = async () => {
  await fetch("/api/abort", { method: "POST", headers: getAuthHeaders() });
};
btnNew.onclick = async () => {
  if (busy) return;
  const res = await callRpc("session.create");
  currentSessionId = res.sessionId;
  showEmptyTip();
  await refreshInfo();
  await refreshSessions();
};
btnRefresh.onclick = refreshSessions;
btnToggle.onclick = () => sidebar.classList.toggle("collapsed");
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

selModel.onchange = async () => {
  if (busy) return;
  await callRpc("agent.setModel", { model: selModel.value });
  await refreshInfo();
};
selPrompt.onchange = async () => {
  if (busy) return;
  await callRpc("agent.setPrompt", { prompt: selPrompt.value });
  await refreshInfo();
};
selPattern.onchange = async () => {
  if (busy) return;
  await callRpc("agent.setPattern", { pattern: selPattern.value });
  await refreshInfo();
};
if (selReasoning) {
  selReasoning.onchange = async () => {
    if (busy) return;
    await callRpc("agent.setReasoning", { level: selReasoning.value, scope: "session" });
    await refreshInfo();
  };
}

btnDiff.onclick = async () => {
  diffModal.classList.add("show");
  diffPre.textContent = "加载中...";
  try {
    const res = await callRpc("snapshot.diff");
    diffPre.textContent = res.totalFiles > 0 ? res.patch || ("共变更 " + res.totalFiles + " 个文件") : "(当前无工作区文件差异)";
  } catch (err) {
    diffPre.textContent = "加载失败: " + err.message;
  }
};
btnDiffClose.onclick = () => diffModal.classList.remove("show");
diffModal.onclick = (e) => {
  if (e.target === diffModal) diffModal.classList.remove("show");
};
const toastStack = document.getElementById("toast-stack");
function showToast(message, tone = "info") {
  if (!toastStack) return;
  const el = document.createElement("div");
  el.className = "toast-item " + tone;
  el.textContent = message;
  toastStack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

const btnTheme = document.getElementById("btn-theme");
function applyWebTheme(theme) {
  const isLight = theme === "light";
  document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
  if (btnTheme) btnTheme.textContent = isLight ? "☾" : "☀";
  try { localStorage.setItem("forkagent-web-theme", isLight ? "light" : "dark"); } catch {}
}
applyWebTheme((() => {
  try { return localStorage.getItem("forkagent-web-theme") || "dark"; } catch { return "dark"; }
})());
if (btnTheme) {
  btnTheme.onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme");
    applyWebTheme(cur === "light" ? "dark" : "light");
  };
}

document.addEventListener("click", (e) => {
  const chip = e.target && e.target.closest ? e.target.closest(".quick-chip") : null;
  if (!chip) return;
  const promptText = chip.getAttribute("data-prompt");
  if (promptText && input) {
    input.value = promptText;
    input.focus();
    input.dispatchEvent(new Event("input"));
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  for (const id of ["lightbox", "tree-modal", "diff-modal", "usage-modal"]) {
    const node = document.getElementById(id);
    if (node && node.classList.contains("show")) node.classList.remove("show");
  }
});

btnUndo.onclick = async () => {
  if (busy) return;
  try {
    const res = await callRpc("snapshot.undo", { steps: 1 });
    if (!res.target || res.applied === 0) {
      showToast("当前没有可回滚的工作区快照。", "warn");
    } else {
      const r = res.result || {};
      showToast("已回滚到快照 " + res.target.id + "（恢复 " + (r.restored || 0) + " 个文件，删除 " + (r.deleted || 0) + " 个新增文件）", "success");
    }
  } catch (err) {
    showToast("Undo 失败: " + err.message, "error");
  }
};

async function openTreeModal() {
  treeModal.classList.add("show");
  try {
    const res = await callRpc("session.tree");
    treePre.textContent = res.ascii || "(当前为空会话)";
  } catch (err) {
    treePre.textContent = "加载失败: " + err.message;
  }
}
btnTree.onclick = openTreeModal;
btnTreeClose.onclick = () => treeModal.classList.remove("show");
treeModal.onclick = (e) => {
  if (e.target === treeModal) treeModal.classList.remove("show");
};
btnTreeCheckout.onclick = async () => {
  const target = treeTarget.value.trim();
  if (!target || busy) return;
  try {
    await callRpc("session.checkout", { target });
    const s = await callRpc("session.get");
    renderMessageHistory(s.messages);
    await refreshInfo();
    await openTreeModal();
    showToast("已切换至节点 " + target, "success");
  } catch (err) {
    showToast("Checkout 失败: " + err.message, "error");
  }
};
btnTreeFork.onclick = async () => {
  if (busy) return;
  try {
    const res = await callRpc("session.fork", {
      target: treeTarget.value.trim() || undefined,
      label: treeLabel.value.trim() || undefined,
    });
    renderMessageHistory(res.messages);
    await refreshInfo();
    await openTreeModal();
    showToast("已创建新分支", "success");
  } catch (err) {
    showToast("Fork 失败: " + err.message, "error");
  }
};

const btnUsage = document.getElementById("btn-usage");
const usageModal = document.getElementById("usage-modal");
const usagePre = document.getElementById("usage-pre");
const btnUsageClose = document.getElementById("btn-usage-close");
btnUsage.onclick = async () => {
  usageModal.classList.add("show");
  usagePre.textContent = "加载中...";
  try {
    const u = await callRpc("usage.summary");
    const s = u.session || {};
    const d = u.daily || {};
    const b = u.budget || {};
    const lines = [
      "大脑模型:       " + u.model + " (小脑: " + u.fastModel + " · 路由: " + u.routingMode + ")",
      "本会话轮次:     " + (s.turns || 0) + " 轮 (fast=" + (s.fastTurns || 0) + " slow=" + (s.slowTurns || 0) + " 升档=" + (s.escalatedTurns || 0) + " 降级=" + (s.degradedTurns || 0) + ")",
      "Token 统计:     输入 " + (s.totalPromptTokens || 0).toLocaleString() + " / 输出 " + (s.totalCompletionTokens || 0).toLocaleString(),
      "Prompt 缓存:    命中 " + (s.totalCachedInputTokens || 0).toLocaleString() + " tokens (" + (s.cacheHitRate || 0) + "% · 已省 $" + Number(s.cacheSavedUsd || 0).toFixed(4) + ")",
      "本会话估算费用: $" + Number(s.estimatedCostUsd || 0).toFixed(4),
      "TTFT 延迟:      avg=" + (s.avgTtftMs || 0) + "ms | P50=" + (s.p50TtftMs || 0) + "ms | P95=" + (s.p95TtftMs || 0) + "ms",
      "瓶颈剖析:       " + (u.bottleneckReport || "-"),
      "",
      "今日累计 (" + (d.date || "-") + "): " + (d.turns || 0) + " 轮 | $" + Number(d.estimatedCostUsd || 0).toFixed(4) + (b.dailyLimitUsd > 0 ? " / 限额 $" + Number(b.dailyLimitUsd).toFixed(2) + " (" + b.status + ")" : ""),
    ];
    usagePre.textContent = lines.join("\n");
  } catch (err) {
    usagePre.textContent = "加载失败: " + err.message;
  }
};
btnUsageClose.onclick = () => usageModal.classList.remove("show");
usageModal.onclick = (e) => {
  if (e.target === usageModal) usageModal.classList.remove("show");
};

(async () => {
  await refreshInfo();
  await loadSelectors();
  await refreshSessions();
})();
</script>
</body>
</html>`;
