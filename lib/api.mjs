export const DEFAULT_BASE_URL = "https://apikey.casa";
export const DEFAULT_KEY_NAME = "magpie-auto";

export function normalizeBaseUrl(raw) {
  const value = String(raw || DEFAULT_BASE_URL).trim();
  if (!value) return DEFAULT_BASE_URL;
  return value.replace(/\/+$/, "");
}

export class ApikeyCasaError extends Error {
  constructor(message, { status = 0, code = "", payload = null } = {}) {
    super(message);
    this.name = "ApikeyCasaError";
    this.status = status;
    this.code = code;
    this.payload = payload;
    this.isAuthError = status === 401 || status === 403;
  }
}

export function unwrapEnvelope(payload, status = 200) {
  if (payload && typeof payload === "object" && "code" in payload) {
    if (payload.code === 0 || payload.code === "0" || payload.code === "OK") {
      return payload.data;
    }
    const msg = payload.message || payload.error || `请求失败 (code=${payload.code})`;
    throw new ApikeyCasaError(msg, {
      status,
      code: String(payload.code),
      payload,
    });
  }
  return payload;
}

export async function apiRequest(baseUrl, path, {
  method = "GET",
  token = "",
  body = undefined,
  signal = undefined,
  fetchImpl = globalThis.fetch,
  headers: extraHeaders = {},
} = {}) {
  const root = normalizeBaseUrl(baseUrl);
  const url = path.startsWith("http")
    ? path
    : `${root}${path.startsWith("/") ? "" : "/"}${path}`;

  const headers = {
    Accept: "application/json",
    ...extraHeaders,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let serializedBody;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  const res = await fetchImpl(url, {
    method,
    headers,
    body: serializedBody,
    signal,
  });

  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const msg =
      (json && (json.message || json.error || json.detail)) ||
      text.slice(0, 200) ||
      `HTTP ${res.status}`;
    throw new ApikeyCasaError(msg, {
      status: res.status,
      code: json?.code ? String(json.code) : `HTTP_${res.status}`,
      payload: json,
    });
  }

  if (json === null) {
    return null;
  }
  return unwrapEnvelope(json, res.status);
}

export async function refreshAccessToken(baseUrl, refreshToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (!refreshToken) {
    throw new ApikeyCasaError("缺少 refresh_token，无法刷新登录态", { status: 401, code: "NO_REFRESH_TOKEN" });
  }
  const data = await apiRequest(baseUrl, "/api/v1/auth/refresh", {
    method: "POST",
    body: { refresh_token: refreshToken },
    fetchImpl,
    signal,
  });
  const accessToken = String(data?.access_token || "").trim();
  if (!accessToken) {
    throw new ApikeyCasaError("刷新登录态未返回有效的 access_token", { status: 401, code: "INVALID_REFRESH" });
  }
  const nextRefresh = String(data?.refresh_token || refreshToken).trim();
  const expiresIn = Number(data?.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : Date.now() + 3600 * 1000;
  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresAt,
  };
}

export async function fetchCurrentUser(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  let data;
  try {
    data = await apiRequest(baseUrl, "/api/v1/auth/me", {
      token: accessToken,
      fetchImpl,
      signal,
    });
  } catch (err) {
    if (err?.status === 404) {
      data = await apiRequest(baseUrl, "/api/v1/user/profile", {
        token: accessToken,
        fetchImpl,
        signal,
      });
    } else {
      throw err;
    }
  }
  const user = data?.user && typeof data.user === "object" ? data.user : data || {};
  const balanceNum = Number(user.balance ?? user.quota ?? 0);
  return {
    id: user.id != null ? String(user.id) : "",
    email: String(user.email || "").trim(),
    username: String(user.username || user.display_name || "").trim(),
    balance: Number.isFinite(balanceNum) ? balanceNum : 0,
    status: String(user.status || "active"),
    concurrency: Number(user.concurrency ?? 0) || 0,
    raw: user,
  };
}

