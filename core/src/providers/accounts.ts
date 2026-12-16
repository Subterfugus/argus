/**
 * Argus keeps its own Claude Code and Codex sign-ins, in its data folder, instead of using the CLIs'
 * default folders (~/.claude, ~/.codex). Those default sign-ins belong to the user's other tools
 * (Claude Code, T3 Code, Codex desktop). Subscription logins use rotating refresh tokens, so two
 * apps refreshing the same login from one credentials file can end it for both. A separate folder
 * gives Argus its own login, which the user signs in to once from Argus' setup or Settings.
 */
import fs from "node:fs";
import path from "node:path";

/** Parent session and auth overrides that can bypass Argus' Claude sign-in. */
const CLAUDE_PARENT_VARS = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_PROJECT_DIR_NAME",
  "CLAUDE_CODE_HOST_CREDS_FILE",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
]);

const CODEX_PARENT_VARS = new Set(["CODEX_HOME", "CODEX_SQLITE_HOME", "CODEX_API_KEY", "OPENAI_API_KEY"]);

function cliEnv(omit: Set<string>): NodeJS.ProcessEnv {
  // Windows treats environment names case-insensitively, even though the copied object does not.
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !omit.has(key.toUpperCase())));
}

const API_KEY_FILE = "jarvis-api-key";

/** A pasted Claude API key (Claude Console → API keys), trimmed. Throws a readable Error for anything else. */
export function cleanApiKey(v: unknown): string {
  const k = typeof v === "string" ? v.trim().replace(/^["']|["']$/g, "") : "";
  if (/^sk-ant-api\d*-[A-Za-z0-9_-]{16,250}$/.test(k)) return k;
  if (/^sk-ant-admin/.test(k)) throw new Error("That's an Admin API key, which can't chat. Make a regular API key in the Claude Console.");
  if (/^sk-ant-oat/.test(k)) throw new Error("That's a Claude Code sign-in token, not an API key. To use a subscription, add another Claude account and sign in instead.");
  throw new Error("That doesn't look like a Claude API key. Keys start with sk-ant-api.");
}

/** "sk-ant-api03-…x7Qa": enough to tell keys apart, not enough to use one. */
export function keyHint(key: string): string {
  return `${key.slice(0, Math.min(13, key.length - 4))}…${key.slice(-4)}`;
}

export class CliAccounts {
  /** Claude account "1" (the original folder). Other accounts live in accounts/claude-<id>. */
  readonly claudeDir: string;
  readonly codexHome: string;
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = path.resolve(dataDir, "accounts");
    this.claudeDir = path.join(this.root, "claude");
    this.codexHome = path.resolve(dataDir, "accounts", "codex");
    // Codex refuses to start when CODEX_HOME doesn't exist.
    for (const d of [this.claudeDir, this.codexHome]) fs.mkdirSync(d, { recursive: true });
  }

  /** The sign-in folder of one Claude account. Each account is its own login, so several subscriptions can be used. */
  claudeDirFor(account = "1"): string {
    if (!/^[1-9]\d{0,2}$/.test(account)) throw new Error("Unknown Claude account.");
    const dir = account === "1" ? this.claudeDir : path.join(this.root, `claude-${account}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Environment for every `claude` process Argus starts (status, sign-in, sessions) for one account. */
  claudeEnv(account = "1"): NodeJS.ProcessEnv {
    const dir = this.claudeDirFor(account);
    const key = this.apiKey(account);
    return {
      ...cliEnv(CLAUDE_PARENT_VARS),
      CLAUDE_CONFIG_DIR: dir,
      // The SDK and CLI use this path to derive the Windows secure-storage key.
      CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
      // An API key account: Claude Code bills the key's API credits instead of a subscription.
      ...(key ? { ANTHROPIC_API_KEY: key } : {}),
    };
  }

  /**
   * An API key account keeps its key in its own folder, beside the sign-in files Claude Code keeps there for
   * subscription accounts. It never leaves this PC (settings and provider info only carry keyHint()).
   */
  apiKey(account: string): string | undefined {
    try {
      const k = fs.readFileSync(path.join(this.claudeDirFor(account), API_KEY_FILE), "utf8").trim();
      return k || undefined;
    } catch {
      return undefined;
    }
  }

  setApiKey(account: string, key: string): void {
    const file = path.join(this.claudeDirFor(account), API_KEY_FILE);
    fs.writeFileSync(file, key, { encoding: "utf8", mode: 0o600 });
  }

  /** Delete an extra account's folder (after signing it out). Account 1's folder is emptied instead. */
  removeClaudeDir(account: string): void {
    const dir = this.claudeDirFor(account);
    if (path.dirname(dir) !== this.root) return; // never outside accounts/
    fs.rmSync(dir, { recursive: true, force: true });
    if (account === "1") fs.mkdirSync(dir, { recursive: true });
  }

  /** Environment for every `codex` process Argus starts. */
  codexEnv(): NodeJS.ProcessEnv {
    return { ...cliEnv(CODEX_PARENT_VARS), CODEX_HOME: this.codexHome, CODEX_SQLITE_HOME: this.codexHome };
  }

  env(p: "claude" | "codex", account?: string): NodeJS.ProcessEnv {
    return p === "claude" ? this.claudeEnv(account) : this.codexEnv();
  }
}
