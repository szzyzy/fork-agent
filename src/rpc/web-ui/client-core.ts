export const WEB_UI_SCRIPT_CORE = `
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

`;