export async function fetchCheckinStatus(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  const data = await apiRequest(baseUrl, "/api/v1/redeem/checkin", {
    method: "GET",
    token: accessToken,
    fetchImpl,
    signal,
  });
  const reward = Number(data?.reward ?? 0);
  return {
    checkedIn: Boolean(data?.checked_in),
    reward: Number.isFinite(reward) ? reward : 0,
    raw: data || {},
  };
}

export async function performCheckin(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  const data = await apiRequest(baseUrl, "/api/v1/redeem/checkin", {
    method: "POST",
    token: accessToken,
    fetchImpl,
    signal,
  });
  const reward = Number(data?.reward ?? 0);
  return {
    checkedIn: data?.checked_in !== false,
    reward: Number.isFinite(reward) ? reward : 0,
    raw: data || {},
  };
}

export async function listApiKeys(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  const data = await apiRequest(baseUrl, "/api/v1/keys?page=1&page_size=50", {
    method: "GET",
    token: accessToken,
    fetchImpl,
    signal,
  });
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.list)) return data.list;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

export async function listAvailableGroups(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  try {
    const data = await apiRequest(baseUrl, "/api/v1/groups/available", {
      method: "GET",
      token: accessToken,
      fetchImpl,
      signal,
    });
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.groups)) return data.groups;
    return [];
  } catch {
    return [];
  }
}

function isKeyActive(item) {
  if (!item || typeof item !== "object") return false;
  const keyStr = String(item.key || item.api_key || "").trim();
  if (!keyStr) return false;
  if (item.status === undefined || item.status === null) return true;
  const st = String(item.status).toLowerCase();
  return st === "active" || st === "enabled" || st === "1";
}

export async function ensureApiKey(baseUrl, accessToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  try {
    const keys = await listApiKeys(baseUrl, accessToken, { fetchImpl, signal });
    const activeKeys = keys.filter(isKeyActive);
    const preferred =
      activeKeys.find((k) => String(k.name || "").toLowerCase().includes("magpie")) ||
      activeKeys[0];
    if (preferred) {
      return String(preferred.key || preferred.api_key).trim();
    }

    const groups = await listAvailableGroups(baseUrl, accessToken, { fetchImpl, signal });
    const body = { name: DEFAULT_KEY_NAME };
    const firstGroup = groups.find((g) => g && g.id != null);
    if (firstGroup) {
      body.group_id = firstGroup.id;
    }

    const created = await apiRequest(baseUrl, "/api/v1/keys", {
      method: "POST",
      token: accessToken,
      body,
      fetchImpl,
      signal,
    });
    return String(created?.key || created?.api_key || "").trim();
  } catch {
    return "";
  }
}

export function buildModelEntry(id, existing = {}) {
  const modelId = String(id).trim();
  return {
    ...existing,
    id: modelId,
    name: existing.name || modelId,
    tool_call: existing.tool_call ?? true,
    limit: existing.limit || { context: 200000, output: 16384 },
    // Magpie host filters out models with capabilities.output.text === false
    capabilities: {
      ...(existing.capabilities || {}),
      input: { text: true, ...(existing.capabilities?.input || {}) },
      output: { ...(existing.capabilities?.output || {}), text: true },
    },
  };
}

export async function fetchModels(baseUrl, apiKey, existingModels = {}, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (!apiKey) return existingModels;
  const root = normalizeBaseUrl(baseUrl);
  const res = await fetchImpl(`${root}/v1/models`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal,
  });
  if (!res.ok) return existingModels;
  const json = await res.json();
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  if (list.length === 0) return existingModels;

  const result = {};
  for (const item of list) {
    const id = typeof item === "string" ? item : item?.id;
    if (!id) continue;
    result[id] = buildModelEntry(id, {
      ...(existingModels?.[id] || {}),
      name: item?.name || existingModels?.[id]?.name || id,
    });
  }
  return Object.keys(result).length > 0 ? result : existingModels;
}

export function formatUsd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "$0.00";
  if (Math.abs(n) > 0 && Math.abs(n) < 0.01) {
    return `$${n.toFixed(4)}`;
  }
  return `$${n.toFixed(2)}`;
}
