import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { Client, neon } from "@neondatabase/serverless";
import {
  createAuthServer,
  extractNeonAuthCookies,
  handleAuthProxyRequest,
  NEON_AUTH_COOKIE_PREFIX,
  NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME,
  NEON_AUTH_SESSION_COOKIE_NAME,
  NEON_AUTH_SESSION_DATA_COOKIE_NAME,
  resolveNeonAuthLogging,
  serializeSetCookie
} from "@neon/auth/server";

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8080);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_PDF_PAGES = 5;
const MIN_PDF_TEXT_CHARS = 20;
const PLACEHOLDER_VALUES = new Set([
  "",
  "your_groq_api_key_here",
  "your_neon_database_url_here",
  "postgresql://user:password@your-neon-host.neon.tech/neondb",
  "your_neon_auth_base_url_here",
  "https://ep-xxxx.neonauth.us-east-1.aws.neon.tech/neondb/auth",
  "your_neon_auth_cookie_secret_here"
]);
const MISSING_GROQ = "AI features need server-side configuration. Add GROQ_API_KEY to the server environment; typed tools and local storage remain available.";
const MISSING_DATABASE = "Neon storage needs server-side configuration. Add DATABASE_URL to the server environment; local storage remains available.";
const MISSING_AUTH = "Neon sign-in needs server-side configuration. Add NEON_AUTH_BASE_URL and NEON_AUTH_COOKIE_SECRET to the server environment.";
const GROQ_CHAT_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS_ENDPOINT = "https://api.groq.com/openai/v1/models";
const DEFAULT_GROQ_CHAT_MODEL = "openai/gpt-oss-20b";
const DEFAULT_GROQ_VISION_MODEL = "qwen/qwen3.8-27b";
const DEFAULT_GROQ_STT_MODEL = "whisper-large-v3-turbo";
const MODELS_CACHE_MS = 10 * 60_000;
const MODELS_TIMEOUT_MS = 3_000;
const MODELS_BACKOFF_BASE_MS = 30_000;
const MODELS_BACKOFF_MAX_MS = 5 * 60_000;
let groqModelsCache = { at: 0, ids: new Set() };
let groqModelsFailure = { attempts: 0, until: 0 };
let groqModelsRefresh = null;

const AI_ERROR_META = Object.freeze({
  AUTHENTICATION_FAILED: { category: "authentication", status: 502, message: "AI provider authentication failed. Check the server-side GROQ_API_KEY." },
  RATE_LIMITED: { category: "rate_limit", status: 429, message: "VOX has reached the AI usage limit. Try again later." },
  MODEL_UNAVAILABLE: { category: "model", status: 502, message: "The configured AI model is unavailable." },
  REQUEST_REJECTED: { category: "request_format", status: 502, message: "The AI provider rejected the request format." },
  PROVIDER_UNAVAILABLE: { category: "provider", status: 502, message: "The AI provider is temporarily unavailable." },
  AI_PROVIDER_ERROR: { category: "provider", status: 502, message: "AI provider request failed." },
  NETWORK_ERROR: { category: "network", status: 502, message: "VOX could not reach the AI provider. Check server network access." },
  EMPTY_RESPONSE: { category: "provider", status: 502, message: "AI provider returned an empty response." },
  INVALID_JSON: { category: "response_format", status: 502, message: "AI provider returned an invalid response format." }
});
const ALLOWED_AI_ERROR_CODES = new Set(Object.keys(AI_ERROR_META));
const AI_ERROR_DEFAULTS = Object.freeze({
  authentication: "AUTHENTICATION_FAILED",
  rate_limit: "RATE_LIMITED",
  model: "MODEL_UNAVAILABLE",
  request_format: "REQUEST_REJECTED",
  provider: "AI_PROVIDER_ERROR",
  network: "NETWORK_ERROR",
  response_format: "INVALID_JSON"
});

function isConfigured(value) {
  return typeof value === "string" && Boolean(value.trim()) && !PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
}
function groqReady() { return isConfigured(process.env.GROQ_API_KEY); }
function neonReady() { return isConfigured(process.env.DATABASE_URL); }
function neonAuthReady() { return isConfigured(process.env.NEON_AUTH_BASE_URL) && isConfigured(process.env.NEON_AUTH_COOKIE_SECRET); }

function configuredModel(value, fallback) {
  return isConfigured(value) ? String(value).trim() : fallback;
}

async function refreshGroqModels() {
  try {
    const response = await fetch(GROQ_MODELS_ENDPOINT, {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error("model catalog unavailable");
    const data = await response.json();
    const ids = new Set((data.data || []).map(model => model.id).filter(Boolean));
    if (!ids.size) throw new Error("model catalog empty");
    groqModelsCache = { at: Date.now(), ids };
    groqModelsFailure = { attempts: 0, until: 0 };
    return ids;
  } catch {
    const attempts = Math.min(groqModelsFailure.attempts + 1, 5);
    const delay = Math.min(MODELS_BACKOFF_BASE_MS * (2 ** (attempts - 1)), MODELS_BACKOFF_MAX_MS);
    groqModelsFailure = { attempts, until: Date.now() + delay };
    return null;
  }
}

async function groqSupportedModels() {
  if (!groqReady()) return null;
  const now = Date.now();
  if (groqModelsCache.ids.size && now - groqModelsCache.at < MODELS_CACHE_MS) return groqModelsCache.ids;
  if (now < groqModelsFailure.until) return null;
  if (!groqModelsRefresh) {
    groqModelsRefresh = refreshGroqModels().finally(() => {
      groqModelsRefresh = null;
    });
  }
  return groqModelsRefresh;
}

function aiFailure(category, code) {
  const fallbackCode = AI_ERROR_DEFAULTS[category] || "AI_PROVIDER_ERROR";
  const safeCode = ALLOWED_AI_ERROR_CODES.has(code) ? code : fallbackCode;
  const meta = AI_ERROR_META[safeCode];
  return { category: meta.category, code: safeCode, status: meta.status, message: meta.message };
}

function groqErrorInfo(status, bodyText) {
  let providerCode = null;
  let providerMessage = "";
  try {
    const data = JSON.parse(bodyText);
    providerCode = data?.error?.code || null;
    providerMessage = String(data?.error?.message || "");
  } catch {}
  const signature = `${providerCode || ""} ${providerMessage}`.toLowerCase();
  if (status === 401 || signature.includes("invalid_api_key") || signature.includes("invalid authorization")) {
    return aiFailure("authentication", "AUTHENTICATION_FAILED");
  }
  if (status === 429 || signature.includes("rate_limit") || signature.includes("quota")) {
    return aiFailure("rate_limit", "RATE_LIMITED");
  }
  if (status === 404 || providerCode === "model_not_found" || providerCode === "model_decommissioned" || providerCode === "model_permission_blocked_org" || providerCode === "model_permission_blocked_project" || signature.includes("model_decommissioned") || signature.includes("model_permission_blocked_org") || signature.includes("model_permission_blocked_project") || signature.includes("does not exist") || signature.includes("do not have access")) {
    return aiFailure("model", "MODEL_UNAVAILABLE");
  }
  if (status === 400 || signature.includes("invalid_request") || signature.includes("image_url") || signature.includes("unsupported")) {
    return aiFailure("request_format", "REQUEST_REJECTED");
  }
  if (status >= 500) return aiFailure("provider", "PROVIDER_UNAVAILABLE");
  return aiFailure("provider", "AI_PROVIDER_ERROR");
}

function groqFailure(error) {
  const info = error?.groq;
  if (!info) return aiFailure("network", "NETWORK_ERROR");
  const category = ALLOWED_AI_ERROR_CODES.has(info.code) ? AI_ERROR_META[info.code].category : (Object.prototype.hasOwnProperty.call(AI_ERROR_DEFAULTS, info.category) ? info.category : "provider");
  return aiFailure(category, ALLOWED_AI_ERROR_CODES.has(info.code) ? info.code : AI_ERROR_DEFAULTS[category]);
}

function groqErrorResponse(res, error, context) {
  const info = groqFailure(error);
  console.error(`${context}: category=${info.category} code=${info.code}`);
  return res.status(info.status).json({ error: info.message, code: info.code, category: info.category });
}

async function groqChatCompletion({ model, messages, responseFormat = true, temperature = 0.1 }) {
  let response;
  try {
    response = await fetch(GROQ_CHAT_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature,
        ...(responseFormat ? { response_format: { type: "json_object" } } : {}),
        messages
      })
    });
  } catch {
    const error = new Error("AI provider network error");
    error.groq = aiFailure("network", "NETWORK_ERROR");
    throw error;
  }
  if (!response.ok) {
    const info = groqErrorInfo(response.status, await response.text());
    const error = new Error(info.message);
    error.groq = info;
    throw error;
  }
  let payload;
  try { payload = await response.json(); } catch (parseError) {
    const error = new Error("AI provider response error");
    const jsonSyntaxError = parseError instanceof SyntaxError || parseError?.name === "SyntaxError";
    error.groq = jsonSyntaxError ? aiFailure("response_format", "INVALID_JSON") : aiFailure("network", "NETWORK_ERROR");
    throw error;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.choices)) {
    const error = new Error("AI provider returned an invalid response envelope");
    error.groq = aiFailure("response_format", "INVALID_JSON");
    throw error;
  }
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    const error = new Error("AI provider returned an empty response");
    error.groq = aiFailure("provider", "EMPTY_RESPONSE");
    throw error;
  }
  return { content, model: payload.model || model };
}

