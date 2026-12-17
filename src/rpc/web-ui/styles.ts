export const WEB_UI_STYLES = `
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
`;
