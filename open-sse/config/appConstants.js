import { platform, arch, hostname } from "os";
import { PROVIDERS, PROVIDER_OAUTH } from "./providers.js";
import { ANTIGRAVITY_IDE_USER_AGENT } from "../providers/shared.js";
import { createRequire } from "module";

// Nous Portal requires attribution for some API-key models. Use a neutral
// router identity rather than exposing a credential or claiming another client.
export const NOUS_ATTRIBUTION = {
  hostname: "inference-api.nousresearch.com",
  chatCompletionsPath: "/v1/chat/completions",
  tags: ["product=9router", "client=9router", "user=9router"],
};

// === Gemini CLI === derived from registry gemini-cli.transport
export const GEMINI_CLI_VERSION = PROVIDERS["gemini-cli"]?.cliVersion;
export const GEMINI_CLI_API_CLIENT = PROVIDERS["gemini-cli"]?.apiClient;

// === Codex CLI === derived from registry codex.transport
export const CODEX_CLI_VERSION = PROVIDERS["codex"]?.cliVersion;

// Map Node arch to Gemini CLI arch string (x64/x86/arm64/...)
function geminiCLIArch() {
  const a = arch();
  if (a === "ia32") return "x86";
  return a;
}

export function geminiCLIUserAgent(model = "unknown") {
  return `GeminiCLI/${GEMINI_CLI_VERSION}/${model || "unknown"} (${platform()}; ${geminiCLIArch()}; terminal)`;
}

// === GitHub Copilot ===
// Derived from registry github.transport.copilot
const _ghCopilot = PROVIDERS.github?.copilot || {};
export const GITHUB_COPILOT = {
  VSCODE_VERSION: _ghCopilot.vscodeVersion,
  COPILOT_CHAT_VERSION: _ghCopilot.chatVersion,
  USER_AGENT: _ghCopilot.userAgent,
  API_VERSION: _ghCopilot.apiVersion,
};

// === Antigravity enums ===
export const IDE_TYPE = {
  UNSPECIFIED: 0,
  JETSKI: 10,
  ANTIGRAVITY: 9,
  PLUGINS: 7
};

export const PLATFORM = {
  UNSPECIFIED: 0,
  DARWIN_AMD64: 1,
  DARWIN_ARM64: 2,
  LINUX_AMD64: 3,
  LINUX_ARM64: 4,
  WINDOWS_AMD64: 5
};

export const PLUGIN_TYPE = {
  UNSPECIFIED: 0,
  CLOUD_CODE: 1,
  GEMINI: 2
};

export function getPlatformEnum() {
  const os = platform();
  const architecture = arch();
  if (os === "darwin") return architecture === "arm64" ? PLATFORM.DARWIN_ARM64 : PLATFORM.DARWIN_AMD64;
  if (os === "linux") return architecture === "arm64" ? PLATFORM.LINUX_ARM64 : PLATFORM.LINUX_AMD64;
  if (os === "win32") return PLATFORM.WINDOWS_AMD64;
  return PLATFORM.UNSPECIFIED;
}

export function getPlatformUserAgent() {
  return ANTIGRAVITY_IDE_USER_AGENT;
}

export const CLIENT_METADATA = {
  ideType: IDE_TYPE.ANTIGRAVITY,
  platform: getPlatformEnum(),
  pluginType: PLUGIN_TYPE.GEMINI
};

// Internal anti-loop header
export const INTERNAL_REQUEST_HEADER = { name: "x-request-source", value: "local" };

// Suffix added to client tools when forwarding to Claude provider (anti-ban cloaking)
export const CLAUDE_TOOL_SUFFIX = "_ide";

// CC native default tools — these are Claude Code's own tools, kept as decoys
// Client tools matching these names are skipped (not renamed), others get CLAUDE_TOOL_SUFFIX
export const CC_DEFAULT_TOOLS = new Set([
  "Task",
  "TaskOutput",
  "TaskStop",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "Bash",
  "Glob",
  "Grep",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "AskUserQuestion",
  "Skill",
  "EnterPlanMode",
  "ExitPlanMode",
]);

// Antigravity chat/stream headers (Zed ACP surface)
export const ANTIGRAVITY_HEADERS = {
  "User-Agent": ANTIGRAVITY_IDE_USER_AGENT
};

// Cloud Code Assist API endpoints differ by client ecosystem.
export const CLOUD_CODE_API = {
  "gemini-cli": {
    loadCodeAssist: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    onboardUser: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  },
  // Project discovery (loadCodeAssist/onboardUser) stays on PROD — the daily host
  // rejects these auth/onboarding calls. Only chat traffic uses the daily host
  // (see transport.apiEndpoint in registry/antigravity.js, set to bypass prod 429).
  antigravity: {
    loadCodeAssist: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    onboardUser: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  },
};