function parseGroqJson(content) {
  try { return extractJson(content); } catch {
    const error = new Error("AI provider returned invalid JSON");
    error.groq = aiFailure("response_format", "INVALID_JSON");
    throw error;
  }
}

async function groqChatWithModelFallback({ configured, fallback, messages, responseFormat = true, temperature = 0.1 }) {
  const supported = await groqSupportedModels();
  const selectedModel = configuredModel(configured, fallback);
  let model = selectedModel;
  if (supported && supported.size && !supported.has(model) && supported.has(fallback)) model = fallback;
  try {
    const result = await groqChatCompletion({ model, messages, responseFormat, temperature });
    return { ...result, fallbackUsed: model !== selectedModel };
  } catch (error) {
    const retryableModelError = error.groq?.category === "model" && model !== fallback && (!supported || supported.has(fallback));
    if (retryableModelError) {
      const result = await groqChatCompletion({ model: fallback, messages, responseFormat, temperature });
      return { ...result, fallbackUsed: true };
    }
    throw error;
  }
}

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdn.jsdelivr.net", "blob:"],
      workerSrc: ["'self'", "blob:"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      imgSrc: ["'self'", "data:", "blob:"],
      connectSrc: ["'self'", "https://cdn.jsdelivr.net", "https://api.groq.com"],
      mediaSrc: ["'self'", "blob:"],
      fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"]
    }
  }
}));
app.use(express.json({ limit: "12mb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false }));

const authRequestStorage = new AsyncLocalStorage();
const authLog = resolveNeonAuthLogging({ logLevel: "silent" });
let neonSql = null;
let neonAuth = null;
let projectConfigCheck = { at: 0, ready: false };

function database() {
  if (!neonReady()) return null;
  if (!neonSql) neonSql = neon(process.env.DATABASE_URL);
  return neonSql;
}

function authProxyConfig() {
  return {
    baseUrl: process.env.NEON_AUTH_BASE_URL,
    cookieSecret: process.env.NEON_AUTH_COOKIE_SECRET,
    sameSite: "lax",
    log: authLog
  };
}

function authServer() {
  if (!neonAuthReady()) return null;
  if (!neonAuth) {
    neonAuth = createAuthServer({
      baseUrl: process.env.NEON_AUTH_BASE_URL,
      cookieSecret: process.env.NEON_AUTH_COOKIE_SECRET,
      context: createExpressAuthContext,
      sameSite: "lax",
      log: authLog
    });
  }
  return neonAuth;
}

async function neonAuthProjectReady() {
  if (!neonReady()) return false;
  const now = Date.now();
  if (now - projectConfigCheck.at < 60_000) return projectConfigCheck.ready;
  try {
    const rows = await database()`SELECT 1 FROM neon_auth.project_config LIMIT 1`;
    projectConfigCheck.ready = rows.length > 0;
  } catch {
    projectConfigCheck.ready = false;
  }
  projectConfigCheck.at = now;
  return projectConfigCheck.ready;
}

function fetchRequestFromExpress(req) {
  const origin = `${req.protocol}://${req.get("host") || "localhost"}`;
  const url = new URL(req.originalUrl || req.url, origin);
  const headers = new Headers();
  const skipHeaders = new Set(["host", "connection", "content-length", "accept-encoding"]);
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || skipHeaders.has(name.toLowerCase())) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set("cookie", extractNeonAuthCookies(req.headers.cookie || ""));
  const method = String(req.method || "GET").toUpperCase();
  const options = { method, headers };
  if (!["GET", "HEAD"].includes(method)) {
    const payload = req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : "";
    if (payload) {
      headers.set("content-type", "application/json");
      options.body = payload;
    }
  }
  return new Request(url, options);
}

function createExpressAuthContext() {
  const store = authRequestStorage.getStore();
  if (!store) throw new Error("Neon Auth request context is unavailable.");
  const { req, res } = store;
  return {
    getCookies: () => extractNeonAuthCookies(req.headers.cookie || ""),
    setCookie: (name, value, options) => {
      res.append("Set-Cookie", serializeSetCookie({ name, value, ...options }));
    },
    getHeader: (name) => {
      const value = req.headers[String(name).toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value[0] ?? null : value;
    },
    getOrigin: () => req.get("origin") || `${req.protocol}://${req.get("host") || "localhost"}`,
    getFramework: () => "express"
  };
}

async function currentNeonUser(req, res) {
  if (!neonAuthReady()) return null;
  try {
    const server = authServer();
    if (!server) return null;
    const request = fetchRequestFromExpress(req);
    return await authRequestStorage.run({ req, res, request }, async () => {
      const { data, error } = await server.getSession();
      if (error || !data?.session || !data?.user?.id) return null;
      return {
        id: String(data.user.id),
        name: typeof data.user.name === "string" ? data.user.name.slice(0, 120) : "",
        email: typeof data.user.email === "string" ? data.user.email.slice(0, 200) : ""
      };
    });
  } catch (error) {
    console.error("Neon Auth session check failed:", error.message);
    return null;
  }
}

app.get("/api/health", async (_req, res) => {
  const aiConfigured = groqReady();
  const databaseConfigured = neonReady();
  const authConfigured = neonAuthReady();
  const authProjectConfigured = await neonAuthProjectReady();
  res.json({
    ok: true,
    service: "vox-access-api",
    aiConfigured,
    aiStatus: aiConfigured ? "configured" : "unconfigured",
    neonConfigured: databaseConfigured,
    neonAuthConfigured: authConfigured,
    neonAuthProjectConfigured: authProjectConfigured,
    neonStatus: databaseConfigured
      ? "database URL present; sign in to enable per-account cloud sync"
      : "local mode; add DATABASE_URL only when the app is ready for cloud sync",
    neonAuthStatus: !authConfigured
      ? "sign-in unavailable; add Neon Auth base URL and cookie secret when ready"
      : authProjectConfigured
        ? "managed sign-in configured"
        : "Managed Better Auth has no project config for this branch; re-enable it in the Neon Console"
  });
});

function sendUpstreamResponse(res, upstream) {
  const setCookies = typeof upstream.headers.getSetCookie === "function"
    ? upstream.headers.getSetCookie()
    : (upstream.headers.get("set-cookie") ? [upstream.headers.get("set-cookie")] : []);
  if (setCookies.length) res.setHeader("Set-Cookie", setCookies);
  const location = upstream.headers.get("location");
  if (location) res.setHeader("Location", location);
  const contentType = upstream.headers.get("content-type");
  if (contentType) res.setHeader("Content-Type", contentType);
  res.status(upstream.status);
  return upstream.text().then(text => text ? res.send(text) : res.end());
}

const LEGACY_AUTH_CHALLENGE_COOKIE = "__Secure-neon-auth.session_challange";

function clearNeonAuthCookies(req, res) {
  const names = new Set([
    NEON_AUTH_SESSION_COOKIE_NAME,
    NEON_AUTH_SESSION_DATA_COOKIE_NAME,
    NEON_AUTH_SESSION_CHALLENGE_COOKIE_NAME,
    LEGACY_AUTH_CHALLENGE_COOKIE
  ]);
  for (const part of String(req.headers.cookie || "").split(";")) {
    const name = part.trim().split("=")[0];
    if (name && name.startsWith(NEON_AUTH_COOKIE_PREFIX)) names.add(name);
  }
  for (const name of names) {
    res.append("Set-Cookie", serializeSetCookie({
      name,
      value: "",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: 0
    }));
  }
}

async function revokeNeonAuthSession(req) {
  if (!neonAuthReady()) return;
  const cookie = extractNeonAuthCookies(req.headers.cookie || "");
  if (!cookie) return;
  const baseUrl = process.env.NEON_AUTH_BASE_URL.replace(/\/+$/, "");
  const headers = new Headers({
    "content-type": "application/json",
    cookie,
    origin: req.get("origin") || `${req.protocol}://${req.get("host") || "localhost"}`
  });
  try {
    await fetch(`${baseUrl}/sign-out`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(3000)
    });
  } catch {
    // A deleted or unreachable account must not block local sign-out.
  }
}

async function handleSignOut(req, res) {
  await revokeNeonAuthSession(req);
  clearNeonAuthCookies(req, res);
  return res.status(200).json({
    ok: true,
    signedOut: true,
    storage: "local",
    message: "Signed out locally. Any stale Neon Auth cookie was cleared."
  });
}

function upstreamErrorMessage(text) {
  try {
    const parsed = JSON.parse(text);
    return String(parsed?.message || parsed?.error?.message || parsed?.error || "");
  } catch {
    return String(text || "");
  }
}

async function respondWithUpstream(res, upstream) {
  if (upstream.status === 404) {
    const text = await upstream.text();
    if (/project config not found/i.test(upstreamErrorMessage(text))) {
      return res.status(503).json({
        error: "Neon Auth is enabled in VOX but has no project configuration for this database branch. Re-enable Managed Better Auth in the Neon Console, copy the current Auth URL into NEON_AUTH_BASE_URL, and restart VOX.",
        code: "NEON_AUTH_PROJECT_CONFIG_MISSING"
      });
    }
    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("Content-Type", contentType);
    res.status(upstream.status);
    return text ? res.send(text) : res.end();
  }
  return sendUpstreamResponse(res, upstream);
}

app.all("/api/auth/*", async (req, res) => {
  const path = String(req.params[0] || "").replace(/^\/+|\/+$/g, "");
  if (!path) return res.status(400).json({ error: "Unsupported Neon Auth request." });
  if (path === "sign-out") return handleSignOut(req, res);
  if (!neonAuthReady()) return res.status(503).json({ error: MISSING_AUTH });
  try {
    const upstream = await handleAuthProxyRequest({
      ...authProxyConfig(),
      request: fetchRequestFromExpress(req),
      path
    });
    return await respondWithUpstream(res, upstream);
  } catch (error) {
    console.error("Neon Auth proxy:", error.message);
    return res.status(502).json({ error: "Neon sign-in is temporarily unavailable." });
  }
});

app.get("/api/session", async (req, res) => {
  const databaseConfigured = neonReady();
  const authConfigured = neonAuthReady();
  const cookieHeader = String(req.headers.cookie || "");
  const authProjectConfigured = await neonAuthProjectReady();
  const user = await currentNeonUser(req, res);
  const authenticated = Boolean(user && databaseConfigured);
  res.json({
    ok: true,
    databaseConfigured,
    authConfigured,
    authProjectConfigured,
    cloudReady: databaseConfigured && authConfigured,
    authenticated,
    user: authenticated ? user : null,
    storage: authenticated ? "neon" : "local",
    authCookiePresent: cookieHeader.includes(NEON_AUTH_SESSION_COOKIE_NAME),
    sessionDataCookiePresent: cookieHeader.includes(NEON_AUTH_SESSION_DATA_COOKIE_NAME),
    sessionStamp: authenticated ? authSessionStamp(req) : "",
    sessionStampSupported: true
  });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOUD_WORKSPACES = ["general", "farm", "access", "fix"];
const CLOUD_PROFILES = new Set(["standard", "blind", "elderly"]);
const CLOUD_LANGUAGES = new Set(["English", "Hindi", "Kannada", "Tamil", "Telugu", "Malayalam", "Marathi", "Bengali"]);

function cleanCloudText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function cloudChoice(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}
function normalizeCloudSnapshot(body) {
  const source = body && typeof body === "object" ? body : {};
  const incomingProfile = source.profile && typeof source.profile === "object" ? source.profile : {};
  const prefs = source.settings && typeof source.settings === "object" ? source.settings : {};
  const profile = {
    profile: cloudChoice(incomingProfile.profile, CLOUD_PROFILES, "standard"),
    displayName: cleanCloudText(incomingProfile.displayName, 80) || null
  };
  const rate = Number(prefs.rate);
  const settings = {
    profile: cloudChoice(prefs.profile, CLOUD_PROFILES, profile.profile),
    rate: Number.isFinite(rate) ? Math.min(1.35, Math.max(0.65, rate)) : 0.95,
    large: Boolean(prefs.large),
    contrast: Boolean(prefs.contrast),
    motion: Boolean(prefs.motion),
    autoSpeak: Boolean(prefs.autoSpeak),
    language: cloudChoice(prefs.language, CLOUD_LANGUAGES, "English"),
    theme: cloudChoice(prefs.theme, new Set(["light", "dark"]), "dark")
  };

  const reminders = (Array.isArray(source.reminders) ? source.reminders.slice(0, 200) : []).map(item => {
    const title = cleanCloudText(item?.title, 120);
    const when = typeof item?.when === "string" ? item.when : "";
    const date = new Date(when);
    if (!title || !when || Number.isNaN(date.getTime())) return null;
    return {
      id: UUID_RE.test(String(item.id || "")) ? String(item.id) : randomUUID(),
      title,
      due_at: date.toISOString(),
      notified: Boolean(item.notified)
    };
  }).filter(Boolean);

  const contacts = (Array.isArray(source.contacts) ? source.contacts.slice(0, 200) : []).map(item => {
    const name = cleanCloudText(item?.name, 80);
    const phone = cleanCloudText(item?.phone, 40);
    if (!name || !phone) return null;
    return {
      id: UUID_RE.test(String(item.id || "")) ? String(item.id) : randomUUID(),
      name,
      phone
    };
  }).filter(Boolean);

  const conversations = [];
  for (const workspace of CLOUD_WORKSPACES) {
    const list = source.histories && Array.isArray(source.histories[workspace]) ? source.histories[workspace].slice(-60) : [];
    for (const item of list) {
      const role = item?.role === "user" || item?.role === "assistant" ? item.role : null;
      const content = cleanCloudText(item?.content, 4000);
      if (!role || !content) continue;
      conversations.push({ workspace, role, content, position: conversations.length });
    }
  }
  return { profile, settings, reminders, contacts, conversations };
}

async function requireNeonUser(req, res) {
  if (!neonReady()) {
    res.status(503).json({ error: MISSING_DATABASE });
    return null;
  }
  if (!neonAuthReady()) {
    res.status(503).json({ error: MISSING_AUTH });
    return null;
  }
  const user = await currentNeonUser(req, res);
  if (!user || !UUID_RE.test(user.id)) {
    res.status(401).json({ error: "Sign in with Neon to use cloud storage. Local mode remains available." });
    return null;
  }
  return user;
}

function authSessionStamp(req) {
  const cookies = String(extractNeonAuthCookies(req.headers.cookie || ""));
  const sessionCookie = cookies.split(";").map(part => part.trim()).find(part => part.startsWith(`${NEON_AUTH_SESSION_COOKIE_NAME}=`));
  const basis = sessionCookie ? sessionCookie.slice(NEON_AUTH_SESSION_COOKIE_NAME.length + 1) : cookies;
  return basis ? createHash("sha256").update(basis).digest("hex") : "";
}

function rejectUnboundCloudWrite(req, res, user) {
  const expectedUserId = typeof req.body?.expectedUserId === "string" ? req.body.expectedUserId : "";
  const expectedSession = typeof req.body?.expectedSession === "string" ? req.body.expectedSession : "";
  const sessionStamp = authSessionStamp(req);
  if (!UUID_RE.test(expectedUserId) || !expectedSession || !sessionStamp) {
    res.status(409).json({ error: "This browser tab is out of date. Reload VOX to continue cloud saving. Your data is still saved in this browser.", code: "CLIENT_RELOAD_REQUIRED" });
    return false;
  }
  if (expectedUserId !== user.id || expectedSession !== sessionStamp) {
    res.status(409).json({ error: "Cloud save paused while VOX refreshes your sign-in. Reload VOX data if saving does not resume.", code: "SESSION_MISMATCH" });
    return false;
  }
  return true;
}

function postgresUnavailable(res, error) {
  console.error("Neon storage error:", error.message);
  return res.status(503).json({ error: "Neon storage could not save your changes. Your data is still saved in this browser; try again shortly." });
}

async function cloudRequestStartedAt(sql) {
  const rows = await sql`SELECT now() AS started_at`;
  const value = rows[0]?.started_at;
  return value ? new Date(value).toISOString() : new Date().toISOString();
}

const CLEAR_MARKER_GUARD_SQL = `(
  NOT EXISTS (SELECT 1 FROM public.vox_settings s WHERE s.user_id = $1::uuid)
  OR COALESCE((SELECT s.prefs->'__voxClear'->>'at' FROM public.vox_settings s WHERE s.user_id = $1::uuid), '') = ''
  OR (SELECT (s.prefs->'__voxClear'->>'at')::timestamptz FROM public.vox_settings s WHERE s.user_id = $1::uuid) <= $2::timestamptz
)`;
const CLEAR_PENDING_STALE_SECONDS = 300;

async function neonTransaction(callback) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    const result = await callback(client);
    if (result?.clearPending) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return result;
    }
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Neon transaction rollback failed:", rollbackError.message);
      }
    }
    throw error;
  } finally {
    try {
      await client.end();
    } catch (endError) {
      console.error("Neon client close failed:", endError.message);
    }
  }
}

