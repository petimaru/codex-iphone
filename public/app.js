const $ = (selector) => document.querySelector(selector);

const els = {
  connectionStatus: $("#connectionStatus"),
  runnerLabel: $("#runnerLabel"),
  instruction: $("#instruction"),
  sendTask: $("#sendTask"),
  startAppServer: $("#startAppServer"),
  runnerApp: $("#runnerApp"),
  runnerCli: $("#runnerCli"),
  githubRemote: $("#githubRemote"),
  commitMessage: $("#commitMessage"),
  saveGit: $("#saveGit"),
  gameUrl: $("#gameUrl"),
  saveSettings: $("#saveSettings"),
  playLink: $("#playLink"),
  approvals: $("#approvals"),
  approvalCount: $("#approvalCount"),
  messages: $("#messages"),
  messageCount: $("#messageCount"),
  chatForm: $("#chatForm"),
  chatInput: $("#chatInput"),
  sendChat: $("#sendChat"),
  lanUrls: $("#lanUrls"),
  logs: $("#logs"),
  logCount: $("#logCount")
};

let currentState = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `Request failed: ${response.status}`);
  }
  return data;
}

function render(state) {
  currentState = state;
  els.connectionStatus.textContent = state.appServer.connected
    ? "App Server接続中"
    : "Web接続中";
  els.connectionStatus.classList.toggle("connected", true);
  els.runnerLabel.textContent = state.activeRunner === "cli" ? "CLI保険案" : "App Server本命";
  els.runnerApp.classList.toggle("selected", state.activeRunner === "app-server");
  els.runnerCli.classList.toggle("selected", state.activeRunner === "cli");

  els.githubRemote.value = state.settings.githubRemote || els.githubRemote.value || "";
  els.gameUrl.value = state.settings.gameUrl || els.gameUrl.value || "";
  els.playLink.href = els.gameUrl.value || "#";

  els.lanUrls.innerHTML = state.lanUrls.map((url) => `<code>${escapeHtml(url)}</code>`).join("");
  renderMessages(state.messages || []);
  renderApprovals(state.pendingApprovals);
  renderLogs(state.logs);
}

function renderMessages(messages) {
  els.messageCount.textContent = `${messages.length}件`;
  if (!messages.length) {
    els.messages.className = "messages empty";
    els.messages.textContent = "まだ会話はありません。";
    return;
  }
  els.messages.className = "messages";
  els.messages.innerHTML = messages
    .map((message) => {
      const time = new Date(message.updatedAt || message.createdAt).toLocaleTimeString("ja-JP", { hour12: false });
      const label = message.role === "user" ? "あなた" : "Codex";
      const streaming = message.status === "streaming" ? `<span class="typing">入力中</span>` : "";
      return `
        <article class="message ${message.role}">
          <div class="message-meta">
            <span>${label}</span>
            <time>${time}</time>
            ${streaming}
          </div>
          <div class="message-bubble">${formatMessage(message.content)}</div>
        </article>
      `;
    })
    .join("");
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderApprovals(approvals) {
  els.approvalCount.textContent = `${approvals.length}件`;
  if (!approvals.length) {
    els.approvals.className = "empty";
    els.approvals.textContent = "今は承認待ちはありません。";
    return;
  }
  els.approvals.className = "";
  els.approvals.innerHTML = approvals
    .map(
      (approval) => `
        <article class="approval-card">
          <h3>${escapeHtml(approval.method)}</h3>
          <pre>${escapeHtml(JSON.stringify(approval.params, null, 2))}</pre>
          <div class="approval-actions">
            <button class="primary" data-approval="${approval.id}" data-decision="accept">承認</button>
            <button class="danger" data-approval="${approval.id}" data-decision="cancel">却下</button>
          </div>
        </article>
      `
    )
    .join("");
}

function renderLogs(logs) {
  els.logCount.textContent = `${logs.length}行`;
  els.logs.innerHTML = logs
    .map((entry) => {
      const time = new Date(entry.time).toLocaleTimeString("ja-JP", { hour12: false });
      const cls = entry.level === "error" ? "log-error" : entry.level === "warn" ? "log-warn" : "";
      return `<span class="${cls}">[${time}] ${escapeHtml(entry.source)}: ${escapeHtml(entry.message.trim())}</span>`;
    })
    .join("\n");
  els.logs.scrollTop = els.logs.scrollHeight;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatMessage(value) {
  return escapeHtml(value || "").replace(/\n/g, "<br>");
}

async function refresh() {
  const data = await api("/api/state");
  render(data.state);
}

async function saveSettings() {
  const data = await api("/api/settings", {
    method: "POST",
    body: JSON.stringify({
      gameUrl: els.gameUrl.value.trim(),
      githubRemote: els.githubRemote.value.trim()
    })
  });
  render(data.state);
}

els.sendTask.addEventListener("click", async () => {
  const instruction = els.instruction.value.trim();
  if (!instruction) {
    alert("まずCodexへの指示を書いてください。");
    return;
  }
  els.sendTask.disabled = true;
  try {
    const data = await api("/api/task", {
      method: "POST",
      body: JSON.stringify({ instruction, runner: currentState?.activeRunner })
    });
    render(data.state);
  } catch (error) {
    alert(error.message);
  } finally {
    els.sendTask.disabled = false;
  }
});

async function sendInstruction(instruction, button) {
  if (!instruction) {
    alert("Codexへのメッセージを書いてください。");
    return null;
  }
  button.disabled = true;
  try {
    const data = await api("/api/task", {
      method: "POST",
      body: JSON.stringify({ instruction, runner: currentState?.activeRunner })
    });
    render(data.state);
    return data;
  } catch (error) {
    alert(error.message);
    return null;
  } finally {
    button.disabled = false;
  }
}

els.chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const instruction = els.chatInput.value.trim();
  const data = await sendInstruction(instruction, els.sendChat);
  if (data) {
    els.chatInput.value = "";
    els.chatInput.style.height = "";
  }
});

