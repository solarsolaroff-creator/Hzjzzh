import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools, WORKSPACE_DIR } from "./tools.js";

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_URL = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
const AUTH_STATE_FILE =
  process.env.AUTH_STATE_FILE || "/tmp/alpine-connector-auth.json";
const ACCESS_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

let CONNECTOR_TOKEN = (process.env.CONNECTOR_TOKEN || "").trim();
let generatedToken = false;
if (!CONNECTOR_TOKEN) {
  CONNECTOR_TOKEN = crypto.randomBytes(24).toString("hex");
  generatedToken = true;
}

try {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
} catch (err) {
  console.error(`Не удалось создать WORKSPACE_DIR=${WORKSPACE_DIR}:`, err);
}

// ---------------------------------------------------------------------------
// Простое персистентное хранилище OAuth-клиентов/токенов (в /tmp контейнера).
// Переживает рестарт процесса, но не редеплой Railway — тогда Claude переавторизуется.
// ---------------------------------------------------------------------------
const oauthState = {
  clients: {},
  codes: {},
  accessTokens: {},
  refreshTokens: {},
};

try {
  if (fs.existsSync(AUTH_STATE_FILE)) {
    const loaded = JSON.parse(fs.readFileSync(AUTH_STATE_FILE, "utf8"));
    for (const key of Object.keys(oauthState)) {
      if (loaded && typeof loaded[key] === "object" && loaded[key] !== null) {
        oauthState[key] = loaded[key];
      }
    }
  }
} catch (err) {
  console.error("Не удалось загрузить OAuth-состояние:", err);
}

function saveOAuthState() {
  try {
    fs.mkdirSync(path.dirname(AUTH_STATE_FILE), { recursive: true });
    fs.writeFileSync(AUTH_STATE_FILE, JSON.stringify(oauthState));
  } catch (err) {
    console.error("Не удалось сохранить OAuth-состояние:", err);
  }
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function sha256Base64Url(value) {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function getBearerToken(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

function isValidToken(token) {
  if (!token) return false;
  if (safeEqual(token, CONNECTOR_TOKEN)) return true;
  const record = oauthState.accessTokens[token];
  if (!record) return false;
  if (record.expiresAt && record.expiresAt < Date.now()) {
    delete oauthState.accessTokens[token];
    saveOAuthState();
    return false;
  }
  return true;
}

function requestToken(req) {
  const bearer = getBearerToken(req);
  if (bearer) return bearer;
  if (typeof req.query.token === "string" && req.query.token.length > 0) {
    return req.query.token;
  }
  return null;
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  return `${req.protocol}://${req.get("host")}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// ---------------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------------
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

function requireAuth(req, res, next) {
  const token = requestToken(req);
  if (isValidToken(token)) {
    req.mcpToken = token;
    return next();
  }
  const base = baseUrl(req);
  res.set(
    "WWW-Authenticate",
    `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="mcp"`
  );
  return res.status(401).json({
    error: "unauthorized",
    error_description:
      "Нужен Bearer-токен (CONNECTOR_TOKEN) или OAuth-авторизация через Claude",
  });
}

// --- Health / landing -------------------------------------------------------
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "alpine-connector", workspace: WORKSPACE_DIR });
});

app.get("/", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alpine Connector</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#111}code{background:#f2f2f2;padding:.15rem .35rem;border-radius:4px}</style>
</head><body>
<h1>Alpine Connector</h1>
<p>MCP-коннектор работает. Точка подключения: <code>${escapeHtml(baseUrl(req))}/mcp</code></p>
<p>Добавь её как custom connector в Claude — при подключении откроется страница входа, где нужно ввести <code>CONNECTOR_TOKEN</code>.</p>
</body></html>`);
});

// --- OAuth: Protected Resource Metadata (RFC 9728) -------------------------
function protectedResourceMetadata(req, res) {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
    resource_name: "Alpine Linux Connector",
  });
}
app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);
app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);

// --- OAuth: Authorization Server Metadata (RFC 8414) ----------------------
app.get("/.well-known/oauth-authorization-server", (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_post",
      "client_secret_basic",
    ],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp"],
  });
});