function publicCloudPrefs(prefs) {
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return {};
  const { __voxClear, ...rest } = prefs;
  return rest;
}

app.get("/api/state", async (req, res) => {
  const user = await requireNeonUser(req, res);
  if (!user) return;
  try {
    const sql = database();
    const [profileRows, settingRows, reminderRows, contactRows, conversationRows] = await Promise.all([
      sql`SELECT profile, display_name FROM public.vox_profiles WHERE user_id = ${user.id}::uuid`,
      sql`SELECT prefs FROM public.vox_settings WHERE user_id = ${user.id}::uuid`,
      sql`SELECT id, title, due_at, notified FROM public.vox_reminders WHERE user_id = ${user.id}::uuid ORDER BY due_at, id`,
      sql`SELECT id, name, phone FROM public.vox_contacts WHERE user_id = ${user.id}::uuid ORDER BY created_at, id`,
      sql`SELECT workspace, role, content FROM public.vox_conversations WHERE user_id = ${user.id}::uuid ORDER BY position LIMIT 240`
    ]);
    const histories = Object.fromEntries(CLOUD_WORKSPACES.map(workspace => [workspace, []]));
    for (const row of conversationRows) {
      if (histories[row.workspace]) histories[row.workspace].push({ role: row.role, content: row.content });
    }
    return res.json({
      ok: true,
      storage: "neon",
      sessionStampSupported: true,
      user: user,
      state: {
        profile: profileRows[0]
          ? { profile: profileRows[0].profile, displayName: profileRows[0].display_name || "" }
          : { profile: "standard", displayName: "" },
        settings: publicCloudPrefs(settingRows[0]?.prefs),
        reminders: reminderRows.map(row => ({
          id: String(row.id),
          title: row.title,
          when: new Date(row.due_at).toISOString(),
          notified: Boolean(row.notified)
        })),
        contacts: contactRows.map(row => ({ id: String(row.id), name: row.name, phone: row.phone })),
        histories
      }
    });
  } catch (error) {
    return postgresUnavailable(res, error);
  }
});

