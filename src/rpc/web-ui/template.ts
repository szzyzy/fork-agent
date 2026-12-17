export const WEB_UI_BODY = `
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

`;
