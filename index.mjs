import {
  ApikeyCasaError,
  DEFAULT_BASE_URL,
  buildModelEntry,
  ensureApiKey,
  fetchCheckinStatus,
  fetchCurrentUser,
  fetchModels,
  formatUsd,
  normalizeBaseUrl,
  performCheckin,
  refreshAccessToken,
} from "./lib/api.mjs";
import { loginViaBrowser } from "./lib/browser-login.mjs";

export const PROVIDER_ID = "apikey-casa";
export const PROVIDER_NAME = "大肥鱼 (apikey.casa)";

const DEFAULT_MODELS = {
  "claude-sonnet-4-6": buildModelEntry("claude-sonnet-4-6", { name: "Claude Sonnet 4.6" }),
  "gpt-5.4": buildModelEntry("gpt-5.4", { name: "GPT-5.4" }),
  "gemini-2.5-pro": buildModelEntry("gemini-2.5-pro", { name: "Gemini 2.5 Pro" }),
};

function isAutoCheckinEnabled(auth) {
  return auth?.autoCheckin !== false;
}

function getBaseUrl(auth) {
  return normalizeBaseUrl(auth?.baseUrl || DEFAULT_BASE_URL);
}

async function saveAuth(client, nextAuth) {
  if (!client?.auth?.set) return;
  await client.auth.set({
    path: { id: PROVIDER_ID },
    body: nextAuth,
  });
}

async function withAutoRefresh(auth, client, fn, { fetchImpl = globalThis.fetch, signal } = {}) {
  const baseUrl = getBaseUrl(auth);
  try {
    const value = await fn(auth.access, baseUrl, auth);
    return { value, auth };
  } catch (err) {
    if (!(err instanceof ApikeyCasaError && err.isAuthError) || !auth?.refresh) {
      throw err;
    }
    const renewed = await refreshAccessToken(baseUrl, auth.refresh, { fetchImpl, signal });
    const updatedAuth = {
      ...auth,
      access: renewed.accessToken,
      refresh: renewed.refreshToken,
      expires: renewed.expiresAt,
    };
    await saveAuth(client, updatedAuth);
    const value = await fn(updatedAuth.access, baseUrl, updatedAuth);
    return { value, auth: updatedAuth };
  }
}

async function executeCheckin(auth, client, { ignorePause = false, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!auth || auth.type !== "oauth" || !auth.access) {
    return {
      outcome: "ineligible",
      message: "仅 API Key 登录不支持每日签到，请使用浏览器登录大肥鱼账号",
    };
  }
  if (!ignorePause && !isAutoCheckinEnabled(auth)) {
    return {
      outcome: "inactive",
      message: "该账号已暂停自动签到（可在用量卡片重新开启）",
    };
  }

  try {
    const { value: status, auth: activeAuth } = await withAutoRefresh(
      auth,
      client,
      (token, baseUrl) => fetchCheckinStatus(baseUrl, token, { fetchImpl, signal }),
      { fetchImpl, signal },
    );

    if (status.checkedIn) {
      const rewardHint = status.reward > 0 ? `（今日奖励 ${formatUsd(status.reward)}）` : "";
      return {
        outcome: "done",
        message: `今日已完成签到${rewardHint}`,
      };
    }

    if (status.reward <= 0) {
      return {
        outcome: "inactive",
        message: "站点当前未开启每日签到奖励",
      };
    }

    const { value: result } = await withAutoRefresh(
      activeAuth,
      client,
      (token, baseUrl) => performCheckin(baseUrl, token, { fetchImpl, signal }),
      { fetchImpl, signal },
    );

    const credit = result.reward > 0 ? result.reward : status.reward;
    return {
      outcome: "claimed",
      credit,
      message: `签到成功，获得 ${formatUsd(credit)} 余额`,
    };
  } catch (err) {
    const msg = String(err?.message || "签到失败");
    if (/已签到|already/i.test(msg)) {
      return {
        outcome: "done",
        message: "今日已完成签到",
      };
    }
    if (err instanceof ApikeyCasaError && err.isAuthError) {
      return {
        outcome: "failed",
        message: "登录已失效，请重新通过浏览器登录大肥鱼",
      };
    }
    return {
      outcome: "failed",
      message: msg.slice(0, 280),
    };
  }
}