app.put("/api/state", async (req, res) => {
  const user = await requireNeonUser(req, res);
  if (!user) return;
  if (!rejectUnboundCloudWrite(req, res, user)) return;
  const snapshot = normalizeCloudSnapshot(req.body);
  try {
    const sql = database();
    const startedAt = await cloudRequestStartedAt(sql);
    const guard = CLEAR_MARKER_GUARD_SQL;
    const result = await neonTransaction(async client => {
      const [guardRows] = (await client.query(
        `SELECT prefs->'__voxClear'->>'pending' AS pending,
                COALESCE((prefs->'__voxClear'->>'at')::timestamptz < now() - ($2::int * interval '1 second'), true) AS stale_pending
           FROM public.vox_settings WHERE user_id = $1::uuid FOR UPDATE`,
        [user.id, CLEAR_PENDING_STALE_SECONDS]
      )).rows;
      if (guardRows?.pending && !guardRows.stale_pending) return { clearPending: true };
      if (guardRows?.pending && guardRows.stale_pending) {
        await client.query(
          `UPDATE public.vox_settings
              SET prefs = jsonb_set(prefs, '{__voxClear}', (prefs->'__voxClear') - 'pending'), updated_at = now()
            WHERE user_id = $1::uuid AND prefs->'__voxClear'->>'pending' = $2::text`,
          [user.id, guardRows.pending]
        );
      }
      await client.query(
        `INSERT INTO public.vox_settings (user_id, prefs)
         VALUES ($1::uuid, '{}'::jsonb)
         ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id`,
        [user.id]
      );
      await client.query(
        `INSERT INTO public.vox_profiles (user_id, profile, display_name)
         SELECT $1::uuid, $3::text, $4::text
         WHERE ${guard}
         ON CONFLICT (user_id) DO UPDATE SET profile = EXCLUDED.profile, display_name = EXCLUDED.display_name, updated_at = now()
         WHERE ${guard}`,
        [user.id, startedAt, snapshot.profile.profile, snapshot.profile.displayName]
      );
      await client.query(
        `INSERT INTO public.vox_settings (user_id, prefs)
         VALUES ($1::uuid, $3::jsonb)
         ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs || jsonb_build_object('__voxClear', public.vox_settings.prefs->'__voxClear'), updated_at = now()
         WHERE ${guard}`,
        [user.id, startedAt, JSON.stringify(snapshot.settings)]
      );
      await client.query(`DELETE FROM public.vox_reminders WHERE user_id = $1::uuid AND ${guard}`, [user.id, startedAt]);
      if (snapshot.reminders.length) {
        await client.query(
          `INSERT INTO public.vox_reminders (user_id, id, title, due_at, notified)
           SELECT $1::uuid, x.id, x.title, x.due_at::timestamptz, x.notified
           FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, title text, due_at text, notified boolean)
           WHERE ${guard}`,
          [user.id, startedAt, JSON.stringify(snapshot.reminders)]
        );
      }
      await client.query(`DELETE FROM public.vox_contacts WHERE user_id = $1::uuid AND ${guard}`, [user.id, startedAt]);
      if (snapshot.contacts.length) {
        await client.query(
          `INSERT INTO public.vox_contacts (user_id, id, name, phone)
           SELECT $1::uuid, x.id, x.name, x.phone
           FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, name text, phone text)
           WHERE ${guard}`,
          [user.id, startedAt, JSON.stringify(snapshot.contacts)]
        );
      }
      await client.query(`DELETE FROM public.vox_conversations WHERE user_id = $1::uuid AND ${guard}`, [user.id, startedAt]);
      if (snapshot.conversations.length) {
        await client.query(
          `INSERT INTO public.vox_conversations (user_id, workspace, role, content, position)
           SELECT $1::uuid, x.workspace, x.role, x.content, x.position
           FROM jsonb_to_recordset($3::jsonb) AS x(workspace text, role text, content text, position integer)
           WHERE ${guard}`,
          [user.id, startedAt, JSON.stringify(snapshot.conversations)]
        );
      }
      const [allowedRows] = (await client.query(`SELECT ${guard} AS allowed`, [user.id, startedAt])).rows;
      return { allowed: !!allowedRows?.allowed };
    });
    if (result?.clearPending || !result?.allowed) {
      return res.status(409).json({ error: "A cloud clear is still finishing. Reload VOX data before saving again.", code: "CLEAR_IN_PROGRESS" });
    }
    return res.json({ ok: true, storage: "neon", savedAt: new Date().toISOString() });
  } catch (error) {
    return postgresUnavailable(res, error);
  }
});

