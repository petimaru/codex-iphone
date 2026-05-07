import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { readFile } from "node:fs/promises";

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 4173);
const APP_SERVER_PORT = Number(process.env.CODEX_APP_SERVER_PORT || 48888);
const ROOT = resolve(".");
const PUBLIC_DIR = join(ROOT, "public");
const CODEX_BIN = process.env.CODEX_BIN || "/Applications/Codex.app/Contents/Resources/codex";

const state = {
  startedAt: new Date().toISOString(),
  activeRunner: "app-server",
  logs: [],
  messages: [],
  tasks: [],
  pendingApprovals: [],
  settings: {
    projectDir: ROOT,
    gameUrl: "",
    githubRemote: ""
  },
  cli: {
    running: false
  },
  appServer: {
    process: null,
    ws: null,
    connected: false,
    initialized: false,
    threadId: null,
    nextId: 1,
    pending: new Map(),
    starting: false,
    activeMessageByTurn: new Map()
  }
};

const clients = new Set();

function addLog(source, message, level = "info") {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    time: new Date().toISOString(),
    source,
    level,
    message: String(message)
  };
  state.logs.push(entry);
  if (state.logs.length > 600) state.logs.splice(0, state.logs.length - 600);
  broadcast({ type: "log", entry });
  return entry;
}

function addMessage(role, content, taskId = null) {
  const message = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    role,
    content,
    taskId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: role === "assistant" ? "streaming" : "sent"
  };
  state.messages.push(message);
  if (state.messages.length > 80) state.messages.splice(0, state.messages.length - 80);
  broadcast({ type: "state", state: publicState() });
  return message;
}

function appendAssistantMessage(turnId, delta) {
  if (!delta) return;
  let messageId = state.appServer.activeMessageByTurn.get(turnId);
  let message = state.messages.find((item) => item.id === messageId);
  if (!message) {
    message = addMessage("assistant", "");
    state.appServer.activeMessageByTurn.set(turnId, message.id);
  }
  message.content += delta;
  message.updatedAt = new Date().toISOString();
  message.status = "streaming";
  broadcast({ type: "message", message });
}

function completeAssistantMessage(turnId, status = "completed") {
  const messageId = state.appServer.activeMessageByTurn.get(turnId);
  const message = state.messages.find((item) => item.id === messageId);
  if (message) {
    message.status = status;
    message.updatedAt = new Date().toISOString();
  }
  state.appServer.activeMessageByTurn.delete(turnId);
  broadcast({ type: "state", state: publicState() });
}

function broadcast(payload) {
  const body = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of clients) client.write(body);
}

function publicState() {
  return {
    startedAt: state.startedAt,
    activeRunner: state.activeRunner,
    lanUrls: getLanUrls(),
    logs: state.logs.slice(-160),
    messages: state.messages.slice(-80),
    tasks: state.tasks.slice(-20),
    pendingApprovals: state.pendingApprovals,
    settings: state.settings,
    cli: state.cli,
    appServer: {
      connected: state.appServer.connected,
      initialized: state.appServer.initialized,
      threadId: state.appServer.threadId,
      starting: state.appServer.starting,
      port: APP_SERVER_PORT
    }
  };
}