// --- OAuth: Dynamic Client Registration (RFC 7591) -------------------------
app.post("/oauth/register", (req, res) => {
  const body = req.body || {};
  const redirectUris = body.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    !redirectUris.every(
      (uri) =>
        typeof uri === "string" &&
        (uri.startsWith("https://") ||
          uri.startsWith("http://localhost") ||
          uri.startsWith("http://127.0.0.1"))
    )
  ) {
    return res.status(400).json({
      error: "invalid_client_metadata",
      error_description:
        "redirect_uris обязателен: массив https:// (или http://localhost) URI",
    });
  }

  const requestedMethod = body.token_endpoint_auth_method || "none";
  const authMethod = [
    "none",
    "client_secret_post",
    "client_secret_basic",
  ].includes(requestedMethod)
    ? requestedMethod
    : "none";

  const clientId = `client_${crypto.randomBytes(16).toString("hex")}`;
  const client = {
    client_id: clientId,
    client_secret:
      authMethod === "none"
        ? undefined
        : crypto.randomBytes(24).toString("base64url"),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: typeof body.client_name === "string" ? body.client_name : null,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
    scope: "mcp",
  };
  oauthState.clients[clientId] = client;
  saveOAuthState();

  const response = {
    client_id: client.client_id,
    client_id_issued_at: client.client_id_issued_at,
    client_name: client.client_name,
    redirect_uris: client.redirect_uris,
    grant_types: client.grant_types,
    response_types: client.response_types,
    token_endpoint_auth_method: client.token_endpoint_auth_method,
    scope: client.scope,
  };
  if (client.client_secret) {
    response.client_secret = client.client_secret;
    response.client_secret_expires_at = 0;
  }
  return res.status(201).json(response);
});

// --- OAuth: Authorize ------------------------------------------------------
function validateAuthorizeParams(source) {
  const clientId = String(source.client_id || "");
  const redirectUri = String(source.redirect_uri || "");
  const client = oauthState.clients[clientId];
  if (!client) return { error: "Неизвестный client_id. Переподключи коннектор в Claude." };
  if (!client.redirect_uris.includes(redirectUri)) {
    return { error: "redirect_uri не совпадает с зарегистрированным для этого клиента." };
  }
  const responseType = String(source.response_type || "code");
  if (responseType !== "code") {
    return { error: "Поддерживается только response_type=code." };
  }
  const codeChallenge = source.code_challenge ? String(source.code_challenge) : "";
  const codeChallengeMethod = source.code_challenge_method
    ? String(source.code_challenge_method)
    : "";
  if (codeChallenge && codeChallengeMethod !== "S256") {
    return { error: "Поддерживается только PKCE с code_challenge_method=S256." };
  }
  return {
    clientId,
    redirectUri,
    responseType,
    codeChallenge: codeChallenge || null,
    codeChallengeMethod: codeChallenge ? "S256" : null,
    state: source.state ? String(source.state) : "",
    scope: source.scope ? String(source.scope) : "mcp",
  };
}