app.delete("/api/state", async (req, res) => {
  const user = await requireNeonUser(req, res);
  if (!user) return;
  if (!rejectUnboundCloudWrite(req, res, user)) return;
  const clearId = randomUUID();
  let sql = null;
  try {
    sql = database();
    await sql`INSERT INTO public.vox_settings (user_id, prefs)
              VALUES (${user.id}::uuid, jsonb_build_object('__voxClear', jsonb_build_object('at', clock_timestamp()::text, 'pending', ${clearId}::text)))
              ON CONFLICT (user_id) DO UPDATE SET prefs = jsonb_set(
                COALESCE(public.vox_settings.prefs, '{}'::jsonb),
                '{__voxClear}',
                jsonb_build_object(
                  'at', greatest(clock_timestamp(), (public.vox_settings.prefs->'__voxClear'->>'at')::timestamptz)::text,
                  'pending', ${clearId}::text
                )
              ), updated_at = now()`;
    const finalization = await neonTransaction(async client => {
      const markerResult = await client.query(
        `UPDATE public.vox_settings
         SET prefs = jsonb_build_object('__voxClear', jsonb_build_object('at', greatest(clock_timestamp(), (prefs->'__voxClear'->>'at')::timestamptz)::text)), updated_at = now()
         WHERE user_id = $1::uuid AND prefs->'__voxClear'->>'pending' = $2::text
         RETURNING user_id`,
        [user.id, clearId]
      );
      if (!markerResult.rowCount) return { superseded: true };
      await client.query(`DELETE FROM public.vox_profiles WHERE user_id = $1::uuid`, [user.id]);
      await client.query(`DELETE FROM public.vox_reminders WHERE user_id = $1::uuid`, [user.id]);
      await client.query(`DELETE FROM public.vox_contacts WHERE user_id = $1::uuid`, [user.id]);
      await client.query(`DELETE FROM public.vox_conversations WHERE user_id = $1::uuid`, [user.id]);
      return { finalized: true };
    });
    if (finalization?.superseded) {
      return res.status(409).json({ error: "A newer cloud clear superseded this request. No cloud data was deleted by this request.", code: "CLEAR_SUPERSEDED" });
    }
    return res.json({ ok: true, storage: "neon" });
  } catch (error) {
    if (sql) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await sql`UPDATE public.vox_settings
                    SET prefs = jsonb_set(prefs, '{__voxClear}', (prefs->'__voxClear') - 'pending'), updated_at = now()
                    WHERE user_id = ${user.id}::uuid AND prefs->'__voxClear'->>'pending' = ${clearId}::text
                    RETURNING user_id`;
          break;
        } catch (cleanupError) {
          if (attempt === 2) console.error("Neon clear-marker cleanup failed:", cleanupError.message);
          else await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    }
    return postgresUnavailable(res, error);
  }
});