els.chatInput.addEventListener("input", () => {
  els.chatInput.style.height = "auto";
  els.chatInput.style.height = `${Math.min(140, els.chatInput.scrollHeight)}px`;
});

els.chatInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    els.chatForm.requestSubmit();
  }
});

els.startAppServer.addEventListener("click", async () => {
  els.startAppServer.disabled = true;
  try {
    const data = await api("/api/app-server/start", { method: "POST", body: "{}" });
    render(data.state);
  } catch (error) {
    alert(error.message);
  } finally {
    els.startAppServer.disabled = false;
  }
});

els.runnerApp.addEventListener("click", () => setRunner("app-server"));
els.runnerCli.addEventListener("click", () => setRunner("cli"));

async function setRunner(runner) {
  const data = await api("/api/runner", {
    method: "POST",
    body: JSON.stringify({ runner })
  });
  render(data.state);
}

els.saveSettings.addEventListener("click", async () => {
  try {
    await saveSettings();
  } catch (error) {
    alert(error.message);
  }
});

els.gameUrl.addEventListener("input", () => {
  els.playLink.href = els.gameUrl.value.trim() || "#";
});

els.saveGit.addEventListener("click", async () => {
  const remote = els.githubRemote.value.trim();
  const message = els.commitMessage.value.trim();
  const ok = confirm(
    remote
      ? `GitHubへ保存します。\n\nremote:\n${remote}\n\n実行してよいですか？`
      : "ローカルcommitのみ実行します。GitHubへpushするにはremote URLを入力してください。\n\n実行してよいですか？"
  );
  if (!ok) return;
  els.saveGit.disabled = true;
  try {
    await saveSettings();
    const data = await api("/api/git/save", {
      method: "POST",
      body: JSON.stringify({ remote, message })
    });
    render(data.state);
  } catch (error) {
    alert(error.message);
  } finally {
    els.saveGit.disabled = false;
  }
});

els.approvals.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-approval]");
  if (!button) return;
  const action = button.dataset.decision === "accept" ? "承認" : "却下";
  if (!confirm(`${action}します。よろしいですか？`)) return;
  try {
    const data = await api("/api/approval", {
      method: "POST",
      body: JSON.stringify({
        id: button.dataset.approval,
        decision: button.dataset.decision
      })
    });
    render(data.state);
  } catch (error) {
    alert(error.message);
  }
});

const events = new EventSource("/events");
events.addEventListener("message", (event) => {
  const payload = JSON.parse(event.data);
  if (payload.type === "state") render(payload.state);
  if (payload.type === "message") {
    refresh().catch(() => {});
  }
  if (payload.type === "log") refresh().catch(() => {});
});
events.addEventListener("error", () => {
  els.connectionStatus.textContent = "再接続中";
  els.connectionStatus.classList.remove("connected");
});

refresh().catch((error) => {
  els.connectionStatus.textContent = "接続失敗";
  alert(error.message);
});
