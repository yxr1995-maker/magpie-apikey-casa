import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fetchCurrentUser, normalizeBaseUrl } from "./api.mjs";

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 1000;

export function getBrowserProfileDir() {
  const custom = process.env.MAGPIE_APIKEY_CASA_PROFILE_DIR;
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), ".config", "magpie", "apikey-casa-browser-profile");
}

function getCandidateBrowserPaths() {
  const envPath = process.env.MAGPIE_BROWSER_PATH || process.env.CHROME_PATH;
  const candidates = [];
  if (envPath) candidates.push(envPath);

  const platform = process.platform;
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    );
  } else if (platform === "win32") {
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium",
    );
  }
  return candidates;
}

export function findBrowserExecutable() {
  for (const candidate of getCandidateBrowserPaths()) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("登录已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error("登录已取消"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function cdpEvaluate(wsUrl, expression, timeoutMs = 4000) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") {
    throw new Error("当前运行环境不支持 WebSocket，请使用「手动 Token 登录」");
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WS(wsUrl);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error("CDP evaluation timeout"));
      }
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: {
          expression,
          returnByValue: true,
          awaitPromise: false,
        },
      }));
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || "CDP error"));
          } else {
            finish(null, msg.result?.result?.value ?? null);
          }
        }
      } catch (err) {
        finish(err);
      }
    });

    ws.addEventListener("error", () => {
      finish(new Error("CDP WebSocket error"));
    });
  });
}

async function readLocalStorageSession(port, targetOrigin, fetchImpl = globalThis.fetch) {
  let targets;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    targets = await res.json();
  } catch {
    return null;
  }

  if (!Array.isArray(targets)) return null;
  const pageTarget = targets.find(
    (t) =>
      t?.type === "page" &&
      typeof t.url === "string" &&
      t.url.startsWith(targetOrigin) &&
      typeof t.webSocketDebuggerUrl === "string",
  );
  if (!pageTarget) return null;

  const expr = `(() => {
    try {
      const accessToken = localStorage.getItem("auth_token") || "";
      const refreshToken = localStorage.getItem("refresh_token") || "";
      const expiresAtRaw = localStorage.getItem("token_expires_at") || "";
      const authUserRaw = localStorage.getItem("auth_user") || "";
      if (!accessToken) return null;
      return JSON.stringify({ accessToken, refreshToken, expiresAtRaw, authUserRaw });
    } catch {
      return null;
    }
  })()`;

  try {
    const raw = await cdpEvaluate(pageTarget.webSocketDebuggerUrl, expr);
    if (!raw || typeof raw !== "string") return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.accessToken) return null;
    const expiresAt = Number(parsed.expiresAtRaw);
    return {
      accessToken: String(parsed.accessToken).trim(),
      refreshToken: String(parsed.refreshToken || "").trim(),
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : Date.now() + 3600 * 1000,
    };
  } catch {
    return null;
  }
}

export async function loginViaBrowser({
  baseUrl,
  signal,
  timeoutMs = LOGIN_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const root = normalizeBaseUrl(baseUrl);
  const origin = new URL(root).origin;
  const loginUrl = `${root}/login`;

  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error(
      "未找到可用的 Chrome / Edge / Brave / Arc 浏览器，请安装浏览器或设置环境变量 MAGPIE_BROWSER_PATH，也可改用「手动 Token 登录」。",
    );
  }

  const profileDir = getBrowserProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  const port = await getFreePort();

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--window-size=1120,780",
    loginUrl,
  ];

  const child = spawn(browserPath, args, {
    stdio: "ignore",
    detached: false,
  });

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const cleanup = () => {
    if (!exited) {
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 1500).unref?.();
    }
  };

  if (signal) {
    signal.addEventListener("abort", cleanup, { once: true });
  }

  const deadline = Date.now() + timeoutMs;

  try {
    // Wait briefly for browser DevTools endpoint to come up
    await sleep(800, signal);

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new Error("登录已取消");
      }
      if (exited) {
        throw new Error("浏览器窗口在登录完成前已关闭");
      }

      const session = await readLocalStorageSession(port, origin, fetchImpl);
      if (session?.accessToken) {
        try {
          const user = await fetchCurrentUser(root, session.accessToken, { fetchImpl, signal });
          if (user && (user.id || user.email || user.username)) {
            return {
              ...session,
              user,
              baseUrl: root,
            };
          }
        } catch {
          // Token may be stale from previous session; wait for user to finish fresh login
        }
      }

      await sleep(POLL_INTERVAL_MS, signal);
    }

    throw new Error("浏览器登录超时（5 分钟），请重试");
  } finally {
    cleanup();
  }
}