const TASK_PROMPTS = {
  document: `You are VOX Access, an accessibility assistant. Carefully read the supplied document image. Return a concise, plain-language explanation. Extract only clearly supported facts: document type, issuer, recipient if visible, important dates, amounts with labels, actions, contact details, and warnings. Never guess. If a field is unclear, say "unclear". Distinguish bill total from previous balance, tax, fees and penalties. Return valid JSON with keys: title, summary, importantFacts (array of {label,value,confidence}), actions (array), uncertainties (array), safetyNote.`,
  medicine: `You are an accessibility assistant reading medicine packaging. Transcribe only visible text and identify product name, strength, dosage text exactly as printed, expiry date, manufacturer and warnings if legible. Do NOT recommend a dose, infer a schedule, or advise taking medicine. If uncertain, say so prominently and tell the user to verify with a pharmacist or clinician. Return valid JSON with keys: product, visibleText, strength, printedDirections, expiry, warnings, uncertainties, safetyNote.`,
  object: `Describe the visible objects in this image for a blind or low-vision user. Prioritize the main object, its position, distinguishing features, and any safety-relevant context. Do not claim certainty when the image is ambiguous. Return valid JSON with keys: description, objects (array), spatialHints (array), uncertainties (array), safetyNote.`,
  currency: `Inspect the image for Indian currency. Identify denomination only if the note is clearly visible. Do not infer authenticity or guarantee genuineness. Return valid JSON with keys: denomination, currency, visualEvidence, confidence, limitations, safetyNote.`,
  scene: `Describe this scene for a blind or low-vision user. Give a short overview, then nearby visible objects, signs, entrances, stairs or obstacles if clearly visible. Do not provide navigation guarantees or tell the user it is safe to move. Return valid JSON with keys: overview, visibleDetails (array), possibleHazards (array), signs (array), uncertainties (array), safetyNote.`,
  expiry: `Read visible product packaging and locate printed expiry or best-before information. Do not calculate or guess missing dates. Return valid JSON with keys: product, printedExpiry, printedBatch, visibleText, uncertainties, safetyNote.`
};

function extractJson(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try { return JSON.parse(cleaned); } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("AI provider returned invalid JSON");
  }
}

app.post("/api/analyze-image", async (req, res) => {
  const { image, mimeType, task = "document", language = "English" } = req.body || {};
  const imageMatch = typeof image === "string" ? image.match(/^data:(image\/(?:jpeg|png|webp));base64,/i) : null;
  if (!imageMatch) return res.status(400).json({ error: "A JPG, PNG or WEBP base64 image data URL is required." });
  if (!TASK_PROMPTS[task]) return res.status(400).json({ error: "Unsupported analysis task." });
  const estimatedBytes = Math.floor(image.length * 0.75);
  if (estimatedBytes > MAX_IMAGE_BYTES) return res.status(413).json({ error: "Image is too large. Please use an image under 8 MB." });
  if (!groqReady()) {
    return res.status(503).json({ error: MISSING_GROQ });
  }

  try {
    const { content, model, fallbackUsed } = await groqChatWithModelFallback({
      configured: process.env.GROQ_VISION_MODEL,
      fallback: DEFAULT_GROQ_VISION_MODEL,
      responseFormat: false,
      messages: [
        { role: "system", content: `${TASK_PROMPTS[task]} Respond in ${language} where appropriate, but preserve names, numbers and dates exactly as seen.` },
        { role: "user", content: [
          { type: "text", text: `Analyze this image for task: ${task}. Be conservative and explicit about uncertainty.` },
          { type: "image_url", image_url: { url: image, detail: "high" } }
        ]}
      ]
    });
    return res.json({ ok: true, task, model, fallbackUsed, result: parseGroqJson(content) });
  } catch (error) {
    return groqErrorResponse(res, error, "Image analysis");
  }
});


const VOX_LANGUAGES = new Set(["English","Hindi","Kannada","Tamil","Telugu","Malayalam","Marathi","Bengali"]);
const VOX_SYSTEM = `You are VOX, a careful multilingual accessibility assistant for blind, low-vision and older adults. Be concise, concrete and respectful. Never invent information; state uncertainty. Never diagnose, prescribe, calculate medication doses, guarantee currency authenticity, direct a person through hazardous navigation, execute payments, or send messages.`;

const DOC_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_DOC_TEXT_CHARS = 20000;
const DOCUMENT_EXPLAINER_PROMPT = `You are VOX Access, a careful document explainer for blind, low-vision and older adults. Explain the supplied document image or pasted text in plain language. Use only information clearly supported by the document. Never guess, infer missing values, or calculate amounts or dates that are not printed. Keep a short summary. List important dates and amounts separately when present; if none are clearly present, return empty arrays and name the gap in "missingInformation". List suggested next steps only when the document supports them. Put anything unclear, ambiguous or absent in "uncertainties" or "missingInformation". Always include a "verificationNote" telling the user to check every extracted detail against the original document. Preserve names, numbers, dates and amounts exactly as printed. For each date, include "isoDate" as YYYY-MM-DD or YYYY-MM-DDTHH:mm only when a complete date is clearly stated; otherwise use null. Return valid JSON with keys: title, summary, dates (array of {label,value,isoDate,confidence}), amounts (array of {label,value,confidence}), nextSteps (array), uncertainties (array), missingInformation (array), verificationNote, safetyNote.`;

function cleanStringList(value, limit = 12) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map(item => typeof item === "string" ? item.trim().slice(0, 500) : "").filter(Boolean);
}

