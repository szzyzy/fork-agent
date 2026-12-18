export const WEB_UI_SCRIPT_APP = `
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
              let card = ui.tools.querySelector('[data-id="' + payload.call.id + '"]');
              if (!card) {
                card = document.createElement("div");
                card.className = "tool-card";
                card.dataset.id = payload.call.id;
                ui.tools.appendChild(card);
              }
              card.textContent = "⚙ [" + payload.call.name + "] " + (payload.call.arguments || "").slice(0, 140);
            } else if (payload.type === "tool_progress") {
              let card = payload.callId ? ui.tools.querySelector('[data-id="' + payload.callId + '"]') : null;
              if (!card && payload.callId) {
                card = document.createElement("div");
                card.className = "tool-card";
                card.dataset.id = payload.callId;
                card.textContent = "⚙ [" + (payload.toolName || "tool") + "] 生成参数中…";
                ui.tools.appendChild(card);
              }
              if (card) {
                let prog = card.querySelector(".tool-prog");
                if (!prog) {
                  prog = document.createElement("span");
                  prog.className = "tool-prog";
                  prog.style.opacity = "0.75";
                  card.appendChild(prog);
                }
                const sec = ((payload.elapsedMs || 0) / 1000).toFixed(1);
                const tail = payload.lastLine ? " · " + String(payload.lastLine).slice(0, 60) : "";
                prog.textContent = " ⏳ " + sec + "s" + tail;
                if (Array.isArray(payload.lanes) && payload.lanes.length > 0) {
                  let laneBox = card.querySelector(".tool-lanes");
                  if (!laneBox) {
                    laneBox = document.createElement("div");
                    laneBox.className = "tool-lanes";
                    laneBox.style.cssText = "margin-top:4px;padding-left:10px;font-size:12px;opacity:0.9;white-space:pre-line;";
                    card.appendChild(laneBox);
                  }
                  const icons = { pending: "○", running: "◐", done: "✓", failed: "✗" };
                  laneBox.textContent = payload.lanes.map((l) => {
                    const st = icons[l.status] || "·";
                    const sp = l.step ? " S" + l.step + (l.maxSteps ? "/" + l.maxSteps : "") : "";
                    const tl = l.tool ? " · " + l.tool : "";
                    const wt = l.worktreeBranch ? " [wt:" + l.worktreeBranch + "]" : "";
                    const dt = l.detail ? " — " + String(l.detail).slice(0, 56) : "";
                    return st + " " + l.label + sp + tl + wt + dt;
                  }).join("\\n");
                }
              }
            } else if (payload.type === "escalation") {
              const card = document.createElement("div");
              card.className = "tool-card";
              card.textContent = "⚠ [策略升级] " + (payload.message || payload.toolName || "").slice(0, 140);
              ui.tools.appendChild(card);
            } else if (payload.type === "tool_retry") {
              const card = document.createElement("div");
              card.className = "tool-card";
              card.textContent = "↻ [工具重试] " + payload.toolName + " (" + payload.errorClass + ") 第 " + payload.attempt + "/" + payload.maxRetries + " 次";
              ui.tools.appendChild(card);
            } else if (payload.type === "bg_task_done" && payload.item) {
              const card = document.createElement("div");
              card.className = "tool-card";
              const ok = payload.item.status === "done";
              card.textContent = "🔔 [后台完成 " + (ok ? "✓" : "✗") + "] " + payload.item.kind + ":" + payload.item.id + " — " + (payload.item.label || "");
              ui.tools.appendChild(card);
            } else if (payload.type === "tool_call_end") {
              const card = ui.tools.querySelector('[data-id="' + payload.call.id + '"]');
              if (card) {
                const prog = card.querySelector(".tool-prog");
                if (prog) prog.remove();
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
    usagePre.textContent = lines.join("\\n");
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
`;
