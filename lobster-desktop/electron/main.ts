import { app, BrowserWindow, ipcMain } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type CmdResult = { code: number; stdout: string; stderr: string; ok: boolean; command: string };
type MailAccountProfile = {
  accountKey: string;
  mode?: string;
  user?: string;
  path?: string;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const MAIL_MIRROR_ROOT = path.join(os.homedir(), 'Documents', 'agent', 'email');
const WEBMAIL_STATE_DIR = path.join(os.homedir(), '.openclaw', 'linkmail', 'webmail-sessions');
const MAIL_ACCOUNTS_PATH = path.join(os.homedir(), '.openclaw', 'linkmail', 'accounts.json');
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const WEB_SESSION_IDLE_MS = 120000;

type WebSession = {
  accountKey: string;
  browser: any;
  context: any;
  page: any;
  lastUsedAt: number;
};

function isDev() {
  return !app.isPackaged;
}

function runShell(command: string, timeoutMs = 240000): Promise<CmdResult> {
  const withPath = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${command}`;
  return new Promise((resolve) => {
    const child = spawn('/bin/zsh', ['-lc', withPath], {
      env: process.env,
      shell: false,
      detached: true,
    });

    let stdout = '';
    let stderr = '';
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      resolve({ code: 124, stdout, stderr: `${stderr}\nTimeout after ${timeoutMs}ms`, ok: false, command: withPath });
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${String(err)}`, ok: false, command: withPath });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, ok: (code ?? 1) === 0, command: withPath });
    });
  });
}

function unsupportedMode(mode: string, accountKey: string, operation: string) {
  const text = `account ${accountKey} mode=${mode || 'unknown'} is not implemented for local ${operation}`;
  return { ok: false, code: 400, text, parsed: { accountKey, mode, operation, error: text } };
}