function getLanUrls() {
  const urls = [`http://localhost:${PORT}`];
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  return urls;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function rejectIfNotLocal(req, res) {
  const remote = req.socket.remoteAddress || "";
  const local =
    remote === "::1" ||
    remote === "127.0.0.1" ||
    remote.startsWith("::ffff:192.168.") ||
    remote.startsWith("::ffff:10.") ||
    /^::ffff:172\.(1[6-9]|2\d|3[0-1])\./.test(remote) ||
    remote.startsWith("192.168.") ||
    remote.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(remote);
  if (local) return false;
  sendJson(res, 403, {
    ok: false,
    error: "フェーズ1は自宅ローカルネットワーク専用です。外部ネットワークからの接続は拒否しました。"
  });
  return true;
}

function runCommand(label, command, args, options = {}) {
  addLog(label, `$ ${command} ${args.join(" ")}`);
  let stdout = "";
  let stderr = "";
  const child = spawn(command, args, {
    cwd: options.cwd || ROOT,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
    addLog(label, chunk.toString(), "stdout");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    addLog(label, chunk.toString(), "stderr");
  });

  return new Promise((resolveCommand) => {
    child.on("error", (error) => {
      addLog(label, error.message, "error");
      resolveCommand({ ok: false, code: -1, error: error.message });
    });
    child.on("close", (code) => {
      addLog(label, `終了コード: ${code}`, code === 0 ? "info" : "error");
      resolveCommand({ ok: code === 0, code, stdout, stderr });
    });
  });
}

async function runCliTask(instruction) {
  if (state.cli.running) throw new Error("CLI runner is already running.");
  state.cli.running = true;
  const task = {
    id: `task-${Date.now()}`,
    runner: "cli",
    instruction,
    status: "running",
    startedAt: new Date().toISOString()
  };
  state.tasks.push(task);
  addMessage("user", instruction, task.id);
  broadcast({ type: "state", state: publicState() });

  const args = [
    "exec",
    "--cd",
    state.settings.projectDir,
    "--sandbox",
    "workspace-write",
    "--ask-for-approval",
    "never",
    instruction
  ];

  const result = await runCommand("codex-cli", CODEX_BIN, args, { cwd: state.settings.projectDir });
  addMessage("assistant", (result.stdout || result.stderr || "CLI実行が完了しました。").trim(), task.id).status =
    result.ok ? "completed" : "failed";
  task.status = result.ok ? "completed" : "failed";
  task.finishedAt = new Date().toISOString();
  state.cli.running = false;
  broadcast({ type: "state", state: publicState() });
  return task;
}

function jsonRpc(method, params) {
  const app = state.appServer;
  if (!app.ws || app.ws.readyState !== WebSocket.OPEN) {
    throw new Error("Codex App Server is not connected.");
  }
  const id = app.nextId++;
  app.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return new Promise((resolveRpc, rejectRpc) => {
    app.pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
    setTimeout(() => {
      if (!app.pending.has(id)) return;
      app.pending.delete(id);
      rejectRpc(new Error(`${method} timed out`));
    }, 120000);
  });
}

async function ensureAppServer() {
  const app = state.appServer;
  if (app.connected && app.initialized) return;
  if (!app.process && !app.starting) {
    app.starting = true;
    addLog("app-server", `Codex App Serverを起動します: ws://127.0.0.1:${APP_SERVER_PORT}`);
    app.process = spawn(CODEX_BIN, ["app-server", "--listen", `ws://127.0.0.1:${APP_SERVER_PORT}`], {
      cwd: ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    app.process.stdout.on("data", (chunk) => addLog("app-server", chunk.toString(), "stdout"));
    app.process.stderr.on("data", (chunk) => addLog("app-server", chunk.toString(), "stderr"));
    app.process.on("close", (code) => {
      addLog("app-server", `Codex App Serverが終了しました: ${code}`, code === 0 ? "info" : "error");
      app.process = null;
      app.ws = null;
      app.connected = false;
      app.initialized = false;
      broadcast({ type: "state", state: publicState() });
    });
    await new Promise((resolveStart) => setTimeout(resolveStart, 900));
    app.starting = false;
  }

  if (!app.connected) {
    await connectAppServer();
  }
  if (!app.initialized) {
    const response = await jsonRpc("initialize", {
      clientInfo: {
        name: "codex-iphone-remote",
        title: "Codex Remote Development Web App",
        version: "0.1.0"
      },
      capabilities: {
        experimentalApi: true
      }
    });
    app.initialized = true;
    addLog("app-server", `initialize完了: ${response.userAgent || "Codex"}`);
  }
}

function connectAppServer() {
  const app = state.appServer;
  return new Promise((resolveConnect, rejectConnect) => {
    const ws = new WebSocket(`ws://127.0.0.1:${APP_SERVER_PORT}`);
    const timer = setTimeout(() => rejectConnect(new Error("App Server connection timed out")), 10000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      app.ws = ws;
      app.connected = true;
      addLog("app-server", "WebSocket接続が開きました。");
      broadcast({ type: "state", state: publicState() });
      resolveConnect();
    });
    ws.addEventListener("message", (event) => handleAppServerMessage(String(event.data)));
    ws.addEventListener("close", () => {
      app.connected = false;
      app.initialized = false;
      addLog("app-server", "WebSocket接続が閉じました。", "error");
      broadcast({ type: "state", state: publicState() });
    });
    ws.addEventListener("error", () => {
      addLog("app-server", "WebSocket接続でエラーが発生しました。", "error");
    });
  });
}

function handleAppServerMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    addLog("app-server", raw);
    return;
  }

  if (msg.id && state.appServer.pending.has(msg.id)) {
    const pending = state.appServer.pending.get(msg.id);
    state.appServer.pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else pending.resolve(msg.result);
    return;
  }

  if (msg.method) {
    handleAppServerEvent(msg);
  }
}