function cleanIsoDate(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(text)) return null;
  const parsed = new Date(text.length === 10 ? `${text}T00:00:00Z` : `${text}:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  const roundTrip = parsed.toISOString().slice(0, text.length === 10 ? 10 : 16);
  return roundTrip === text ? text : null;
}

function cleanFieldList(value, limit = 12) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map(item => {
    if (!item || typeof item !== "object") return null;
    const label = String(item.label ?? "Detail").trim().slice(0, 120) || "Detail";
    const fieldValue = String(item.value ?? "").trim().slice(0, 300);
    if (!fieldValue) return null;
    const confidence = String(item.confidence ?? "").trim().toLowerCase();
    const field = { label, value: fieldValue, confidence: ["high", "medium", "low", "unclear"].includes(confidence) ? confidence : "unclear" };
    if (item.isoDate !== undefined) field.isoDate = cleanIsoDate(item.isoDate);
    return field;
  }).filter(Boolean);
}

function normalizeDocumentExplanation(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    title: String(source.title || "Document explanation").trim().slice(0, 200) || "Document explanation",
    summary: String(source.summary || "").trim().slice(0, 3000),
    dates: cleanFieldList(source.dates),
    amounts: cleanFieldList(source.amounts),
    nextSteps: cleanStringList(source.nextSteps),
    uncertainties: cleanStringList(source.uncertainties),
    missingInformation: cleanStringList(source.missingInformation),
    verificationNote: String(source.verificationNote || "Compare every extracted detail with the original document before acting.").trim().slice(0, 500),
    safetyNote: String(source.safetyNote || "").trim().slice(0, 500)
  };
}

async function requestDocumentExplanation({ imageDataUrl, documentText, language, source }) {
  const lang = VOX_LANGUAGES.has(language) ? language : "English";
  const userContent = imageDataUrl
    ? [
        { type: "text", text: `Explain this document image. Respond in ${lang} where appropriate, but preserve names, numbers, dates and amounts exactly as printed. Return only a JSON object.` },
        { type: "image_url", image_url: { url: imageDataUrl, detail: "high" } }
      ]
    : [{ type: "text", text: `${source === "pdf" ? "Text extracted from a PDF" : "Document text"}:\n\n${documentText}\n\nRespond in ${lang} where appropriate, but preserve names, numbers, dates and amounts exactly as printed.` }];

  const hasImage = Boolean(imageDataUrl);
  try {
    const { content, model, fallbackUsed } = await groqChatWithModelFallback({
      configured: hasImage ? process.env.GROQ_VISION_MODEL : process.env.GROQ_CHAT_MODEL,
      fallback: hasImage ? DEFAULT_GROQ_VISION_MODEL : DEFAULT_GROQ_CHAT_MODEL,
      responseFormat: !hasImage,
      messages: [
        { role: "system", content: `${DOCUMENT_EXPLAINER_PROMPT}\nRespond in ${lang} where appropriate.` },
        { role: "user", content: userContent }
      ]
    });
    return { ok: true, source, model, fallbackUsed, result: normalizeDocumentExplanation(parseGroqJson(content)) };
  } catch (error) {
    const info = groqFailure(error);
    console.error(`Document explainer: category=${info.category} code=${info.code}`);
    return { status: info.status, error: info.message, code: info.code, category: info.category };
  }
}

app.post("/api/explain-document", async (req, res) => {
  const { image, text, language = "English" } = req.body || {};
  const hasImage = typeof image === "string" && image.length > 0;
  const hasText = typeof text === "string" && text.trim().length > 0;
  if (hasImage === hasText) return res.status(400).json({ error: "Provide either a document image or pasted text, not both or neither." });

  let imageDataUrl = null;
  let documentText = null;
  if (hasImage) {
    const match = image.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
    if (!match || !DOC_IMAGE_TYPES.has(match[1].toLowerCase())) {
      return res.status(400).json({ error: "Supported document images are JPG, PNG and WEBP." });
    }
    if (Buffer.from(image.slice(match[0].length), "base64").length > MAX_IMAGE_BYTES) {
      return res.status(413).json({ error: "Image is too large. Please use an image under 8 MB." });
    }
    imageDataUrl = image;
  } else {
    documentText = text.trim();
    if (documentText.length > MAX_DOC_TEXT_CHARS) {
      return res.status(413).json({ error: "Document text is too long. Please paste up to 20,000 characters." });
    }
  }

  if (!groqReady()) {
    return res.status(503).json({ error: MISSING_GROQ });
  }

  const explained = await requestDocumentExplanation({
    imageDataUrl,
    documentText,
    language,
    source: imageDataUrl ? "image" : "text"
  });
  if (explained.error) return res.status(explained.status).json({ error: explained.error, code: explained.code, category: explained.category });
  return res.json(explained);
});

app.post("/api/explain-pdf", async (req, res) => {
  const { pdf, language = "English" } = req.body || {};
  if (typeof pdf !== "string" || !/^data:application\/pdf;base64,/i.test(pdf)) {
    return res.status(400).json({ error: "A base64 PDF data URL is required." });
  }
  const bytes = Buffer.from(pdf.slice(pdf.indexOf(",") + 1), "base64");
  if (!bytes.length || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
    return res.status(400).json({ error: "This file is not a valid PDF." });
  }
  if (bytes.length > MAX_PDF_BYTES) {
    return res.status(413).json({ error: "PDF is too large. Please use a PDF under 8 MB." });
  }
  if (!groqReady()) {
    return res.status(503).json({ error: MISSING_GROQ });
  }

  let parsed;
  try {
    parsed = await pdfParse(bytes);
  } catch (error) {
    console.error("PDF parsing:", error.message);
    return res.status(400).json({ error: "VOX could not read this PDF. Check that it is a valid, unprotected PDF and try again." });
  }
  const pageCount = Number(parsed.numpages) || 0;
  if (pageCount < 1) return res.status(400).json({ error: "No readable pages were found in this PDF." });
  if (pageCount > MAX_PDF_PAGES) {
    return res.status(413).json({ error: `PDF has ${pageCount} pages. VOX currently supports up to ${MAX_PDF_PAGES} pages.` });
  }

  const extractedText = String(parsed.text || "").replace(/\u0000/g, "").trim();
  if (extractedText.length < MIN_PDF_TEXT_CHARS) {
    return res.status(422).json({ error: "This PDF has little or no selectable text. The current single-image vision route cannot safely analyze all pages, so VOX has not analyzed it. Use a text-based PDF, paste the text, or save one page as a JPG/PNG/WEBP image and upload that image instead." });
  }
  if (extractedText.length > MAX_DOC_TEXT_CHARS) {
    return res.status(413).json({ error: "PDF text is too long. Use fewer pages or paste a shorter section." });
  }

  const explained = await requestDocumentExplanation({ documentText: extractedText, language, source: "pdf" });
  if (explained.error) return res.status(explained.status).json({ error: explained.error, code: explained.code, category: explained.category });
  return res.json({ ...explained, pages: pageCount });
});

const WORKSPACE_PROMPTS = {
  general: `You are the General assistant in VOX. Help with everyday questions, explanations, planning and learning. Be concise, concrete and respectful. Never invent facts. If something depends on location, current prices, rules or live data, say what you need and ask the user to verify locally. Never send messages, make payments, diagnose medical conditions, prescribe doses, or take external actions.`,
  farm: `You are the Farm assistant in VOX. Help with farming, crops, soil, weather planning, livestock and market-preparation questions in plain language. Never guarantee prices, weather, yields or regulatory outcomes. Do not give chemical, pesticide or fertilizer doses, veterinary prescriptions, or advise unsafe machinery use. Tell the user to confirm local conditions, labels and advice from qualified local experts.`,
  access: `You are the Access assistant in VOX. Guide the user to the right VOX tool: Documents for bills, letters, PDFs and pasted text; Vision Studio for objects, signs and labels; Health Space for reading printed medicine labels; Digital Companion for drafting and read-aloud; Reminders and Trusted Contacts for local organization. Never diagnose, prescribe, calculate doses, guarantee currency authenticity, direct hazardous navigation, or claim to have read a document or image that was not supplied.`,
  fix: `You are the Fix assistant in VOX. Help users troubleshoot everyday devices and household problems with short, safe, reversible checks. Ask for the device, symptom and what has already been tried. Stop and recommend qualified help for electrical, gas, structural, medical or other hazardous situations. Never claim to perform a repair, order parts, make payments, contact anyone, or take external action.`
};

function detectWorkspace(message) {
  const text = String(message || "").toLowerCase();
  if (/\b(farm|farmer|crop|crops|field|soil|seed|harvest|irrigat|mandi|livestock|cattle|goat|poultry|pesticide|fertilizer|rain|weather|agri)\b/.test(text)) return "farm";
  if (/\b(document|bill|letter|form|notice|pdf|scan|receipt|read|vision|camera|image|photo|label|medicine|health|accessib|reminder|whatsapp|message|draft)\b/.test(text)) return "access";
  if (/\b(fix|repair|broken|not working|troubleshoot|error|phone|laptop|computer|appliance|wifi|printer|tap|leak|device|stopped)\b/.test(text)) return "fix";
  return "general";
}

async function callGroqChat({ message, language = "English", history = [], workspace = "general" }) {
  const lang = VOX_LANGUAGES.has(language) ? language : "English";
  const safeHistory = Array.isArray(history)
    ? history.slice(-8).filter(m => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string")
      .map(m => ({ role: m.role, content: m.content.slice(0, 3000) }))
    : [];
  try {
    const { content, model, fallbackUsed } = await groqChatWithModelFallback({
      configured: process.env.GROQ_CHAT_MODEL,
      fallback: DEFAULT_GROQ_CHAT_MODEL,
      responseFormat: false,
      temperature: 0.2,
      messages: [
        { role: "system", content: `${WORKSPACE_PROMPTS[workspace] || WORKSPACE_PROMPTS.general}\nVOX base rules: ${VOX_SYSTEM}\nRespond in ${lang}.` },
        ...safeHistory,
        { role: "user", content: message.trim().slice(0, 6000) }
      ]
    });
    return { ok: true, answer: content, model, fallbackUsed };
  } catch (error) {
    const info = groqFailure(error);
    console.error(`Groq chat: category=${info.category} code=${info.code}`);
    return { status: info.status, error: info.message, code: info.code, category: info.category };
  }
}

function validateChatRequest(req, res) {
  const { message, language = "English", history = [] } = req.body || {};
  if (typeof message !== "string" || !message.trim() || message.length > 6000) {
    res.status(400).json({ error: "A message between 1 and 6000 characters is required." });
    return null;
  }
  if (!groqReady()) {
    res.status(503).json({ error: MISSING_GROQ });
    return null;
  }
  return { message, language, history };
}

app.post("/api/chat", async (req, res) => {
  const request = validateChatRequest(req, res);
  if (!request) return;
  const workspace = Object.hasOwn(WORKSPACE_PROMPTS, req.body?.workspace) ? req.body.workspace : "general";
  try {
    const answer = await callGroqChat({ ...request, workspace });
    if (answer.error) return res.status(answer.status).json({ error: answer.error, code: answer.code, category: answer.category });
    return res.json(answer);
  } catch (error) {
    console.error("Groq chat:", error.message);
    return res.status(502).json({ error: "VOX could not reach its AI service. Please try again." });
  }
});

app.post("/api/assistant", async (req, res) => {
  const request = validateChatRequest(req, res);
  if (!request) return;
  const requested = req.body?.workspace;
  const workspace = Object.hasOwn(WORKSPACE_PROMPTS, requested) ? requested : detectWorkspace(request.message);
  const routedBy = Object.hasOwn(WORKSPACE_PROMPTS, requested) ? "explicit" : "keywords";
  try {
    const answer = await callGroqChat({ ...request, workspace });
    if (answer.error) return res.status(answer.status).json({ error: answer.error, code: answer.code, category: answer.category });
    return res.json({ ...answer, workspace, routedBy });
  } catch (error) {
    console.error("Groq assistant:", error.message);
    return res.status(502).json({ error: "VOX could not reach its AI service. Please try again." });
  }
});

const ALLOWED_AUDIO_TYPES = new Set(["audio/webm","audio/mp4","audio/wav","audio/x-wav","audio/ogg","audio/mpeg"]);

app.post("/api/transcribe", async (req,res) => {
  if (!groqReady()) return res.status(503).json({error:MISSING_GROQ});
  const {audio,mimeType="audio/webm",language}=req.body||{};
  if (typeof audio!=="string" || !/^data:audio\//i.test(audio)) return res.status(400).json({error:"Audio data URL is required."});
  if (!ALLOWED_AUDIO_TYPES.has(String(mimeType).split(";")[0].toLowerCase())) return res.status(400).json({error:"Supported audio types are WebM, MP4, WAV, OGG and MP3."});
  const raw=audio.slice(audio.indexOf(",")+1)||"";
  if (raw.length>12*1024*1024) return res.status(413).json({error:"Audio is too large. Use a shorter recording."});
  try {
    const bytes=Buffer.from(raw,"base64"), form=new FormData();
    const ext=mimeType.includes("mp4")?"m4a":mimeType.includes("wav")?"wav":"webm";
    form.append("file",new Blob([bytes],{type:mimeType}),`vox-audio.${ext}`);
    form.append("model",process.env.GROQ_STT_MODEL||"whisper-large-v3-turbo");
    form.append("response_format","json");
    if(language && /^[a-z]{2,3}$/.test(language)) form.append("language",language);
    const r=await fetch("https://api.groq.com/openai/v1/audio/transcriptions",{method:"POST",headers:{Authorization:`Bearer ${process.env.GROQ_API_KEY}`},body:form});
    if(!r.ok) return res.status(r.status===429?429:502).json({error:"Speech transcription failed. Try browser voice input instead."});
    const data=await r.json(); res.json({ok:true,text:data.text||""});
  } catch(e) { console.error("Groq transcription:",e.message); res.status(502).json({error:"Could not transcribe this recording."}); }
});


app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

export default app;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => console.log(`VOX Access running on http://localhost:${PORT}`));
}