function extractLastJson(text: string): any | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const chunk = text.slice(start, end + 1);
  try {
    return JSON.parse(chunk);
  } catch {
    for (let i = start; i <= end; i += 1) {
      if (text[i] !== '{') continue;
      for (let j = end; j > i; j -= 1) {
        if (text[j] !== '}') continue;
        const cand = text.slice(i, j + 1);
        try {
          return JSON.parse(cand);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

function quote(v: string) {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

function sha1(text: string) {
  return createHash('sha1').update(text).digest('hex');
}

function safeName(text: string) {
  const v = (text || 'default').trim().toLowerCase();
  return v.replace(/[^a-z0-9._-]+/g, '_') || 'default';
}

function collectFailures(input: any, bucket: string[] = [], path = 'root'): string[] {
  if (input === null || input === undefined) return bucket;
  if (Array.isArray(input)) {
    input.forEach((item, idx) => collectFailures(item, bucket, `${path}[${idx}]`));
    return bucket;
  }
  if (typeof input === 'object') {
    const item = input as any;
    if (item.ok === false || (typeof item.code === 'number' && item.code !== 0)) {
      const lines = [`${path} failed`];
      if (typeof item.code === 'number') lines.push(`code: ${item.code}`);
      if (typeof item.command === 'string') lines.push(`command: ${item.command}`);
      if (typeof item.stderr === 'string' && item.stderr.trim()) lines.push(`stderr: ${item.stderr.trim()}`);
      if (typeof item.text === 'string' && item.text.trim()) lines.push(`text: ${item.text.trim()}`);
      bucket.push(lines.join('\n'));
    }
    Object.entries(item).forEach(([k, v]) => {
      if (k === 'raw') return;
      if (typeof v === 'object' && v !== null) collectFailures(v, bucket, `${path}.${k}`);
    });
  }
  return bucket;
}

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true });
}

async function writeJson(filePath: string, data: unknown) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function readJson(filePath: string) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

async function listLocalWebmailAccounts() {
  try {
    await ensureDir(WEBMAIL_STATE_DIR);
    const entries = await fs.readdir(WEBMAIL_STATE_DIR);
    return entries
      .filter((x) => x.endsWith('.json'))
      .map((x) => x.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

function parseToolAccounts(input: any): MailAccountProfile[] {
  if (!input || !Array.isArray(input.accounts)) return [];
  return input.accounts
    .map((x: any) => ({
      accountKey: String(x?.accountKey || '').trim(),
      mode: typeof x?.mode === 'string' ? x.mode : undefined,
      user: typeof x?.user === 'string' ? x.user : undefined,
      path: typeof x?.path === 'string' ? x.path : undefined,
    }))
    .filter((x: MailAccountProfile) => Boolean(x.accountKey));
}

function normalizeAccountKey(raw: string | undefined) {
  const v = (raw || 'default').trim().toLowerCase();
  return v.replace(/[^a-z0-9@._-]+/g, '_') || 'default';
}

function webStateCandidates(accountKey: string) {
  const normalized = normalizeAccountKey(accountKey);
  const legacy = normalized.replace(/[^a-z0-9._-]+/g, '_');
  const out = [path.join(WEBMAIL_STATE_DIR, `${normalized}.json`)];
  if (legacy !== normalized) out.push(path.join(WEBMAIL_STATE_DIR, `${legacy}.json`));
  return out;
}

function resolveWebStatePath(accountKey: string) {
  const candidates = webStateCandidates(accountKey);
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  return candidates[0];
}

function resolveChromePath() {
  for (const p of CHROME_CANDIDATES) {
    if (fsSync.existsSync(p)) return p;
  }
  return undefined;
}

async function readManagedAccountsLocal(): Promise<Array<Record<string, any>>> {
  try {
    const parsed = JSON.parse(await fs.readFile(MAIL_ACCOUNTS_PATH, 'utf8'));
    if (!Array.isArray(parsed?.accounts)) return [];
    return parsed.accounts;
  } catch {
    return [];
  }
}

async function upsertManagedAccountLocal(input: Record<string, any>) {
  const accountKey = normalizeAccountKey(String(input.accountKey || ''));
  const old = await readManagedAccountsLocal();
  const now = new Date().toISOString();
  const nextRow: any = {
    ...input,
    accountKey,
    updatedAt: now,
  };
  const prev = old.find((x) => normalizeAccountKey(String(x?.accountKey || '')) === accountKey);
  nextRow.createdAt = prev?.createdAt || now;
  const rows = old.filter((x) => normalizeAccountKey(String(x?.accountKey || '')) !== accountKey);
  rows.push(nextRow);
  await ensureDir(path.dirname(MAIL_ACCOUNTS_PATH));
  await fs.writeFile(
    MAIL_ACCOUNTS_PATH,
    JSON.stringify(
      {
        updatedAt: now,
        accounts: rows,
      },
      null,
      2,
    ),
    'utf8',
  );
  return nextRow;
}

let chromiumRef: any = null;
const webSessionPool = new Map<string, WebSession>();
const webAccountLocks = new Map<string, Promise<void>>();

function errorText(error: unknown) {
  return String((error as any)?.message || error || '');
}

function isRecoverableWebError(error: unknown) {
  const msg = errorText(error);
  return /ERR_ABORTED|Execution context was destroyed|Target (page|context|browser) has been closed|Navigation timeout|ERR_NETWORK_CHANGED/i.test(msg);
}

async function withWebAccountLock<T>(accountKey: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeAccountKey(accountKey);
  const prev = webAccountLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => done);
  webAccountLocks.set(key, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (webAccountLocks.get(key) === chain) webAccountLocks.delete(key);
  }
}

function getChromium() {
  if (chromiumRef) return chromiumRef;
  const modulePath = path.join(os.homedir(), '.openclaw', 'extensions', 'linkmail', 'node_modules', 'playwright-core');
  const mod = require(modulePath);
  chromiumRef = mod.chromium;
  return chromiumRef;
}

function normalizeFolderText(raw: string) {
  const pieces = String(raw || '')
    .split(/\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const picked = pieces.length > 0 ? pieces[pieces.length - 1] : String(raw || '');
  const text = picked
    .replace(/[\uE000-\uF8FF]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/已选择/g, '')
    .replace(/\d+\s*(未读|项目)?\s*$/g, '')
    .trim();
  if (!text) return '';
  if (/收件箱|inbox/i.test(text)) return 'INBOX';
  return text;
}

function folderCandidates(folder: string): string[] {
  const normalized = normalizeFolderText(folder);
  if (!normalized) return [];
  const out = new Set<string>([normalized, folder.trim()]);
  if (normalized === 'INBOX') {
    out.add('收件箱');
    out.add('Inbox');
  }
  return Array.from(out).filter(Boolean);
}

async function openWebMail(page: any) {
  const urls = ['https://outlook.office.com/mail/', 'https://outlook.live.com/mail/0/'];
  let lastError: unknown = null;
  for (let round = 0; round < 2; round += 1) {
    try {
      const existing = await page.locator('[role="treeitem"]').count();
      if (existing > 0) break;
    } catch {
      // keep navigating
    }
    for (const url of urls) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
        await page.waitForSelector('[role="treeitem"]', { timeout: 25000 });
        break;
      } catch (error) {
        lastError = error;
      }
    }
    try {
      const existing = await page.locator('[role="treeitem"]').count();
      if (existing > 0) break;
    } catch {
      // next round
    }
    await page.waitForTimeout(300);
  }
  const finalCount = await page.locator('[role="treeitem"]').count().catch(() => 0);
  if (finalCount <= 0) {
    const url = page.url ? page.url() : 'unknown-url';
    throw new Error(`openWebMail failed: ${errorText(lastError) || 'treeitem not found'} | url=${url} | login may be required`);
  }
  const items = page.locator('[role="treeitem"][aria-expanded="false"]');
  const count = await items.count();
  for (let i = 0; i < count; i += 1) {
    const target = items.nth(i);
    const raw = ((await target.innerText()) || '').trim();
    if (!raw) continue;
    if (!/@[a-z0-9.-]+/i.test(raw) && !/收藏夹/.test(raw)) continue;
    await target.click().catch(() => undefined);
    await target.press('ArrowRight').catch(() => undefined);
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(700);
}

async function collectFolderNames(page: any): Promise<string[]> {
  await page.waitForSelector('[role="treeitem"]', { timeout: 20000 });
  const names = await page.$$eval('[role="treeitem"]', (els: any[]) =>
    els
      .map((el: any) => ((el.getAttribute('aria-label') || el.textContent || '') as string).trim())
      .filter(Boolean),
  );
  const normalized = names
    .map((x: string) => normalizeFolderText(x))
    .filter((x: string) => Boolean(x) && !/@[a-z0-9.-]+/i.test(x) && x.length <= 40 && !/^(收藏夹|转到组|Folders?)$/i.test(x));
  return Array.from(new Set(normalized));
}

async function clickFolder(page: any, folder: string) {
  const candidates = folderCandidates(folder);
  if (candidates.length === 0) return false;
  const items = page.locator('[role="treeitem"]');
  const count = await items.count();
  for (let i = 0; i < count; i += 1) {
    const raw = ((await items.nth(i).getAttribute('aria-label')) || (await items.nth(i).innerText()) || '').trim();
    const text = normalizeFolderText(raw);
    if (!text) continue;
    const hit = candidates.some((c) => text === c || text.includes(c) || c.includes(text));
    if (!hit) continue;
    await items.nth(i).click();
    await page.waitForTimeout(900);
    return true;
  }
  return false;
}

async function listWebMessagesInCurrentFolder(page: any, limit: number) {
  const rows = page.locator('[role="row"], [role="option"]');
  const count = Math.min(await rows.count(), limit);
  const messages: Array<{ index: number; text: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const text = ((await rows.nth(i).innerText()) || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    messages.push({ index: i, text });
  }
  return messages;
}

async function openWebRow(page: any, folder: string, rowIndex: number) {
  if (folder) await clickFolder(page, folder);
  const rows = page.locator('[role="row"], [role="option"]');
  const count = await rows.count();
  if (rowIndex < 0 || rowIndex >= count) {
    throw new Error(`rowIndex out of range: ${rowIndex}/${count}`);
  }
  await rows.nth(rowIndex).click();
  await page.waitForTimeout(900);
}

async function clickFirst(page: any, selectors: string[]) {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    const n = await loc.count();
    if (n <= 0) continue;
    try {
      await loc.click({ timeout: 1500 });
      return true;
    } catch {
      // next
    }
  }
  return false;
}

async function closeWebSession(session: WebSession) {
  try {
    await session.context.close().catch(() => undefined);
  } catch {
    // ignore
  }
  try {
    await session.browser.close().catch(() => undefined);
  } catch {
    // ignore
  }
}

async function getWebSession(accountKey: string): Promise<WebSession> {
  const key = normalizeAccountKey(accountKey);
  const cached = webSessionPool.get(key);
  if (cached) {
    try {
      await cached.page.title();
      cached.lastUsedAt = Date.now();
      return cached;
    } catch {
      await closeWebSession(cached);
      webSessionPool.delete(key);
    }
  }

  const chromium = getChromium();
  const statePath = resolveWebStatePath(key);
  if (!fsSync.existsSync(statePath)) {
    throw new Error(`web login state missing: ${statePath}`);
  }
  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromePath(),
  });
  const context = await browser.newContext({ storageState: statePath });
  const page = await context.newPage();
  const session: WebSession = { accountKey: key, browser, context, page, lastUsedAt: Date.now() };
  webSessionPool.set(key, session);
  return session;
}

async function dropWebSession(accountKey: string) {
  const key = normalizeAccountKey(accountKey);
  const hit = webSessionPool.get(key);
  if (!hit) return;
  await closeWebSession(hit);
  webSessionPool.delete(key);
}

async function runWebAccountOp<T>(accountKey: string, op: (session: WebSession) => Promise<T>): Promise<T> {
  return withWebAccountLock(accountKey, async () => {
    const key = normalizeAccountKey(accountKey);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const session = await getWebSession(accountKey);
      try {
        const out = await op(session);
        await session.context.storageState({ path: resolveWebStatePath(key) }).catch(() => undefined);
        session.lastUsedAt = Date.now();
        return out;
      } catch (error) {
        lastError = error;
        if (attempt === 0 && isRecoverableWebError(error)) {
          await dropWebSession(accountKey);
          continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || 'web operation failed'));
  });
}

async function cleanupIdleWebSessions(force = false) {
  const now = Date.now();
  const targets = Array.from(webSessionPool.entries())
    .filter(([, x]) => force || now - x.lastUsedAt > WEB_SESSION_IDLE_MS);
  await Promise.all(
    targets.map(async ([key, x]) => {
      await closeWebSession(x);
      webSessionPool.delete(key);
    }),
  );
}

async function directWebLogin(accountKey: string, force = false) {
  const key = normalizeAccountKey(accountKey);
  const statePath = resolveWebStatePath(key);
  await ensureDir(WEBMAIL_STATE_DIR);

  if (!force && fsSync.existsSync(statePath)) {
    const folders = await runWebAccountOp(key, async (session) => {
      await openWebMail(session.page);
      return collectFolderNames(session.page);
    });
    if (folders.length > 0) {
      await upsertManagedAccountLocal({ accountKey: key, mode: 'web_outlook' });
      return { accountKey: key, reused: true, loggedIn: true, storageStatePath: statePath, folderCount: folders.length };
    }
  }

  const chromium = getChromium();
  const browser = await chromium.launch({
    headless: false,
    executablePath: resolveChromePath(),
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('https://outlook.office.com/mail/', { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => undefined);
  const deadline = Date.now() + 6 * 60 * 1000;
  let folders: string[] = [];
  while (Date.now() < deadline) {
    try {
      await openWebMail(page);
      folders = await collectFolderNames(page);
      if (folders.length > 0) break;
    } catch {
      // keep waiting
    }
    await page.waitForTimeout(1500);
  }
  if (folders.length === 0) {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    throw new Error('web login timeout');
  }
  await context.storageState({ path: statePath });
  await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await cleanupIdleWebSessions(true);
  await upsertManagedAccountLocal({ accountKey: key, mode: 'web_outlook' });
  return { accountKey: key, reused: false, loggedIn: true, storageStatePath: statePath, folderCount: folders.length };
}

async function getAccountMode(accountKey: string) {
  const key = normalizeAccountKey(accountKey);
  const rows = await readManagedAccountsLocal();
  const hit = rows.find((x) => normalizeAccountKey(String(x?.accountKey || '')) === key);
  if (hit?.mode) return String(hit.mode);
  return fsSync.existsSync(resolveWebStatePath(key)) ? 'web_outlook' : '';
}

async function updateAccountManifest(accountKey: string, info: Record<string, unknown>) {
  const accountDir = path.join(MAIL_MIRROR_ROOT, safeName(accountKey));
  const manifestPath = path.join(accountDir, 'manifest.json');
  let old: any = {};
  try {
    old = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {
    old = {};
  }
  await writeJson(manifestPath, {
    ...old,
    accountKey,
    updatedAt: new Date().toISOString(),
    ...info,
  });
}

async function syncFolderMirror(accountKey: string, folder: string, messages: Array<{ index: number; text: string }>) {
  const accountDir = path.join(MAIL_MIRROR_ROOT, safeName(accountKey));
  const folderDir = path.join(accountDir, 'folders', safeName(folder));
  const msgDir = path.join(folderDir, 'messages');
  const bodyDir = path.join(folderDir, 'bodies');
  await ensureDir(msgDir);
  await ensureDir(bodyDir);

  const rows = messages.map((m) => {
    const id = sha1(`${m.index}|${m.text || ''}`);
    return { id, index: m.index, text: m.text || '', accountKey, folder, syncedAt: new Date().toISOString() };
  });
  const keep = new Set(rows.map((x) => `${x.id}.json`));

  await Promise.all(
    rows.map((row) => writeJson(path.join(msgDir, `${row.id}.json`), row)),
  );
  await writeJson(path.join(folderDir, 'index.json'), {
    accountKey,
    folder,
    count: rows.length,
    syncedAt: new Date().toISOString(),
    messages: rows.map((x) => ({ id: x.id, index: x.index, text: x.text })),
  });

  const existingMsg = await fs.readdir(msgDir).catch(() => []);
  const staleMsg = existingMsg.filter((x) => x.endsWith('.json') && !keep.has(x));
  await Promise.all(staleMsg.map((x) => fs.unlink(path.join(msgDir, x)).catch(() => undefined)));

  const existingBody = await fs.readdir(bodyDir).catch(() => []);
  const staleBody = existingBody.filter((x) => x.endsWith('.txt') && !keep.has(x.replace(/\.txt$/, '.json')));
  await Promise.all(staleBody.map((x) => fs.unlink(path.join(bodyDir, x)).catch(() => undefined)));

  await updateAccountManifest(accountKey, { lastFolderSync: folder, lastFolderCount: rows.length });
  return {
    folderDir,
    messageCount: rows.length,
    removedCount: staleMsg.length,
    ids: rows.map((x) => x.id),
  };
}

async function syncMessageBodyMirror(accountKey: string, folder: string, rowIndex: number, subject: string, body: string) {
  const accountDir = path.join(MAIL_MIRROR_ROOT, safeName(accountKey));
  const folderDir = path.join(accountDir, 'folders', safeName(folder));
  const msgDir = path.join(folderDir, 'messages');
  const bodyDir = path.join(folderDir, 'bodies');
  await ensureDir(msgDir);
  await ensureDir(bodyDir);

  let id = sha1(`${rowIndex}|${subject || ''}`);
  const files = await fs.readdir(msgDir).catch(() => []);
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(msgDir, f), 'utf8'));
      if (Number(parsed?.index) === rowIndex) {
        id = String(parsed?.id || f.replace(/\.json$/, ''));
        break;
      }
    } catch {
      // ignore parse issue
    }
  }

  const bodyPath = path.join(bodyDir, `${id}.txt`);
  await fs.writeFile(bodyPath, body || '', 'utf8');
  await updateAccountManifest(accountKey, { lastBodySync: `${folder}#${rowIndex}` });
  return { id, bodyPath };
}

async function waitForGateway(target: 'up' | 'down', timeoutMs = 30000) {
  const started = Date.now();
  let last: CmdResult | null = null;
  while (Date.now() - started < timeoutMs) {
    const status = await runShell('openclaw gateway status', 12000);
    last = status;
    const text = `${status.stdout}\n${status.stderr}`;
    const running = /Runtime:\s+running/i.test(text);
    const probeOk = /Connectivity probe:\s+ok/i.test(text);
    const probeFail = /Connectivity probe:\s+failed/i.test(text);
    if (target === 'up' && running && probeOk) return { reached: true, status };
    if (target === 'down' && (!running || probeFail)) return { reached: true, status };
    await new Promise((r) => setTimeout(r, 1200));
  }
  return { reached: false, status: last };
}

async function callAgent(message: string, sessionId: string) {
  const cmd = `openclaw agent --local --session-id ${quote(sessionId)} --message ${quote(message)} --json`;
  const res = await runShell(cmd);
  const combined = `${res.stdout}\n${res.stderr}`;
  const parsed = extractLastJson(combined);
  if (!parsed) {
    return { ok: res.ok, text: combined.trim(), debug: res };
  }
  const payloads = Array.isArray(parsed.payloads) ? parsed.payloads : [];
  const mergedPayloadText = payloads
    .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
    .filter((x: string) => x.trim().length > 0)
    .join('\n\n');
  const text = mergedPayloadText || parsed?.meta?.finalAssistantRawText || combined;
  return { ok: res.ok, text, raw: parsed, debug: res };
}

let mainWindow: BrowserWindow | null = null;

function createWindow() {
  const iconPath = path.join(app.getAppPath(), 'public', 'lobster-icon.png');
  const preloadPath = isDev() ? path.join(app.getAppPath(), 'electron', 'preload.cjs') : path.join(__dirname, 'preload.cjs');
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 1200,
    minHeight: 760,
    title: 'Lobster Desktop',
    icon: iconPath,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (isDev()) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
  void ensureDir(MAIL_MIRROR_ROOT);
  const cleanupTimer = setInterval(() => {
    void cleanupIdleWebSessions(false);
  }, 45000);
  createWindow();

  ipcMain.handle('gateway:status', async () => runShell('openclaw gateway status'));
  ipcMain.handle('gateway:start', async () => {
    const install = await runShell('openclaw gateway install');
    const start = await runShell('openclaw gateway start');
    const awaited = await waitForGateway('up', 35000);
    return { install, start, awaited, status: awaited.status || (await runShell('openclaw gateway status')) };
  });
  ipcMain.handle('gateway:stop', async () => {
    const stop = await runShell('openclaw gateway stop');
    const awaited = await waitForGateway('down', 20000);
    return { stop, awaited, status: awaited.status || (await runShell('openclaw gateway status')) };
  });
  ipcMain.handle('gateway:restart', async () => {
    const restart = await runShell('openclaw gateway restart');
    const awaited = await waitForGateway('up', 35000);
    return { restart, awaited, status: awaited.status || (await runShell('openclaw gateway status')) };
  });

  ipcMain.handle('gateway:info', async () => {
    const cfg = await runShell('openclaw config get gateway --json');
    const status = await runShell('openclaw gateway status');
    return { cfg, status };
  });

  ipcMain.handle('user:register', async () =>
    runShell('openclaw onboard --help && printf "\\n请在终端执行: openclaw onboard\\n"'),
  );
  ipcMain.handle('system:status', async () => runShell('openclaw status'));
  ipcMain.handle('plugins:list', async () => runShell('openclaw plugins list'));
  ipcMain.handle('sessions:list', async () => runShell('openclaw sessions'));

  ipcMain.handle('mail:addAccount', async (_e, profile: any) => {
    const accountKey = String(profile?.accountKey || '').trim();
    const mode = String(profile?.mode || '').trim();
    const user = String(profile?.user || '').trim();
    const password = String(profile?.password || '');
    const oauthAccessToken = String(profile?.oauthAccessToken || '');
    const imapHost = String(profile?.imapHost || '');
    const imapPort = Number(profile?.imapPort || 0);
    const imapSecure = typeof profile?.imapSecure === 'boolean' ? profile.imapSecure : undefined;
    const smtpHost = String(profile?.smtpHost || '');
    const smtpPort = Number(profile?.smtpPort || 0);
    const smtpSecure = typeof profile?.smtpSecure === 'boolean' ? profile.smtpSecure : undefined;
    const saved = await upsertManagedAccountLocal({
      accountKey: normalizeAccountKey(accountKey),
      mode: mode || 'web_outlook',
      user: user || undefined,
      password: password || undefined,
      oauthAccessToken: oauthAccessToken || undefined,
      imapHost: imapHost || undefined,
      imapPort: imapPort > 0 ? imapPort : undefined,
      imapSecure,
      smtpHost: smtpHost || undefined,
      smtpPort: smtpPort > 0 ? smtpPort : undefined,
      smtpSecure,
    });
    return {
      ok: true,
      parsed: {
        saved: true,
        account: {
          ...saved,
          password: saved.password ? '***' : undefined,
          oauthAccessToken: saved.oauthAccessToken ? '***' : undefined,
        },
      },
    };
  });

  ipcMain.handle('mail:webLogin', async (_e, accountKey: string, force = false) => ({
    ok: true,
    parsed: await directWebLogin(accountKey, force),
  }));

  ipcMain.handle('mail:listAccounts', async () => {
    const managedRows = await readManagedAccountsLocal();
    const localAccounts = await listLocalWebmailAccounts();
    const fromManaged = parseToolAccounts({
      accounts: managedRows.map((x) => ({
        accountKey: normalizeAccountKey(String(x?.accountKey || '')),
        mode: x?.mode,
        user: x?.user,
      })),
    });
    const fromWeb = parseToolAccounts({
      accounts: localAccounts.map((x) => ({ accountKey: x, mode: 'web_outlook', path: resolveWebStatePath(x) })),
    });
    const map = new Map<string, MailAccountProfile>();
    fromManaged.forEach((x) => map.set(x.accountKey, x));
    fromWeb.forEach((x) => {
      const old = map.get(x.accountKey);
      map.set(x.accountKey, { ...(old || {}), ...x, mode: old?.mode || x.mode || 'web_outlook' });
    });
    localAccounts.forEach((x) => {
      const old = map.get(x);
      map.set(x, { ...(old || {}), accountKey: x, mode: old?.mode || 'web_outlook' });
    });
    const accounts = Array.from(map.values());
    return {
      ok: true,
      parsed: {
        count: accounts.length,
        accounts,
      },
    };
  });

  ipcMain.handle('mail:listFolders', async (_e, accountKey: string) => {
    const mode = await getAccountMode(accountKey);
    if (mode === 'web_outlook') {
      const folders = await runWebAccountOp(accountKey, async (session) => {
        await openWebMail(session.page);
        return collectFolderNames(session.page);
      });
      return { ok: true, parsed: { accountKey, mode, count: folders.length, folders } };
    }
    return unsupportedMode(mode, accountKey, 'listFolders');
  });

  ipcMain.handle('mail:listMessages', async (_e, accountKey: string, folder: string) => {
    const mode = await getAccountMode(accountKey);
    let result: any;
    if (mode === 'web_outlook') {
      const { matched, messages } = await runWebAccountOp(accountKey, async (session) => {
        await openWebMail(session.page);
        const matched = await clickFolder(session.page, folder || 'INBOX');
        const messages = await listWebMessagesInCurrentFolder(session.page, 120);
        return { matched, messages };
      });
      result = { ok: true, parsed: { accountKey, mode, folder, folderMatched: matched, count: messages.length, messages } };
    } else {
      result = unsupportedMode(mode, accountKey, 'listMessages');
    }
    const messages = Array.isArray(result?.parsed?.messages)
      ? result.parsed.messages.map((x: any) => ({ index: Number(x?.index || 0), text: String(x?.text || '') }))
      : [];
    let mirror: any = null;
    if (messages.length > 0) {
      mirror = await syncFolderMirror(accountKey, folder || 'INBOX', messages);
    }
    return { ...result, mirror };
  });

  ipcMain.handle('mail:getMessage', async (_e, accountKey: string, folder: string, rowIndex: number) => {
    const mode = await getAccountMode(accountKey);
    let result: any;
    if (mode === 'web_outlook') {
      const { subject, body } = await runWebAccountOp(accountKey, async (session) => {
        await openWebMail(session.page);
        await openWebRow(session.page, folder || 'INBOX', rowIndex);
        const subject =
          ((await session.page.locator('h1, [data-testid="messageSubject"], [aria-label*="Subject"]').first().textContent()) || '').trim();
        const body =
          ((await session.page.locator('[role="document"], [data-testid="messageBody"], div[contenteditable="false"]').first().innerText()) || '').trim();
        return { subject, body };
      });
      result = { ok: true, parsed: { accountKey, mode, folder, rowIndex, subject, body } };
    } else {
      result = unsupportedMode(mode, accountKey, 'getMessage');
    }
    const subject = String(result?.parsed?.subject || '');
    const body = String(result?.parsed?.body || '');
    const mirror = await syncMessageBodyMirror(accountKey, folder || 'INBOX', rowIndex, subject, body);
    return { ...result, mirror };
  });

  ipcMain.handle('mail:syncAccount', async (_e, accountKey: string) => {
    try {
      const mode = await getAccountMode(accountKey);
      const failures: string[] = [];
      let folders: string[] = [];
      let rows: Array<{ accountKey: string; folder: string; index: number; text: string }> = [];
      let dumpPath = path.join(os.homedir(), '.openclaw', 'linkmail', 'sync-dumps', `${safeName(accountKey)}.json`);
      if (mode === 'web_outlook') {
        const data = await runWebAccountOp(accountKey, async (session) => {
          await openWebMail(session.page);
          const folders = await collectFolderNames(session.page);
          const rows: Array<{ accountKey: string; folder: string; index: number; text: string }> = [];
          for (const folder of folders) {
            await clickFolder(session.page, folder);
            const messages = await listWebMessagesInCurrentFolder(session.page, 120);
            rows.push(...messages.map((m) => ({ accountKey, folder, index: m.index, text: m.text })));
          }
          return { folders, rows };
        });
        folders = data.folders;
        rows = data.rows;
        await ensureDir(path.dirname(dumpPath));
        await writeJson(dumpPath, {
          accountKey,
          mode,
          generatedAt: new Date().toISOString(),
          folders,
          folderCount: folders.length,
          messageCount: rows.length,
          messages: rows,
        });
      } else {
        const fail = unsupportedMode(mode, accountKey, 'syncAccount');
        failures.push(fail.text);
      }
      const grouped = new Map<string, Array<{ index: number; text: string }>>();
      rows.forEach((x) => {
        const key = x.folder || 'INBOX';
        const arr = grouped.get(key) || [];
        arr.push({ index: x.index, text: x.text });
        grouped.set(key, arr);
      });
      const folderSummaries: Array<{ folder: string; count: number; mirror?: any }> = [];
      for (const [folder, messages] of grouped.entries()) {
        const mirror = await syncFolderMirror(accountKey, folder, messages);
        folderSummaries.push({ folder, count: messages.length, mirror });
      }
      await updateAccountManifest(accountKey, { lastFullSyncAt: new Date().toISOString(), folderCount: folders.length });
      return {
        ok: failures.length === 0,
        accountKey,
        folders: folders.length > 0 ? folders : Array.from(grouped.keys()),
        folderCount: folders.length,
        messageCount: rows.length,
        messages: rows,
        errors: failures,
        folderSummaries,
        dumpPath,
        mirrorRoot: MAIL_MIRROR_ROOT,
      };
    } catch (error) {
      return {
        ok: false,
        accountKey,
        folders: [],
        folderCount: 0,
        messageCount: 0,
        messages: [],
        errors: [errorText(error)],
        folderSummaries: [],
        mirrorRoot: MAIL_MIRROR_ROOT,
      };
    }
  });

  ipcMain.handle('mail:deleteMessage', async (_e, accountKey: string, folder: string, rowIndex: number) =>
    (async () => {
      const mode = await getAccountMode(accountKey);
      if (mode === 'web_outlook') {
        await runWebAccountOp(accountKey, async (session) => {
          await openWebMail(session.page);
          await openWebRow(session.page, folder || 'INBOX', rowIndex);
          const clicked = await clickFirst(session.page, [
            'button[aria-label*="删除"]',
            'button[title*="删除"]',
            'button[aria-label*="Delete"]',
            'button[title*="Delete"]',
          ]);
          if (!clicked) await session.page.keyboard.press('Delete').catch(() => undefined);
          await session.page.waitForTimeout(500);
        });
        return { ok: true, parsed: { accountKey, mode, folder, rowIndex, deleted: true } };
      }
      return unsupportedMode(mode, accountKey, 'deleteMessage');
    })(),
  );

  ipcMain.handle('mail:moveMessage', async (_e, accountKey: string, fromFolder: string, rowIndex: number, toFolder: string) =>
    (async () => {
      const mode = await getAccountMode(accountKey);
      if (mode === 'web_outlook') {
        await runWebAccountOp(accountKey, async (session) => {
          await openWebMail(session.page);
          await openWebRow(session.page, fromFolder || 'INBOX', rowIndex);
          const openMove = await clickFirst(session.page, [
            'button[aria-label*="移动"]',
            'button[title*="移动"]',
            'button[aria-label*="Move"]',
            'button[title*="Move"]',
          ]);
          if (!openMove) throw new Error('move button not found');
          await session.page.waitForTimeout(400);
          const target = session.page.locator(`[role="menuitem"]:has-text("${toFolder}")`).first();
          if ((await target.count()) <= 0) throw new Error(`target folder not found: ${toFolder}`);
          await target.click();
          await session.page.waitForTimeout(500);
        });
        return { ok: true, parsed: { accountKey, mode, fromFolder, toFolder, rowIndex, moved: true } };
      }
      return unsupportedMode(mode, accountKey, 'moveMessage');
    })(),
  );

  ipcMain.handle('mail:setFlag', async (_e, accountKey: string, folder: string, rowIndex: number, important: boolean) =>
    (async () => {
      const mode = await getAccountMode(accountKey);
      if (mode === 'web_outlook') {
        await runWebAccountOp(accountKey, async (session) => {
          await openWebMail(session.page);
          await openWebRow(session.page, folder || 'INBOX', rowIndex);
          const btn = session.page
            .locator('button[aria-label*="标记"], button[aria-label*="重要"], button[aria-label*="Flag"], button[title*="Flag"]')
            .first();
          if ((await btn.count()) <= 0) throw new Error('flag button not found');
          const pressed = (await btn.getAttribute('aria-pressed')) === 'true';
          if ((important && !pressed) || (!important && pressed)) await btn.click();
          await session.page.waitForTimeout(300);
        });
        return { ok: true, parsed: { accountKey, mode, folder, rowIndex, important } };
      }
      return unsupportedMode(mode, accountKey, 'setFlag');
    })(),
  );

  ipcMain.handle('mail:syncAll', async () => {
    const managed = parseToolAccounts({ accounts: await readManagedAccountsLocal() });
    const web = await listLocalWebmailAccounts();
    const accountList = Array.from(new Set([...managed.map((x) => x.accountKey), ...web]));
    const summaries: Array<{ accountKey: string; folderCount: number; messageCount: number; errors: string[] }> = [];
    const allRows: Array<{ accountKey: string; folder: string; index: number; text: string }> = [];
    const errors: string[] = [];
    for (const accountKey of accountList) {
      try {
        const dumpPath = path.join(os.homedir(), '.openclaw', 'linkmail', 'sync-dumps', `${safeName(accountKey)}.json`);
        const errs: string[] = [];
        let rows: Array<{ accountKey: string; folder: string; index: number; text: string }> = [];
        let folders: string[] = [];
        const mode = await getAccountMode(accountKey);
        if (mode === 'web_outlook') {
          const data = await runWebAccountOp(accountKey, async (session) => {
            await openWebMail(session.page);
            const folders = await collectFolderNames(session.page);
            const rows: Array<{ accountKey: string; folder: string; index: number; text: string }> = [];
            for (const folder of folders) {
              await clickFolder(session.page, folder);
              const messages = await listWebMessagesInCurrentFolder(session.page, 120);
              rows.push(...messages.map((m) => ({ accountKey, folder, index: m.index, text: m.text })));
            }
            return { folders, rows };
          });
          folders = data.folders;
          rows = data.rows;
          await writeJson(dumpPath, {
            accountKey,
            mode,
            generatedAt: new Date().toISOString(),
            folders,
            folderCount: folders.length,
            messageCount: rows.length,
            messages: rows,
          });
        } else {
          const fail = unsupportedMode(mode, accountKey, 'syncAll');
          errs.push(fail.text);
        }
        const grouped = new Map<string, Array<{ index: number; text: string }>>();
        rows.forEach((x) => {
          const key = x.folder || 'INBOX';
          const arr = grouped.get(key) || [];
          arr.push({ index: x.index, text: x.text });
          grouped.set(key, arr);
        });
        for (const [folder, messages] of grouped.entries()) {
          await syncFolderMirror(accountKey, folder, messages);
        }
        if (folders.length === 0) folders = Array.from(grouped.keys());
        summaries.push({ accountKey, folderCount: folders.length, messageCount: rows.length, errors: errs });
        allRows.push(...rows);
        errors.push(...errs);
      } catch (error) {
        const err = errorText(error);
        summaries.push({ accountKey, folderCount: 0, messageCount: 0, errors: [err] });
        errors.push(`[${accountKey}] ${err}`);
      }
    }
    return {
      ok: errors.length === 0,
      accountCount: accountList.length,
      summaries,
      messageCount: allRows.length,
      messages: allRows,
      errors,
      mirrorRoot: MAIL_MIRROR_ROOT,
    };
  });

  ipcMain.handle('mail:mirrorRoot', async () => ({ root: MAIL_MIRROR_ROOT }));

  ipcMain.handle('chat:send', async (_e, text: string) => callAgent(text, 'lobster-mail-chat'));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('before-quit', () => {
    clearInterval(cleanupTimer);
    void cleanupIdleWebSessions(true);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