export const ApikeyCasaAuthPlugin = async ({ client, magpie } = {}) => {
  const fetchImpl = globalThis.fetch;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: `${DEFAULT_BASE_URL}/v1`,
        models: DEFAULT_MODELS,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: 5 * 60 * 1000,
      methods: [
        {
          type: "oauth",
          label: "浏览器登录 大肥鱼 (apikey.casa)",
          prompts: [
            {
              type: "select",
              key: "autoCheckin",
              message: "每日自动签到",
              options: [
                {
                  label: "开启（推荐）",
                  value: "on",
                  hint: "配合 Magpie「设置 → 用量 → 插件」中的每日签到开关自动执行",
                },
                {
                  label: "暂不开启",
                  value: "off",
                  hint: "仅使用手动签到按钮，可随时在用量卡片开启",
                },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const autoCheckin = inputs?.autoCheckin !== "off";
            const baseUrl = DEFAULT_BASE_URL;
            return {
              url: `${baseUrl}/login`,
              instructions: "已为你打开独立持久化登录窗口（支持 LinuxDo / 邮箱密码登录），登录完成后将自动捕获凭证并关闭窗口。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const session = await loginViaBrowser({ baseUrl, signal, fetchImpl });
                  const apiKey = await ensureApiKey(baseUrl, session.accessToken, { fetchImpl, signal });
                  const accountId = session.user.email || session.user.username || `user-${session.user.id}`;
                  return {
                    type: "success",
                    access: session.accessToken,
                    refresh: session.refreshToken,
                    expires: session.expiresAt,
                    accountId,
                    uid: session.user.id || undefined,
                    apiKey,
                    baseUrl,
                    autoCheckin,
                    userEmail: session.user.email,
                    userName: session.user.username,
                  };
                } catch (err) {
                  return {
                    type: "failed",
                    error: String(err?.message || "浏览器登录失败").slice(0, 480),
                  };
                }
              },
            };
          },
        },
        {
          type: "oauth",
          label: "手动 Token 登录 (auth_token)",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "auth_token（浏览器 localStorage 中的 auth_token）",
              placeholder: "eyJhbGciOi...",
              validate: (v) => (String(v || "").trim().length > 10 ? undefined : "请输入有效的 auth_token"),
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，填入后支持自动续期）",
              placeholder: "留空则不自动续期",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API Key（可选，留空将自动获取或创建）",
              placeholder: "sk-...",
            },
            {
              type: "select",
              key: "autoCheckin",
              message: "每日自动签到",
              options: [
                { label: "开启（推荐）", value: "on" },
                { label: "暂不开启", value: "off" },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const baseUrl = DEFAULT_BASE_URL;
            const accessToken = String(inputs.accessToken || "").trim();
            const refreshToken = String(inputs.refreshToken || "").trim();
            const autoCheckin = inputs.autoCheckin !== "off";
            try {
              const user = await fetchCurrentUser(baseUrl, accessToken, { fetchImpl });
              const apiKey =
                String(inputs.apiKey || "").trim() ||
                (await ensureApiKey(baseUrl, accessToken, { fetchImpl }));
              const accountId = user.email || user.username || `user-${user.id}`;
              return {
                type: "success",
                access: accessToken,
                refresh: refreshToken,
                expires: refreshToken ? Date.now() + 3600 * 1000 : 0,
                accountId,
                uid: user.id || undefined,
                apiKey,
                baseUrl,
                autoCheckin,
                userEmail: user.email,
                userName: user.username,
              };
            } catch (err) {
              return {
                type: "failed",
                error: String(err?.message || "Token 验证失败").slice(0, 480),
              };
            }
          },
        },
        {
          type: "api",
          label: "仅 API Key 登录（不支持自动签到）",
          placeholder: "sk-...",
        },
      ],

      async refresh(auth) {
        if (!auth || auth.type !== "oauth" || !auth.refresh) return;
        const baseUrl = getBaseUrl(auth);
        try {
          const renewed = await refreshAccessToken(baseUrl, auth.refresh, { fetchImpl });
          return {
            access: renewed.accessToken,
            refresh: renewed.refreshToken,
            expires: renewed.expiresAt,
          };
        } catch (err) {
          if (err instanceof ApikeyCasaError && err.isAuthError) {
            throw Object.assign(new Error("大肥鱼登录已过期，请重新通过浏览器登录"), {
              signIn: "expired",
            });
          }
          throw err;
        }
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const baseUrl = getBaseUrl(auth);
        let apiKey = auth.type === "api" ? auth.key : auth.apiKey;

        if (!apiKey && auth.type === "oauth" && auth.access) {
          try {
            const { value: resolvedKey, auth: activeAuth } = await withAutoRefresh(
              auth,
              client,
              (token, root) => ensureApiKey(root, token, { fetchImpl }),
              { fetchImpl },
            );
            apiKey = resolvedKey;
            if (apiKey) {
              await saveAuth(client, { ...activeAuth, apiKey });
            }
          } catch {
            // Leave apiKey empty if user cannot create keys
          }
        }

        if (!apiKey) return { baseURL: `${baseUrl}/v1` };

        return {
          baseURL: `${baseUrl}/v1`,
          apiKey,
          async fetch(input, init) {
            const headers = new Headers(init?.headers);
            if (!headers.has("authorization") && !headers.has("x-api-key") && !headers.has("x-goog-api-key")) {
              headers.set("authorization", `Bearer ${apiKey}`);
            }
            return fetchImpl(input, { ...init, headers });
          },
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) {
          return { error: "尚未登录大肥鱼账号", windows: [] };
        }
        if (auth.type !== "oauth" || !auth.access) {
          return {
            plan: "仅 API Key 模式",
            windows: [
              {
                name: "每日签到",
                display: "请使用浏览器登录以查看余额与自动签到",
                aside: true,
              },
            ],
          };
        }

        try {
          const { value: { user, checkin } } = await withAutoRefresh(
            auth,
            client,
            async (token, baseUrl) => {
              const [u, c] = await Promise.all([
                fetchCurrentUser(baseUrl, token, { fetchImpl }),
                fetchCheckinStatus(baseUrl, token, { fetchImpl }).catch(() => null),
              ]);
              return { user: u, checkin: c };
            },
            { fetchImpl },
          );

          const autoOn = isAutoCheckinEnabled(auth);
          const balanceStr = formatUsd(user.balance);
          let checkinDisplay = "暂无法获取签到状态";
          if (checkin) {
            if (checkin.checkedIn) {
              checkinDisplay = checkin.reward > 0
                ? `今日已签到 (+${formatUsd(checkin.reward)})`
                : "今日已签到";
            } else if (checkin.reward > 0) {
              checkinDisplay = `今日未签到 (可领 ${formatUsd(checkin.reward)})`;
            } else {
              checkinDisplay = "站点暂未开启签到";
            }
          }

          const actions = [];
          if (magpie?.cardActions) {
            if (checkin && !checkin.checkedIn && checkin.reward > 0) {
              actions.push({
                id: "checkin-now",
                label: "Check in now",
                labels: { zh: "立即签到" },
              });
            }
            actions.push({
              id: "toggle-auto-checkin",
              label: autoOn ? "Pause auto check-in" : "Enable auto check-in",
              labels: { zh: autoOn ? "暂停自动签到" : "开启自动签到" },
            });
            actions.push({
              id: "open-redeem",
              label: "Open check-in page",
              labels: { zh: "打开签到页" },
            });
          }

          return {
            user: user.email || user.username || auth.accountId,
            plan: autoOn ? "自动签到: 开启" : "自动签到: 暂停",
            balance: balanceStr,
            windows: [
              {
                name: "账户余额",
                balance: user.balance,
                balanceText: balanceStr,
                unit: "USD",
              },
              {
                name: "每日签到",
                display: checkinDisplay,
                aside: true,
              },
            ],
            actions: actions.length > 0 ? actions : undefined,
          };
        } catch (err) {
          if (err instanceof ApikeyCasaError && err.isAuthError) {
            return {
              error: "大肥鱼登录已过期，请重新登录",
              signIn: "expired",
              windows: [],
            };
          }
          return {
            error: String(err?.message || "获取大肥鱼余额失败"),
            windows: [],
          };
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth();
        return executeCheckin(auth, client, { ignorePause: false, fetchImpl });
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        const auth = await getAuth();
        const baseUrl = getBaseUrl(auth);

        if (id === "open-redeem") {
          return { url: `${baseUrl}/redeem` };
        }

        if (id === "toggle-auto-checkin") {
          if (!auth || auth.type !== "oauth") {
            return {
              message: "API key sign-in does not support auto check-in.",
              messages: { zh: "仅 API Key 登录不支持自动签到，请改用浏览器登录。" },
            };
          }
          const next = !isAutoCheckinEnabled(auth);
          await saveAuth(client, { ...auth, autoCheckin: next });
          return {
            message: next
              ? "Auto check-in enabled for this account. Make sure plugin check-in is enabled in Settings → Usage → Plugins."
              : "Auto check-in paused for this account.",
            messages: {
              zh: next
                ? "已开启该账号的自动签到（请确认已在「设置 → 用量 → 插件」开启大肥鱼每日签到开关）。"
                : "已暂停该账号的自动签到。",
            },
          };
        }

        if (id === "checkin-now") {
          const res = await executeCheckin(auth, client, {
            ignorePause: true,
            fetchImpl,
            signal,
          });
          return {
            message: res.message || `Check-in result: ${res.outcome}`,
            messages: { zh: res.message || `签到结果：${res.outcome}` },
          };
        }

        return {
          message: `Unknown action: ${id}`,
          messages: { zh: `未知操作：${id}` },
        };
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const apiKey = auth?.type === "api" ? auth.key : auth?.apiKey;
        const baseUrl = getBaseUrl(auth);
        if (!apiKey) return provider.models;
        try {
          return await fetchModels(baseUrl, apiKey, provider.models, { fetchImpl });
        } catch {
          return provider.models;
        }
      },
    },
  };
};

export default ApikeyCasaAuthPlugin;