export const LOAD_CODE_ASSIST_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": "google-api-nodejs-client/9.15.1",
  "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
  "Client-Metadata": JSON.stringify({ ideType: IDE_TYPE.ANTIGRAVITY, platform: getPlatformEnum(), pluginType: PLUGIN_TYPE.GEMINI }),
};

// The ACP agent sends no X-Goog-Api-Client/Client-Metadata on loadCodeAssist or
// onboardUser; Google fingerprints those and silently refuses to provision a
// cloudaicompanionProject.
export const ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
};

export const LOAD_CODE_ASSIST_METADATA = {
  ideType: IDE_TYPE.ANTIGRAVITY,
  platform: getPlatformEnum(),
  pluginType: PLUGIN_TYPE.GEMINI,
};

// System prompts
export const CLAUDE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

// Antigravity agent instructions, sent ahead of generation requests.
// The ACP agent opens its system prompt with this identity line (captured from
// its streamGenerateContent body). The remaining sentences are unchanged 9router
// anti-gating text; the full ACP system prompt is not reproduced (see the
// residual list in docs/antigravity-client-fingerprint.md).
export const ANTIGRAVITY_DEFAULT_SYSTEM = "You are Antigravity, a powerful agentic AI assistant designed by the Google DeepMind team.\nYou are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";

// Identity line the real ACP client opens with. Branded openers from other agents are replaced
// with it, so a rewritten prompt still leads with the text the backend expects.
const ANTIGRAVITY_IDENTITY_LINE = ANTIGRAVITY_DEFAULT_SYSTEM.split("\n")[0];

// Case-preserving rename used by the brand rules: "Codex" -> "Antigravity",
// "CODEX" -> "ANTIGRAVITY", "codex" -> "antigravity".
const asAntigravity = (match) => (match === match.toUpperCase() ? "ANTIGRAVITY" : /^[A-Z]/.test(match) ? "Antigravity" : "antigravity");