function handleAppServerEvent(msg) {
  const method = msg.method;
  if (method.includes("approval") || method.includes("Approval")) {
    const approval = {
      id: String(msg.id || `${Date.now()}`),
      jsonrpcId: msg.id,
      method,
      params: msg.params || {},
      receivedAt: new Date().toISOString()
    };
    state.pendingApprovals.push(approval);
    addLog("approval", `${method} の承認待ちです。iPhone/iPad画面で確認できます。`, "warn");
    broadcast({ type: "state", state: publicState() });
    return;
  }

  const interesting = [
    "thread/statusChanged",
    "turn/started",
    "turn/completed",
    "agentMessage/delta",
    "reasoningText/delta",
    "commandExecution/outputDelta",
    "command/exec/outputDelta",
    "error",
    "warning"
  ];
  if (method === "item/agentMessage/delta") {
    appendAssistantMessage(msg.params?.turnId, msg.params?.delta || "");
    return;
  }
  if (method === "turn/completed") {
    const latest = [...state.tasks].reverse().find((task) => task.runner === "app-server" && task.status === "submitted");
    if (latest) {
      latest.status = msg.params?.turn?.status || "completed";
      latest.finishedAt = new Date().toISOString();
      broadcast({ type: "state", state: publicState() });
    }
    completeAssistantMessage(msg.params?.turn?.id, msg.params?.turn?.status || "completed");
    addLog("codex", `ターン完了: ${msg.params?.turn?.status || "completed"}`);
    return;
  }
  if (interesting.some((name) => method.includes(name) || method === name)) {
    addLog("codex", `${method}: ${JSON.stringify(msg.params || {})}`);
  }
}

async function runAppServerTask(instruction) {
  await ensureAppServer();
  if (!state.appServer.threadId) {
    const threadResponse = await jsonRpc("thread/start", {
      cwd: state.settings.projectDir,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      sessionStartSource: "startup"
    });
    state.appServer.threadId = threadResponse.thread?.id || threadResponse.threadId || threadResponse.id;
    addLog("app-server", `スレッド開始: ${state.appServer.threadId}`);
  }

  const task = {
    id: `task-${Date.now()}`,
    runner: "app-server",
    instruction,
    status: "running",
    startedAt: new Date().toISOString()
  };
  state.tasks.push(task);
  addMessage("user", instruction, task.id);
  broadcast({ type: "state", state: publicState() });

  await jsonRpc("turn/start", {
    threadId: state.appServer.threadId,
    cwd: state.settings.projectDir,
    input: [{ type: "text", text: instruction }],
    approvalPolicy: "on-request",
    approvalsReviewer: "user"
  });

  task.status = "submitted";
  task.finishedAt = new Date().toISOString();
  broadcast({ type: "state", state: publicState() });
  return task;
}

async function handleApproval(id, decision) {
  const index = state.pendingApprovals.findIndex((item) => item.id === id);
  if (index === -1) throw new Error("Approval request was not found.");
  const approval = state.pendingApprovals[index];
  const response =
    approval.method.includes("permissions")
      ? {
          permissions: {
            filesystem: {
              entries: [{ type: "path", path: state.settings.projectDir, access: "write" }]
            },
            network: { enabled: false }
          },
          scope: "turn"
        }
      : { decision };
  state.appServer.ws.send(JSON.stringify({ jsonrpc: "2.0", id: approval.jsonrpcId, result: response }));
  state.pendingApprovals.splice(index, 1);
  addLog("approval", `${approval.method}: ${decision}`);
  broadcast({ type: "state", state: publicState() });
}