function renderAuthorizePage(params, error) {
  const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope"]
    .map(
      (name) =>
        `<input type="hidden" name="${name}" value="${escapeHtml(params[name] ?? "")}">`
    )
    .join("\n");
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alpine Connector — вход</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#f5f6f8;color:#111;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
.card{background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,.08);padding:1.5rem;max-width:420px;width:100%}
h1{font-size:1.25rem;margin:0 0 .5rem}
p{font-size:.92rem;color:#444;line-height:1.45;margin:.5rem 0 1rem}
label{display:block;font-size:.85rem;font-weight:600;margin-bottom:.35rem}
input[type=password]{width:100%;padding:.7rem .8rem;border:1px solid #ccd2da;border-radius:10px;font-size:1rem}
button{margin-top:1rem;width:100%;padding:.8rem;border:0;border-radius:10px;background:#1f6feb;color:#fff;font-size:1rem;font-weight:600;cursor:pointer}
.error{background:#fdecec;border:1px solid #f5b5b5;color:#8a1f1f;border-radius:10px;padding:.6rem .75rem;font-size:.88rem;margin-bottom:.75rem}
.hint{font-size:.8rem;color:#666;margin-top:1rem}
</style></head><body>
<div class="card">
<h1>Alpine Connector</h1>
<p>Claude запрашивает доступ к реальному Alpine Linux контейнеру (shell, файлы, установка пакетов).</p>
${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="/oauth/authorize">
${hidden}
<label for="token">Токен доступа (CONNECTOR_TOKEN)</label>
<input id="token" name="token" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Подключить</button>
</form>
<p class="hint">Токен задаётся в Railway → Variables → <code>CONNECTOR_TOKEN</code>.</p>
</div></body></html>`;
}

app.get("/oauth/authorize", (req, res) => {
  const params = validateAuthorizeParams(req.query);
  if (params.error) return res.status(400).type("html").send(renderAuthorizePage(req.query, params.error));
  return res.type("html").send(renderAuthorizePage({ ...req.query, ...params }));
});

app.post("/oauth/authorize", (req, res) => {
  const source = req.body || {};
  const params = validateAuthorizeParams(source);
  if (params.error) {
    return res.status(400).type("html").send(renderAuthorizePage(source, params.error));
  }
  if (!safeEqual(source.token, CONNECTOR_TOKEN)) {
    return res
      .status(401)
      .type("html")
      .send(renderAuthorizePage(source, "Неверный токен. Проверь CONNECTOR_TOKEN в Railway Variables."));
  }

  const code = randomToken(32);
  oauthState.codes[code] = {
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    scope: params.scope,
    expiresAt: Date.now() + AUTH_CODE_TTL_MS,
  };
  saveOAuthState();

  const redirectUrl = new URL(params.redirectUri);
  redirectUrl.searchParams.set("code", code);
  if (params.state) redirectUrl.searchParams.set("state", params.state);
  return res.redirect(302, redirectUrl.toString());
});

// --- OAuth: Token ----------------------------------------------------------
function extractClientCredentials(req) {
  let clientId = req.body?.client_id;
  let clientSecret = req.body?.client_secret;
  const header = req.headers.authorization || "";
  if (header.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx !== -1) {
        clientId = clientId || decodeURIComponent(decoded.slice(0, idx));
        clientSecret = clientSecret || decodeURIComponent(decoded.slice(idx + 1));
      }
    } catch {}
  }
  return { clientId, clientSecret };
}

function verifyClientSecret(client, providedSecret) {
  if (!client) return false;
  if (client.token_endpoint_auth_method === "none" || !client.client_secret) {
    return true;
  }
  return safeEqual(providedSecret, client.client_secret);
}

function tokenError(res, status, error, description) {
  return res.status(status).json({ error, error_description: description });
}

function issueTokens(clientId, scope) {
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const now = Date.now();
  oauthState.accessTokens[accessToken] = {
    clientId,
    scope: scope || "mcp",
    createdAt: now,
    expiresAt: now + ACCESS_TOKEN_TTL_MS,
  };
  oauthState.refreshTokens[refreshToken] = {
    clientId,
    scope: scope || "mcp",
    createdAt: now,
    expiresAt: now + REFRESH_TOKEN_TTL_MS,
  };
  saveOAuthState();
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope: scope || "mcp",
  };
}

app.post("/oauth/token", (req, res) => {
  const body = req.body || {};
  const grantType = body.grant_type;
  const { clientId, clientSecret } = extractClientCredentials(req);
  const client = clientId ? oauthState.clients[clientId] : null;

  if (grantType === "authorization_code") {
    const codeRecord = oauthState.codes[body.code];
    if (!codeRecord) return tokenError(res, 400, "invalid_grant", "Код не найден или уже использован");
    if (codeRecord.expiresAt < Date.now()) {
      delete oauthState.codes[body.code];
      saveOAuthState();
      return tokenError(res, 400, "invalid_grant", "Срок действия кода истёк");
    }
    if (body.redirect_uri && body.redirect_uri !== codeRecord.redirectUri) {
      return tokenError(res, 400, "invalid_grant", "redirect_uri не совпадает");
    }
    if (clientId && clientId !== codeRecord.clientId) {
      return tokenError(res, 400, "invalid_grant", "client_id не совпадает");
    }
    if (!verifyClientSecret(client, clientSecret)) {
      return tokenError(res, 401, "invalid_client", "Неверный client_secret");
    }
    if (codeRecord.codeChallenge) {
      const verifier = body.code_verifier ? String(body.code_verifier) : "";
      if (!verifier || sha256Base64Url(verifier) !== codeRecord.codeChallenge) {
        return tokenError(res, 400, "invalid_grant", "PKCE code_verifier не прошёл проверку");
      }
    }
    delete oauthState.codes[body.code];
    return res.json(issueTokens(codeRecord.clientId, codeRecord.scope));
  }

  if (grantType === "refresh_token") {
    const refreshRecord = oauthState.refreshTokens[body.refresh_token];
    if (!refreshRecord || refreshRecord.expiresAt < Date.now()) {
      return tokenError(res, 400, "invalid_grant", "refresh_token недействителен");
    }
    if (clientId && clientId !== refreshRecord.clientId) {
      return tokenError(res, 400, "invalid_grant", "client_id не совпадает");
    }
    if (!verifyClientSecret(client, clientSecret)) {
      return tokenError(res, 401, "invalid_client", "Неверный client_secret");
    }
    delete oauthState.refreshTokens[body.refresh_token];
    return res.json(issueTokens(refreshRecord.clientId, refreshRecord.scope));
  }

  return tokenError(
    res,
    400,
    "unsupported_grant_type",
    "Поддерживаются grant_type=authorization_code и refresh_token"
  );
});

// ---------------------------------------------------------------------------
// MCP (Streamable HTTP, stateless)
// ---------------------------------------------------------------------------
function createMcpServer() {
  const server = new McpServer(
    { name: "alpine-linux-connector", version: "1.0.0" },
    {
      instructions:
        "Ты подключён к реальному Alpine Linux контейнеру (не симуляция) через MCP. " +
        "Инструмент exec выполняет любые shell-команды (apk add, git, python3, node, curl и т.д.) в /workspace. " +
        "Для долгих процессов (серверы, watchers) используй exec_background + bg_output/bg_list/bg_kill. " +
        "Файлы в /workspace сохраняются, если в Railway подключён volume к /workspace; " +
        "всё остальное (/, /root, установленные apk-пакеты) живёт до редеплоя/перезапуска контейнера — " +
        "для постоянных пакетов добавляй их в Dockerfile. " +
        "Контейнер имеет доступ в интернет. Работай как в обычном Linux-терминале.",
    }
  );
  registerTools(server);
  return server;
}

app.post("/mcp", requireAuth, async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    transport.close().catch(() => {});
    server.close().catch(() => {});
  };
  res.on("close", cleanup);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Ошибка MCP-запроса:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
    cleanup();
  }
});

const methodNotAllowed = (req, res) => {
  res.set("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed (stateless Streamable HTTP: use POST /mcp)",
    },
    id: null,
  });
};
app.get("/mcp", requireAuth, methodNotAllowed);
app.delete("/mcp", requireAuth, methodNotAllowed);

// --- Error handler ---------------------------------------------------------
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error: invalid JSON" },
      id: null,
    });
  }
  console.error("Необработанная ошибка Express:", err);
  if (!res.headersSent) {
    res.status(500).json({ error: "internal_server_error" });
  }
});

const httpServer = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Alpine Connector слушает 0.0.0.0:${PORT}`);
  console.log(`MCP endpoint: ${PUBLIC_URL ? PUBLIC_URL : `http://localhost:${PORT}`}/mcp`);
  console.log(`Workspace: ${WORKSPACE_DIR}`);
  if (generatedToken) {
    console.warn("CONNECTOR_TOKEN не задан — сгенерирован временный токен:");
    console.warn(`CONNECTOR_TOKEN=${CONNECTOR_TOKEN}`);
    console.warn("Задай CONNECTOR_TOKEN в Railway Variables, чтобы токен не менялся.");
  }
});

function shutdown(signal) {
  console.log(`Получен ${signal}, останавливаюсь...`);
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