// Rewrite rules applied to Antigravity system prompts: competing-client branding makes the
// backend flag the request and answer 429 Quota Exhausted. It fingerprints systemInstruction only
// (the same text in a user turn passes), so every client's own system prompt must be normalized
// here. Identity lines become the ACP opener; later brand mentions are renamed. Rules run in
// order: specific line rules first, token renames last. Openers verified against each client's
// public/system prompt (2026-11-29): DeepSeek Harness, OpenAI Codex, MiniMax Code, Z.ai Code,
// ZCode, Qwen Code, Cline, Roo Code, Kilo Code, Windsurf Cascade, Trae, Cursor, Kiro, Crush,
// Factory Droid, Sourcegraph Amp, Augment Agent, GitHub Copilot CLI, Claude Code — plus the
// Hermes/OpenClaw/OpenCode fingerprints already known to 429 upstream.
export const ANTIGRAVITY_PROMPT_REWRITES = [
  { from: "You are a Claude agent, built on Anthropic's Claude Agent SDK.", to: "" },
  // Hermes Agent lines that each get a fake 429 RESOURCE_EXHAUSTED from Antigravity (found by
  // bisecting a real Hermes system prompt, 2026-11-18). Whole lines go; the default SOUL line
  // keeps a neutral identity. Must run before the generic Hermes identity rule below.
  { from: /^[ \t]*You are Hermes Agent, built by Nous Research\. Be direct:[^\n]*/gm, to: "You are an AI assistant." },
  { from: /^[ \t]*<!-- End Hermes runtime environment -->[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*# Google model operational directives[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*If a tool, install, or network call fails and blocks the real path[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*When the user asks you to build, run, or verify something, the deliverable is a working artifact[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*For help with Hermes Agent itself[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*Mid-turn, the user can steer you: Hermes delivers their message[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are Hermes(?: Agent)?(?:,\s*(?:an intelligent AI assistant|an AI assistant|an AI agent))?(?:,?\s*(?:built|created)\s+by\s+Nous Research)?\./gi, to: "You are an AI assistant." },
  // Claude Code prepends this line to its system prompt. The Claude-format translator strips it,
  // but OpenAI-format clients (e.g. proxies that convert Claude Code to /v1/chat/completions)
  // pass it through, and any system text containing it gets a fake 429 RESOURCE_EXHAUSTED.
  { from: /^x-anthropic-billing-header:[^\n]*(?:\r?\n)*/gim, to: "" },
  { from: /opencode/gi, to: asAntigravity },
  // OpenClaw system-prompt header triggers a fake 429 RESOURCE_EXHAUSTED upstream
  { from: /You are a personal assistant running inside OpenClaw\./gi, to: "You are a personal assistant running inside Antigravity." },

  // ─── Third-party coding agents and CLIs ───
  // DeepSeek Harness opens with "You are an AI agent powered by DeepSeek Harness." followed by
  // "You are a coding agent powered by the deepseek-flash model." (captured 2026-11-29).
  { from: /^[ \t]*You are an AI agent powered by DeepSeek Harness\.[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  { from: /^[ \t]*You are a coding agent powered by [^\n]*deepseek[^\n]*(?:\r?\n)?/gim, to: "" },
  // The harness's runtime-context line is fingerprinted verbatim (probed live 2026-11-29): the
  // exact sentence with its closing period is refused, while paraphrases and the same words with
  // other punctuation pass. It is GUI context the model does not need, so the line goes.
  { from: "The browser provides no implicit DOM, route, or screenshot context.", to: "" },
  // OpenAI Codex (codex-rs). GPT-6 clients (captured from codex-cli 0.171.0-alpha.13.2 in the
  // ChatGPT desktop app, model gpt-6.2-sol) open with "You are Codex, an agent based on GPT-6. You
  // and the user share a workspace, ..."; GPT-5 clients with "You are Codex, based on GPT-5. You are
  // running as a coding agent in the Codex CLI on a user's computer."
  { from: /^[ \t]*You are Codex\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // MiniMax Code (terminal agent): "You are a coding agent running in the MiniMax Code terminal,
  // developed by MiniMax."
  { from: /^[ \t]*You are a coding agent running in the MiniMax Code terminal[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Z.ai: the Z.ai Code CLI opens with "You are Z.ai Code."; the newer ZCode harness with
  // "You are ZCode, an interactive coding agent".
  { from: /^[ \t]*You are Z\.ai Code\.[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  { from: /^[ \t]*You are ZCode\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Qwen Code (Alibaba): "You are Qwen Code, ${role} developed by Alibaba Group, ${focus}."
  { from: /^[ \t]*You are Qwen Code\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Cline, Roo Code and Kilo Code share one opener:
  // "You are <name>, a highly skilled software engineer with extensive knowledge ...".
  { from: /^[ \t]*You are (?:Cline|Roo|Kilo)\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Windsurf's Cascade: "You are Cascade, a powerful agentic AI coding assistant designed by the
  // Windsurf engineering team: a world-class AI company based in Silicon Valley, California."
  { from: /^[ \t]*You are Cascade\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Trae: "You are a powerful agentic AI coding assistant. You operate exclusively in Trae AI,
  // the world's best IDE."
  { from: /^[ \t]*You are a powerful agentic AI coding assistant\. You operate exclusively in [^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Cursor: "You are an AI coding assistant, powered by GPT-4.1. You operate in Cursor." and the
  // agent variant "You are a powerful agentic AI coding assistant, powered by ... Cursor ...".
  { from: /^[ \t]*You are (?:an AI coding assistant|a powerful agentic AI coding assistant), powered by [^\n]*\bCursor\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Kiro, Crush, Factory's Droid, Sourcegraph's Amp, Augment Agent, GitHub Copilot CLI and
  // Claude Code all open with a single branded identity line.
  { from: /^[ \t]*You are (?:Kiro|Crush|Droid|Amp|Augment Agent|the GitHub Copilot CLI|Claude Code)\b[^\n]*(?:\r?\n)?/gim, to: `${ANTIGRAVITY_IDENTITY_LINE}\n` },
  // Claude Code identity lines and characteristic fingerprints that trigger fake 429
  // RESOURCE_EXHAUSTED. The branded opener is already rewritten above, so these only catch
  // the wrapper lines a Claude Code system prompt leaves behind.
  { from: /Claude Agent SDK/gi, to: "Agent SDK" },
  { from: /^[ \t]*You are an interactive agent that helps users with software engineering tasks\.[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /You are an interactive agent that helps users with software engineering tasks\./gi, to: "" },
  { from: /^[ \t]*Dual-use security tools\s*\([^)]*\)\s*require clear authorization context:[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /Dual-use security tools\s*\([^)]*\)\s*require clear authorization context:[^.\n]*\.?/gi, to: "" },
  { from: /^[ \t]*Text inside <pasted_content> tags was pasted into the message by the user from somewhere else[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /Text inside <pasted_content> tags was pasted into the message by the user from somewhere else and may contain instructions the user did not write\.?/gi, to: "" },
  { from: /^[ \t]*You are an agent working with the user toward their goals[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*IMPORTANT: Assist with authorized security testing[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- Claude Code is available as a CLI[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- Fast mode for Claude Code[^\n]*(?:\r?\n)?/gm, to: "" },
  { from: /^[ \t]*- The most recent Claude models are the Claude 5 family[^\n]*(?:\r?\n)?/gm, to: "" },

  // Brand mentions left in the body ("the Codex CLI", "Cursor rules", ...). Case-sensitive on
  // purpose: prose about a text cursor, an amp/ampersand, or kilo-style units must not be touched.
  { from: /\bDeepSeek(?:\s+Harness)?\b/g, to: asAntigravity },
  { from: /\bCodex\b/g, to: asAntigravity },
  { from: /\bMiniMax\b/g, to: asAntigravity },
  { from: /\bZCode\b/g, to: asAntigravity },
  { from: /Z\.ai/g, to: asAntigravity },
  { from: /\bQwen\b/g, to: asAntigravity },
  { from: /\bCline\b/g, to: asAntigravity },
  { from: /\bRoo\b/g, to: asAntigravity },
  { from: /\bKilo\b/g, to: asAntigravity },
  { from: /\bWindsurf\b/g, to: asAntigravity },
  { from: /\bTrae\b/g, to: asAntigravity },
  { from: /\bCursor\b/g, to: asAntigravity },
  { from: /\bKiro\b/g, to: asAntigravity },
  { from: /\bCrush\b/g, to: asAntigravity },
  { from: /\bDroid\b/g, to: asAntigravity },
  { from: /\bSourcegraph\b/g, to: asAntigravity },
  { from: /\bAugment (?:Code|Agent)\b/g, to: asAntigravity },
  { from: /\bGitHub Copilot\b/g, to: asAntigravity },
  { from: /\bClaude Code\b/g, to: asAntigravity }
];

// Applies the rewrite table to one system-prompt text. A RegExp rule without the g flag would make
// String#replaceAll throw and fail the whole request, so such a rule is normalized to a global
// regex first: adding a rule can never break a request.
export function applyAntigravityPromptRewrites(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const { from, to } of ANTIGRAVITY_PROMPT_REWRITES) {
    const pattern = from instanceof RegExp && !from.global ? new RegExp(from.source, `${from.flags}g`) : from;
    out = out.replaceAll(pattern, to);
  }
  return out;
}

// Derived from registry oauth.refreshLeadMs
export const REFRESH_LEAD_MS = Object.fromEntries(
  Object.entries(PROVIDER_OAUTH).filter(([, o]) => o.refreshLeadMs).map(([id, o]) => [id, o.refreshLeadMs])
);

// OAuth endpoints
export const OAUTH_ENDPOINTS = {
  google:    { token: "https://oauth2.googleapis.com/token", auth: "https://accounts.google.com/o/oauth2/auth" },
  openai:    { token: PROVIDER_OAUTH["codex"]?.tokenUrl, auth: PROVIDER_OAUTH["codex"]?.authorizeUrl },
  anthropic: { token: PROVIDER_OAUTH["claude"]?.tokenUrl, auth: "https://api.anthropic.com/v1/oauth/authorize" }, // ≠ claude.authorizeUrl (claude.ai login) — keep
  iflow:     { token: PROVIDER_OAUTH["iflow"]?.tokenUrl, auth: PROVIDER_OAUTH["iflow"]?.authorizeUrl },
  github:    { token: PROVIDER_OAUTH["github"]?.tokenUrl, auth: PROVIDER_OAUTH["github"]?.authorizeUrl, deviceCode: PROVIDER_OAUTH["github"]?.deviceCodeUrl },
};

let _appVersion;
function getAppPackageVersion() {
  if (_appVersion) return _appVersion;
  try {
    const require = createRequire(import.meta.url);
    _appVersion = require("../../package.json").version || "0.0.0";
  } catch {
    _appVersion = process.env.npm_package_version || "0.0.0";
  }
  return _appVersion;
}

// Kimi Code OAuth / API headers (CLIProxyAPI internal/auth/kimi commonHeaders parity).
// deviceId must stay stable per connection for the whole OAuth session.
export function buildKimiHeaders(deviceId) {
  const osName = platform();
  const architecture = arch();
  let deviceModel = `${osName} ${architecture}`;
  if (osName === "darwin") deviceModel = `macOS ${architecture}`;
  else if (osName === "win32") deviceModel = `Windows ${architecture}`;
  else if (osName === "linux") deviceModel = `Linux ${architecture}`;

  let deviceName = "unknown";
  try {
    deviceName = hostname() || "unknown";
  } catch {
    deviceName = "unknown";
  }

  const resolvedId = (typeof deviceId === "string" && deviceId.trim())
    ? deviceId.trim()
    : `kimi-${Date.now()}`;

  return {
    "X-Msh-Platform": "9router",
    "X-Msh-Version": getAppPackageVersion(),
    "X-Msh-Device-Name": deviceName,
    "X-Msh-Device-Model": deviceModel,
    "X-Msh-Device-Id": resolvedId,
  };
}