async function gitSave({ message, remote }) {
  if (remote) state.settings.githubRemote = remote;
  const commitMessage = message?.trim() || "Codex: remote development update";
  const results = [];

  results.push(await runCommand("git", "git", ["rev-parse", "--is-inside-work-tree"]));
  if (!results.at(-1).ok) {
    results.push(await runCommand("git", "git", ["init"]));
  }
  if (state.settings.githubRemote) {
    const remotes = await runCommand("git", "git", ["remote"]);
    results.push(remotes);
    if (remotes.stdout.split(/\s+/).includes("origin")) {
      results.push(await runCommand("git", "git", ["remote", "remove", "origin"]));
    }
    results.push(await runCommand("git", "git", ["remote", "add", "origin", state.settings.githubRemote]));
  }
  results.push(await runCommand("git", "git", ["add", "."]));
  results.push(await runCommand("git", "git", ["commit", "-m", commitMessage]));
  if (state.settings.githubRemote) {
    results.push(await runCommand("git", "git", ["branch", "-M", "main"]));
    results.push(await runCommand("git", "git", ["push", "-u", "origin", "main"]));
  }
  broadcast({ type: "state", state: publicState() });
  return { ok: results.every((result) => result.ok), results };
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const file = normalize(join(PUBLIC_DIR, requested));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    const data = await readFile(file);
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml"
    };
    res.writeHead(200, {
      "content-type": types[extname(file)] || "application/octet-stream",
      "cache-control": "no-store"
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

const server = createServer(async (req, res) => {
  if (rejectIfNotLocal(req, res)) return;

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive"
      });
      clients.add(res);
      res.write(`data: ${JSON.stringify({ type: "state", state: publicState() })}\n\n`);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (url.pathname === "/api/state") return sendJson(res, 200, { ok: true, state: publicState() });
    if (url.pathname === "/api/settings" && req.method === "POST") {
      const body = await readJson(req);
      state.settings = { ...state.settings, ...body };
      addLog("settings", "設定を更新しました。");
      broadcast({ type: "state", state: publicState() });
      return sendJson(res, 200, { ok: true, state: publicState() });
    }
    if (url.pathname === "/api/runner" && req.method === "POST") {
      const body = await readJson(req);
      state.activeRunner = body.runner === "cli" ? "cli" : "app-server";
      addLog("settings", `Codex連携方式: ${state.activeRunner}`);
      broadcast({ type: "state", state: publicState() });
      return sendJson(res, 200, { ok: true, state: publicState() });
    }
    if (url.pathname === "/api/app-server/start" && req.method === "POST") {
      await ensureAppServer();
      return sendJson(res, 200, { ok: true, state: publicState() });
    }
    if (url.pathname === "/api/task" && req.method === "POST") {
      const { instruction, runner } = await readJson(req);
      if (!instruction?.trim()) return sendJson(res, 400, { ok: false, error: "指示が空です。" });
      const task = (runner || state.activeRunner) === "cli"
        ? await runCliTask(instruction.trim())
        : await runAppServerTask(instruction.trim());
      return sendJson(res, 200, { ok: true, task, state: publicState() });
    }
    if (url.pathname === "/api/approval" && req.method === "POST") {
      const { id, decision } = await readJson(req);
      await handleApproval(id, decision === "accept" ? "accept" : "cancel");
      return sendJson(res, 200, { ok: true, state: publicState() });
    }
    if (url.pathname === "/api/git/save" && req.method === "POST") {
      const result = await gitSave(await readJson(req));
      return sendJson(res, result.ok ? 200 : 500, { ok: result.ok, result, state: publicState() });
    }

    return serveStatic(req, res);
  } catch (error) {
    addLog("server", error.stack || error.message, "error");
    return sendJson(res, 500, { ok: false, error: error.message });
  }
});

server.on("error", (error) => {
  if (error.code === "EPERM" || error.code === "EACCES") {
    console.error(`起動できませんでした: ${HOST}:${PORT} の待ち受け権限がありません。`);
    console.error("Codexの実行環境では許可が必要な場合があります。");
  } else if (error.code === "EADDRINUSE") {
    console.error(`起動できませんでした: ${HOST}:${PORT} はすでに使用中です。PORT=別番号 npm start を試してください。`);
  } else {
    console.error(error);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  addLog("server", `Codex Remote Web App started on ${getLanUrls().join(" / ")}`);
});
