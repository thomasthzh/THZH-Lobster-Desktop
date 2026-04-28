import { useEffect, useMemo, useRef, useState } from 'react';
import lobsterIcon from './lobster-icon.png';

type Workspace = { id: string; name: string; icon: string };
type AccountMode = 'web_outlook' | 'qq_authcode' | 'netease_password' | 'gmail_api';
type AccountProfile = {
  accountKey: string;
  mode: AccountMode;
  user?: string;
  loggedIn?: boolean;
};
type MailRow = {
  key: string;
  index: number;
  text: string;
  from: string;
  subject: string;
  time: string;
  unread: boolean;
  accountKey: string;
  folder: string;
};
type MailMeta = {
  userRead: boolean;
  aiRead: boolean;
  important: boolean;
  newUnread: boolean;
};
type SelectedMail = {
  key: string;
  accountKey: string;
  folder: string;
  index: number;
  subject: string;
  body: string;
  aiSummary: string;
};
type ActionState = {
  name: string;
  status: 'idle' | 'running' | 'success' | 'error';
  detail: string;
};
type GatewayDetails = {
  status: string;
  wsUrl: string;
  dashboard: string;
  tokenHint: string;
  configPath: string;
  modeHint: string;
};
type SyncResult = {
  accountKey: string;
  folders: string[];
  rows: MailRow[];
  errors: string[];
};
type OtpHint = {
  code: string;
  time: string;
  source: string;
};
type NewAccountForm = {
  accountKey: string;
  mode: AccountMode;
  user: string;
  password: string;
  oauthAccessToken: string;
  imapHost: string;
  imapPort: string;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: string;
  smtpSecure: boolean;
};
type MailContextMenu = {
  x: number;
  y: number;
  mail: MailRow;
};

const WORKSPACES: Workspace[] = [
  { id: 'mail', name: 'Outlook Mail', icon: '✉️' },
  { id: 'plugins', name: '插件扩展', icon: '🧩' },
  { id: 'dev', name: '开发工作区', icon: '🛠️' },
];

const PRESET_PROMPTS = [
  '整理当前文件夹未读邮件：输出优先级、待办和建议回复草稿。',
  '基于当前邮件内容生成简短中文回复草稿。',
  '对当前邮件列表做主题聚类，并给每类一句总结。',
  '列出高优先级且48小时内需要处理的邮件。',
];
const CACHE_KEY = 'lobster-mail-cache-v1';

function parseJsonBlock(text: string) {
  const cleaned = text.replace(/```json|```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const s = cleaned.indexOf('{');
    const e = cleaned.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try {
        return JSON.parse(cleaned.slice(s, e + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function hashText(input: string) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h += (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24);
  }
  return (h >>> 0).toString(16);
}

function parseMailRow(raw: { index: number; text: string }, accountKey: string, folder: string): MailRow {
  const text = raw.text || '';
  const unread = /\bunread\b|未读/i.test(text);
  const segments = text.split(' ').filter(Boolean);
  const maybeTime = segments.find((s) => /\d{1,2}:\d{2}|\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s)) || '';
  const from = segments.slice(0, 2).join(' ').slice(0, 40) || '(未知发件人)';
  const subject = text.slice(0, 120) || '(无主题)';
  const key = `${accountKey}:${folder}:${hashText(`${raw.index}|${subject}|${text}`)}`;
  return {
    key,
    index: raw.index,
    text,
    from,
    subject,
    time: maybeTime,
    unread,
    accountKey,
    folder,
  };
}

function apiText(result: any) {
  if (!result) return '';
  if (typeof result.stdout === 'string' || typeof result.stderr === 'string') {
    return `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  }
  if (typeof result.text === 'string' && result.text.trim()) return result.text;
  return JSON.stringify(result, null, 2);
}

function dedupeMails(rows: MailRow[]) {
  const map = new Map<string, MailRow>();
  rows.forEach((r) => {
    if (!map.has(r.key)) map.set(r.key, r);
  });
  return Array.from(map.values());
}

function collectFailures(input: any, bucket: string[] = [], path = 'root'): string[] {
  if (input === null || input === undefined) return bucket;
  if (Array.isArray(input)) {
    input.forEach((item, index) => collectFailures(item, bucket, `${path}[${index}]`));
    return bucket;
  }
  if (typeof input === 'object') {
    const item = input as any;
    if (item.ok === false || (typeof item.code === 'number' && item.code !== 0)) {
      const lines = [`${path} 失败`];
      if (typeof item.code === 'number') lines.push(`code: ${item.code}`);
      if (typeof item.command === 'string') lines.push(`command: ${item.command}`);
      if (typeof item.stderr === 'string' && item.stderr.trim()) lines.push(`stderr: ${item.stderr.trim()}`);
      if (typeof item.text === 'string' && item.text.trim()) lines.push(`text: ${item.text.trim()}`);
      bucket.push(lines.join('\n'));
    }
    Object.entries(item).forEach(([key, value]) => {
      if (key === 'raw') return;
      if (typeof value === 'object' && value !== null) collectFailures(value, bucket, `${path}.${key}`);
    });
  }
  return bucket;
}

function parseGatewayDetails(result: any): GatewayDetails {
  const cfgText = apiText(result?.cfg);
  const statusText = apiText(result?.status);
  const whole = `${cfgText}\n${statusText}`;
  const wsUrl = whole.match(/Probe target:\s*(\S+)/i)?.[1] || '未知';
  const dashboard = whole.match(/Dashboard:\s*(\S+)/i)?.[1] || '未知';
  const configPath = whole.match(/Config \(cli\):\s*(.+)/i)?.[1]?.trim() || '未知';
  const tokenRaw = whole.match(/token[^\n:=]*[:=]\s*([A-Za-z0-9._-]{10,})/i)?.[1] || '';
  const tokenHint = tokenRaw ? `${tokenRaw.slice(0, 6)}...${tokenRaw.slice(-4)}` : '已启用（隐藏）';
  const status = /Runtime:\s+running/i.test(whole) ? '已开启' : /Runtime:/i.test(whole) ? '未就绪' : '未知';
  return {
    status,
    wsUrl,
    dashboard,
    tokenHint,
    configPath,
    modeHint: '邮箱插件仅走网页登录授权（与网易邮箱大师同路径）',
  };
}

function extractAccountKeys(rawText: string, obj: any): string[] {
  const fromJson = Array.isArray(obj?.accounts)
    ? obj.accounts.map((x: any) => String(x?.accountKey || '')).filter(Boolean)
    : [];
  const fromRegex: string[] = [];
  const reg = /"accountKey"\s*:\s*"([^"]+)"/g;
  let m: RegExpExecArray | null = null;
  while ((m = reg.exec(rawText)) !== null) {
    if (m[1]) fromRegex.push(m[1]);
  }
  return Array.from(new Set([...fromJson, ...fromRegex]));
}

function parseAccountProfiles(rawText: string, obj: any): AccountProfile[] {
  if (Array.isArray(obj?.accounts)) {
    const rows = obj.accounts
      .map((x: any) => ({
        accountKey: String(x?.accountKey || '').trim(),
        mode: String(x?.mode || 'web_outlook') as AccountMode,
        user: typeof x?.user === 'string' ? x.user : undefined,
      }))
      .filter((x: AccountProfile) => !!x.accountKey);
    if (rows.length > 0) return rows;
  }
  return extractAccountKeys(rawText, obj).map((accountKey) => ({ accountKey, mode: 'web_outlook' as AccountMode }));
}

function findOtpCodes(text: string): string[] {
  const out: string[] = [];
  const primary = /(验证码|verification code|otp|one[-\s]?time|code)\D{0,24}(\d{4,8})/gi;
  let m: RegExpExecArray | null = null;
  while ((m = primary.exec(text)) !== null) {
    if (m[2]) out.push(m[2]);
  }
  const fallback = /\b\d{6}\b/g;
  while ((m = fallback.exec(text)) !== null) {
    if (m[0]) out.push(m[0]);
  }
  return Array.from(new Set(out));
}

export default function App() {
  const [activeWorkspace, setActiveWorkspace] = useState('mail');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [gatewayState, setGatewayState] = useState('未知');
  const [gatewayLog, setGatewayLog] = useState('');
  const [busy, setBusy] = useState(false);
  const [autoSyncing, setAutoSyncing] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState('');
  const [actionState, setActionState] = useState<ActionState>({ name: '就绪', status: 'idle', detail: '' });
  const [sessionError, setSessionError] = useState('');
  const [gatewayDetails, setGatewayDetails] = useState<GatewayDetails>({
    status: '未知',
    wsUrl: '未知',
    dashboard: '未知',
    tokenHint: '未知',
    configPath: '未知',
    modeHint: '邮箱插件仅走网页登录授权（与网易邮箱大师同路径）',
  });

  const [accounts, setAccounts] = useState<AccountProfile[]>([]);
  const [activeAccount, setActiveAccount] = useState('');
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [newAccount, setNewAccount] = useState<NewAccountForm>({
    accountKey: '',
    mode: 'web_outlook',
    user: '',
    password: '',
    oauthAccessToken: '',
    imapHost: '',
    imapPort: '',
    imapSecure: true,
    smtpHost: '',
    smtpPort: '',
    smtpSecure: false,
  });

  const [folders, setFolders] = useState<string[]>([]);
  const [activeFolder, setActiveFolder] = useState('INBOX');
  const [mails, setMails] = useState<MailRow[]>([]);
  const [mailMeta, setMailMeta] = useState<Record<string, MailMeta>>({});
  const [selectedMail, setSelectedMail] = useState<SelectedMail | null>(null);
  const [draggingMailKey, setDraggingMailKey] = useState('');
  const [mailContextMenu, setMailContextMenu] = useState<MailContextMenu | null>(null);
  const [mailBodyCache, setMailBodyCache] = useState<Record<string, { subject: string; body: string; aiSummary: string }>>({});
  const [chatInput, setChatInput] = useState('');
  const [chat, setChat] = useState<Array<{ role: 'user' | 'assistant'; text: string }>>([]);
  const [terminalLines, setTerminalLines] = useState<string[]>(['[system] ready']);
  const [otpHints, setOtpHints] = useState<OtpHint[]>([]);

  const bridgeReady = typeof window !== 'undefined' && !!window.lobsterAPI;
  const syncLock = useRef(false);
  const openMessageReq = useRef(0);

  const visibleAccounts = useMemo(
    () => Array.from(new Set(accounts.map((x) => x.accountKey).filter(Boolean))),
    [accounts],
  );
  const unreadNewCount = useMemo(
    () => Object.values(mailMeta).filter((m) => m.newUnread && !m.userRead && !m.aiRead).length,
    [mailMeta],
  );

  useEffect(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return;
      const cache = JSON.parse(raw);
      if (Array.isArray(cache.accounts)) {
        const rows = cache.accounts
          .map((x: any) => ({
            accountKey: String(x?.accountKey || '').trim(),
            mode: String(x?.mode || 'web_outlook') as AccountMode,
            user: typeof x?.user === 'string' ? x.user : undefined,
          }))
          .filter((x: AccountProfile) => !!x.accountKey);
        setAccounts(rows);
      }
      if (Array.isArray(cache.folders)) setFolders(cache.folders);
      if (Array.isArray(cache.mails)) setMails(cache.mails);
      if (cache.mailMeta && typeof cache.mailMeta === 'object') setMailMeta(cache.mailMeta);
      if (typeof cache.activeAccount === 'string' && cache.activeAccount) setActiveAccount(cache.activeAccount);
      if (typeof cache.activeFolder === 'string' && cache.activeFolder) setActiveFolder(cache.activeFolder);
      if (typeof cache.lastSyncAt === 'string') setLastSyncAt(cache.lastSyncAt);
    } catch {
      // ignore bad cache
    }
  }, []);

  useEffect(() => {
    const payload = {
      accounts,
      folders,
      mails,
      mailMeta,
      activeAccount,
      activeFolder,
      lastSyncAt,
    };
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
    } catch {
      // ignore quota/cache errors
    }
  }, [accounts, folders, mails, mailMeta, activeAccount, activeFolder, lastSyncAt]);

  function requireApi() {
    if (!window.lobsterAPI) {
      throw new Error('桌面桥接未加载（lobsterAPI 不存在）。请完全退出 app 后重新打开最新构建。');
    }
    return window.lobsterAPI;
  }

  function setErrorLog(prefix: string, error: unknown) {
    const detail = error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error);
    setActionState({ name: prefix, status: 'error', detail });
    setGatewayLog(`${prefix}\n${detail}`);
    pushTerminal(`error ${prefix}: ${detail.split('\n')[0]}`);
    collectOtpFromText(prefix, detail);
  }

  function nowClock() {
    return new Date().toLocaleTimeString();
  }

  function pushTerminal(line: string) {
    const text = `[${nowClock()}] ${line}`;
    setTerminalLines((prev) => [...prev.slice(-79), text]);
  }

  function collectOtpFromText(source: string, text: string) {
    const codes = findOtpCodes(text);
    if (codes.length === 0) return;
    const time = nowClock();
    setOtpHints((prev) => {
      const map = new Map<string, OtpHint>();
      prev.forEach((x) => map.set(x.code, x));
      codes.forEach((code) => map.set(code, { code, time, source }));
      return Array.from(map.values()).slice(-6);
    });
    pushTerminal(`otp detected from ${source}: ${codes.join(', ')}`);
  }

  function writeLog(text: string) {
    if (!text) return;
    setGatewayLog((prev) => {
      const merged = prev ? `${text}\n\n${prev}` : text;
      return merged.slice(0, 20000);
    });
    const oneLine = text.replace(/\s+/g, ' ').slice(0, 160);
    pushTerminal(`log ${oneLine}`);
    collectOtpFromText('log', text);
  }

  function mergeMetaWithRows(rows: MailRow[]) {
    setMailMeta((prev) => {
      const next: Record<string, MailMeta> = { ...prev };
      rows.forEach((row) => {
        const old = next[row.key];
        if (!old) {
          next[row.key] = {
            userRead: !row.unread,
            aiRead: false,
            important: false,
            newUnread: row.unread,
          };
          return;
        }
        next[row.key] = {
          ...old,
          newUnread: old.userRead || old.aiRead || !row.unread ? false : old.newUnread,
        };
      });
      return next;
    });
  }

  async function refreshStatus() {
    try {
      const api = requireApi();
      const res = await api.gatewayStatus();
      const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      if (text) writeLog(text);
      const status = text.includes('Runtime: running') && text.includes('Connectivity probe: ok') ? '已开启' : '未就绪';
      setGatewayState(status);
    } catch (error) {
      setGatewayState('异常');
      setErrorLog('读取网关状态失败', error);
    }
  }

  async function refreshGatewayDetails() {
    try {
      const api = requireApi();
      const res = await api.gatewayInfo();
      const details = parseGatewayDetails(res);
      setGatewayDetails(details);
      setGatewayState(details.status);
    } catch (error) {
      setErrorLog('读取网关详情失败', error);
    }
  }

  async function refreshAccounts() {
    try {
      const api = requireApi();
      const res = await api.mailListAccounts();
      const rawText = apiText(res);
      const obj = res?.parsed && typeof res.parsed === 'object' ? res.parsed : parseJsonBlock(rawText);
      const fromApi = parseAccountProfiles(rawText, obj);
      const oldMap = new Map(accounts.map((x) => [x.accountKey, x]));
      const merged = fromApi.map((x) => ({
        ...oldMap.get(x.accountKey),
        ...x,
        loggedIn: true,
      }));
      setAccounts(merged);
      if (merged.length > 0 && !merged.some((x) => x.accountKey === activeAccount)) {
        setActiveAccount(merged[0].accountKey);
      }
      writeLog(rawText);
    } catch (error) {
      setErrorLog('读取账号列表失败', error);
    }
  }

  async function runAction(name: string, fn: () => Promise<any>) {
    setBusy(true);
    setActionState({ name, status: 'running', detail: '执行中...' });
    pushTerminal(`run ${name}`);
    try {
      const res = await fn();
      const text = apiText(res);
      if (text) writeLog(text);
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name, status: 'error', detail: failures.join('\n\n') });
        pushTerminal(`fail ${name}`);
      } else {
        setActionState({ name, status: 'success', detail: '操作成功' });
        pushTerminal(`ok ${name}`);
      }
      await refreshStatus();
      await refreshGatewayDetails();
    } catch (error) {
      setErrorLog(`${name}失败`, error);
    } finally {
      setBusy(false);
    }
  }

  function withModeDefaults(form: NewAccountForm): NewAccountForm {
    if (form.mode === 'qq_authcode') {
      return {
        ...form,
        imapHost: form.imapHost || 'imap.qq.com',
        imapPort: form.imapPort || '993',
        imapSecure: true,
        smtpHost: form.smtpHost || 'smtp.qq.com',
        smtpPort: form.smtpPort || '465',
        smtpSecure: true,
      };
    }
    if (form.mode === 'netease_password') {
      return {
        ...form,
        imapHost: form.imapHost || 'imap.163.com',
        imapPort: form.imapPort || '993',
        imapSecure: true,
        smtpHost: form.smtpHost || 'smtp.163.com',
        smtpPort: form.smtpPort || '465',
        smtpSecure: true,
      };
    }
    if (form.mode === 'gmail_api') {
      return {
        ...form,
        imapHost: form.imapHost || 'imap.gmail.com',
        imapPort: form.imapPort || '993',
        imapSecure: true,
        smtpHost: form.smtpHost || 'smtp.gmail.com',
        smtpPort: form.smtpPort || '587',
        smtpSecure: false,
      };
    }
    return form;
  }

  async function webLogin(accountKey: string, force = false) {
    setBusy(true);
    setActionState({ name: `网页登录(${accountKey})`, status: 'running', detail: '请在浏览器中完成登录授权...' });
    pushTerminal(`run 网页登录 ${accountKey}`);
    try {
      const api = requireApi();
      const res = await api.mailWebLogin(accountKey, force);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name: `网页登录(${accountKey})`, status: 'error', detail: failures.join('\n\n') });
        pushTerminal(`fail 网页登录 ${accountKey}`);
      } else {
        setActionState({ name: `网页登录(${accountKey})`, status: 'success', detail: '网页登录会话已保存（网易邮箱大师同路径）' });
        pushTerminal(`ok 网页登录 ${accountKey}`);
      }
      await refreshAccounts();
      await syncSpecificAccountAllMails(accountKey, true);
    } catch (error) {
      setErrorLog('网页登录失败', error);
    } finally {
      setBusy(false);
    }
  }

  async function addOrUpdateAccount() {
    const form = withModeDefaults(newAccount);
    const accountKey = form.accountKey.trim();
    if (!accountKey) {
      setActionState({ name: '添加账号', status: 'error', detail: '请输入账号标识（建议填邮箱地址）' });
      return;
    }
    if (form.mode !== 'web_outlook' && !form.user.trim()) {
      setActionState({ name: '添加账号', status: 'error', detail: '该模式需要填写邮箱账号' });
      return;
    }
    if ((form.mode === 'qq_authcode' || form.mode === 'netease_password') && !form.password.trim()) {
      setActionState({ name: '添加账号', status: 'error', detail: '该模式需要密码/授权码' });
      return;
    }
    if (form.mode === 'gmail_api' && !form.oauthAccessToken.trim()) {
      setActionState({ name: '添加账号', status: 'error', detail: 'Gmail API 模式需要 OAuth Access Token' });
      return;
    }

    setBusy(true);
    setActionState({ name: '添加账号', status: 'running', detail: `正在注册账号 ${accountKey}...` });
    pushTerminal(`run 添加账号 ${accountKey} (${form.mode})`);
    try {
      const api = requireApi();
      const upsertPayload = {
        accountKey,
        mode: form.mode,
        user: form.user.trim() || undefined,
        password: form.password || undefined,
        oauthAccessToken: form.oauthAccessToken || undefined,
        imapHost: form.imapHost || undefined,
        imapPort: form.imapPort ? Number(form.imapPort) : undefined,
        imapSecure: form.imapSecure,
        smtpHost: form.smtpHost || undefined,
        smtpPort: form.smtpPort ? Number(form.smtpPort) : undefined,
        smtpSecure: form.smtpSecure,
      };
      const res = await api.mailAddAccount(upsertPayload);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name: '添加账号', status: 'error', detail: failures.join('\n\n') });
        return;
      }
      setAccountModalOpen(false);
      setActiveAccount(accountKey);
      await refreshAccounts();
      if (form.mode === 'web_outlook') {
        await webLogin(accountKey, false);
      } else {
        await syncSpecificAccountAllMails(accountKey, true);
      }
    } catch (error) {
      setErrorLog('添加账号失败', error);
    } finally {
      setBusy(false);
    }
  }

  async function loadFolders(accountKey: string) {
    setActionState({ name: `读取文件夹(${accountKey})`, status: 'running', detail: '执行中...' });
    try {
      const api = requireApi();
      const res = await api.mailListFolders(accountKey);
      const obj = parseJsonBlock(apiText(res));
      if (Array.isArray(obj?.folders)) {
        setFolders(obj.folders);
        if (obj.folders.length > 0) setActiveFolder(obj.folders[0]);
      }
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name: `读取文件夹(${accountKey})`, status: 'error', detail: failures.join('\n\n') });
      } else {
        setActionState({ name: `读取文件夹(${accountKey})`, status: 'success', detail: `共 ${obj?.count ?? 0} 个文件夹` });
      }
    } catch (error) {
      setErrorLog('读取文件夹失败', error);
    }
  }

  async function loadMessages(accountKey: string, folder: string) {
    setActionState({ name: `读取邮件(${accountKey}/${folder})`, status: 'running', detail: '执行中...' });
    try {
      const api = requireApi();
      const res = await api.mailListMessages(accountKey, folder);
      const obj = parseJsonBlock(apiText(res));
      const rows: MailRow[] = Array.isArray(obj?.messages)
        ? obj.messages.map((m: any) => parseMailRow(m, accountKey, folder))
        : [];
      mergeMetaWithRows(rows);
      setMails(rows);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name: `读取邮件(${accountKey}/${folder})`, status: 'error', detail: failures.join('\n\n') });
      } else {
        setActionState({ name: `读取邮件(${accountKey}/${folder})`, status: 'success', detail: `共 ${rows.length} 封` });
      }
    } catch (error) {
      setErrorLog('读取邮件列表失败', error);
    }
  }

  async function loadMessagesAggregate(folder: string) {
    setActionState({ name: `聚合读取(${folder})`, status: 'running', detail: '正在聚合多个账号...' });
    try {
      const api = requireApi();
      const targetAccounts = visibleAccounts;
      const allRows: MailRow[] = [];
      const errors: string[] = [];
      const settled = await Promise.allSettled(
        targetAccounts.map(async (acc) => {
          const res = await api.mailListMessages(acc, folder);
          const obj = parseJsonBlock(apiText(res));
          const rows = Array.isArray(obj?.messages) ? obj.messages.map((m: any) => parseMailRow(m, acc, folder)) : [];
          const failures = collectFailures(res);
          return { acc, rows, failures };
        }),
      );
      settled.forEach((x, idx) => {
        const acc = targetAccounts[idx];
        if (x.status === 'rejected') {
          errors.push(`[${acc}] ${String(x.reason)}`);
          return;
        }
        allRows.push(...x.value.rows);
        if (x.value.failures.length > 0) errors.push(...x.value.failures.map((f) => `[${acc}] ${f}`));
      });
      const deduped = dedupeMails(allRows);
      mergeMetaWithRows(deduped);
      setMails(deduped);
      writeLog(`已聚合 ${targetAccounts.length} 个账号，邮件 ${deduped.length} 条`);
      if (errors.length > 0) {
        setActionState({ name: `聚合读取(${folder})`, status: 'error', detail: errors.join('\n\n') });
      } else {
        setActionState({ name: `聚合读取(${folder})`, status: 'success', detail: `成功聚合 ${deduped.length} 条邮件` });
      }
    } catch (error) {
      setErrorLog('聚合读取失败', error);
    }
  }

  async function openMessage(mail: MailRow) {
    const cached = mailBodyCache[mail.key];
    const quickBody = cached?.body || `正在读取邮件正文...\n\n${mail.text}`;
    const quickSubject = cached?.subject || `[${mail.accountKey}] ${mail.subject}`;
    setSelectedMail({
      key: mail.key,
      accountKey: mail.accountKey,
      folder: mail.folder,
      index: mail.index,
      subject: quickSubject,
      body: quickBody,
      aiSummary: cached?.aiSummary || '',
    });
    setMailMeta((prev) => ({
      ...prev,
      [mail.key]: {
        ...(prev[mail.key] || { aiRead: false, important: false, newUnread: false, userRead: false }),
        userRead: true,
        newUnread: false,
      },
    }));
    setActionState({ name: `读取邮件详情(${mail.accountKey})`, status: 'running', detail: '执行中...' });
    const reqId = Date.now();
    openMessageReq.current = reqId;
    try {
      const api = requireApi();
      const res = await api.mailGetMessage(mail.accountKey, mail.folder, mail.index);
      if (openMessageReq.current !== reqId) return;
      const obj = parseJsonBlock(apiText(res));
      const body = obj?.body || apiText(res);
      const next = {
        key: mail.key,
        accountKey: mail.accountKey,
        folder: mail.folder,
        index: mail.index,
        subject: `[${mail.accountKey}] ${obj?.subject || mail.subject}`,
        body,
        aiSummary: cached?.aiSummary || '',
      };
      setSelectedMail(next);
      setMailBodyCache((prev) => ({
        ...prev,
        [mail.key]: { subject: next.subject, body: next.body, aiSummary: next.aiSummary },
      }));
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setActionState({ name: `读取邮件详情(${mail.accountKey})`, status: 'error', detail: failures.join('\n\n') });
      } else {
        setActionState({ name: `读取邮件详情(${mail.accountKey})`, status: 'success', detail: '已加载正文并标记为已读' });
      }
    } catch (error) {
      setErrorLog('读取邮件详情失败', error);
    }
  }

  async function sendChat(custom?: string, appendAsUser = true) {
    const text = (custom ?? chatInput).trim();
    if (!text) return '';
    setBusy(true);
    setActionState({ name: 'OpenClaw 会话', status: 'running', detail: '会话请求发送中...' });
    pushTerminal(`run 会话 ${text.slice(0, 48)}`);
    setSessionError('');
    try {
      const api = requireApi();
      if (appendAsUser) setChat((p) => [...p, { role: 'user', text }]);
      if (!custom) setChatInput('');
      const res = await api.sendChat(text);
      const responseText = apiText(res) || '(空回复)';
      setChat((p) => [...p, { role: 'assistant', text: responseText }]);
      writeLog(responseText);
      const failures = collectFailures(res);
      if (failures.length > 0) {
        const detail = failures.join('\n\n');
        setSessionError(detail);
        setActionState({ name: 'OpenClaw 会话', status: 'error', detail });
        pushTerminal('fail 会话');
      } else {
        setActionState({ name: 'OpenClaw 会话', status: 'success', detail: '会话回复成功' });
        pushTerminal('ok 会话');
      }
      return responseText;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setChat((p) => [...p, { role: 'assistant', text: `会话失败：${detail}` }]);
      setSessionError(detail);
      setErrorLog('OpenClaw 对话失败', error);
      pushTerminal('fail 会话异常');
      return '';
    } finally {
      setBusy(false);
    }
  }

  async function aiReadSelectedMail() {
    if (!selectedMail) return;
    const prompt = `请代读这封邮件并输出：1) 一句话摘要 2) 待办 3) 推荐回复草稿\n主题:${selectedMail.subject}\n正文:${selectedMail.body.slice(0, 8000)}`;
    const result = await sendChat(prompt, false);
    if (!result) return;
    setSelectedMail((prev) => {
      if (!prev) return prev;
      const next = { ...prev, aiSummary: result };
      setMailBodyCache((cache) => ({
        ...cache,
        [next.key]: { subject: next.subject, body: next.body, aiSummary: next.aiSummary },
      }));
      return next;
    });
    setMailMeta((prev) => ({
      ...prev,
      [selectedMail.key]: {
        ...(prev[selectedMail.key] || { userRead: false, important: false, newUnread: false, aiRead: false }),
        aiRead: true,
        newUnread: false,
      },
    }));
  }

  async function aiFlagSelectedMail() {
    if (!selectedMail) return;
    const prompt = `请判断这封邮件是否应标记为重要（仅回复 YES 或 NO）\n主题:${selectedMail.subject}\n正文:${selectedMail.body.slice(0, 6000)}`;
    const result = (await sendChat(prompt, false)).toUpperCase();
    if (!result) return;
    const yes = /\bYES\b|是|重要/.test(result);
    const row = mails.find((m) => m.key === selectedMail.key);
    if (row) {
      await setFlagRemote(row, yes);
    } else {
      applyLocalFlag(selectedMail.key, yes);
      setActionState({ name: 'AI 重要标记', status: 'success', detail: yes ? 'AI 已标记 🚩' : 'AI 判断为非重要' });
    }
  }

  function applyLocalFlag(mailKey: string, important: boolean) {
    setMailMeta((prev) => ({
      ...prev,
      [mailKey]: {
        ...(prev[mailKey] || { userRead: false, important: false, newUnread: false, aiRead: false }),
        important,
      },
    }));
  }

  async function setFlagRemote(mail: MailRow, important: boolean) {
    const prevImportant = mailMeta[mail.key]?.important || false;
    applyLocalFlag(mail.key, important);
    setActionState({ name: important ? '标记🚩' : '取消🚩', status: 'running', detail: `正在处理 ${mail.accountKey}/${mail.folder}` });
    try {
      const api = requireApi();
      const res = await api.mailSetFlag(mail.accountKey, mail.folder, mail.index, important);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        applyLocalFlag(mail.key, prevImportant);
        setActionState({ name: important ? '标记🚩' : '取消🚩', status: 'error', detail: failures.join('\n\n') });
        return;
      }
      setActionState({ name: important ? '标记🚩' : '取消🚩', status: 'success', detail: '已同步到服务器' });
    } catch (error) {
      applyLocalFlag(mail.key, prevImportant);
      setErrorLog('设置重要标记失败', error);
    }
  }

  async function deleteMailRemote(mail: MailRow) {
    const snapshot = mails;
    setMails((prev) => prev.filter((x) => x.key !== mail.key));
    if (selectedMail?.key === mail.key) setSelectedMail(null);
    setActionState({ name: '删除邮件', status: 'running', detail: `正在删除 ${mail.accountKey}/${mail.folder}` });
    try {
      const api = requireApi();
      const res = await api.mailDeleteMessage(mail.accountKey, mail.folder, mail.index);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setMails(snapshot);
        setActionState({ name: '删除邮件', status: 'error', detail: failures.join('\n\n') });
        return;
      }
      setActionState({ name: '删除邮件', status: 'success', detail: '删除成功，已同步服务器' });
      void loadMessages(mail.accountKey, mail.folder);
    } catch (error) {
      setMails(snapshot);
      setErrorLog('删除邮件失败', error);
    }
  }

  async function moveMailRemote(mail: MailRow, toFolder: string) {
    if (!toFolder || toFolder === mail.folder) return;
    const snapshot = mails;
    setMails((prev) => prev.filter((x) => x.key !== mail.key));
    if (selectedMail?.key === mail.key) setSelectedMail(null);
    setActionState({ name: '移动邮件', status: 'running', detail: `正在移动到 ${toFolder}` });
    try {
      const api = requireApi();
      const res = await api.mailMoveMessage(mail.accountKey, mail.folder, mail.index, toFolder);
      writeLog(apiText(res));
      const failures = collectFailures(res);
      if (failures.length > 0) {
        setMails(snapshot);
        setActionState({ name: '移动邮件', status: 'error', detail: failures.join('\n\n') });
        return;
      }
      setActionState({ name: '移动邮件', status: 'success', detail: `已移动到 ${toFolder}` });
      void loadMessages(mail.accountKey, activeFolder || toFolder);
    } catch (error) {
      setMails(snapshot);
      setErrorLog('移动邮件失败', error);
    }
  }

  async function syncOneAccountAllFolders(accountKey: string): Promise<SyncResult> {
    const api = requireApi();
    if (typeof api.mailSyncAccount === 'function') {
      const fast = await api.mailSyncAccount(accountKey);
      const rows: MailRow[] = Array.isArray(fast?.messages)
        ? fast.messages.map((m: any) =>
            parseMailRow(
              { index: Number(m?.index || 0), text: String(m?.text || '') },
              String(m?.accountKey || accountKey),
              String(m?.folder || 'INBOX'),
            ),
          )
        : [];
      return {
        accountKey,
        folders: Array.isArray(fast?.folders) ? fast.folders : ['INBOX'],
        rows,
        errors: Array.isArray(fast?.errors) ? fast.errors : [],
      };
    }

    const foldersRes = await api.mailListFolders(accountKey);
    const foldersObj = parseJsonBlock(apiText(foldersRes));
    const folders = Array.isArray(foldersObj?.folders) && foldersObj.folders.length > 0 ? foldersObj.folders : ['INBOX'];
    const folderFailures = collectFailures(foldersRes);
    if (folderFailures.length > 0) {
      return {
        accountKey,
        folders: [],
        rows: [],
        errors: folderFailures.map((f) => `[${accountKey}] ${f}`),
      };
    }

    const settled = await Promise.allSettled(
      folders.map(async (folder: string) => {
        const res = await api.mailListMessages(accountKey, folder);
        const obj = parseJsonBlock(apiText(res));
        const failures = collectFailures(res);
        const rows = Array.isArray(obj?.messages) ? obj.messages.map((m: any) => parseMailRow(m, accountKey, folder)) : [];
        return { folder, rows, failures };
      }),
    );

    const rows: MailRow[] = [];
    const errors: string[] = [];
    settled.forEach((s, idx) => {
      const folder = folders[idx];
      if (s.status === 'rejected') {
        errors.push(`[${accountKey}/${folder}] ${String(s.reason)}`);
        return;
      }
      rows.push(...s.value.rows);
      if (s.value.failures.length > 0) errors.push(...s.value.failures.map((f: string) => `[${accountKey}/${folder}] ${f}`));
    });

    return { accountKey, folders, rows, errors };
  }

  async function syncOneAccountInbox(accountKey: string): Promise<SyncResult> {
    const api = requireApi();
    const folder = 'INBOX';
    const res = await api.mailListMessages(accountKey, folder);
    const obj = parseJsonBlock(apiText(res));
    const failures = collectFailures(res);
    const rows = Array.isArray(obj?.messages) ? obj.messages.map((m: any) => parseMailRow(m, accountKey, folder)) : [];
    return {
      accountKey,
      folders: [folder],
      rows,
      errors: failures.map((f) => `[${accountKey}/${folder}] ${f}`),
    };
  }

  async function syncSpecificAccountAllMails(accountKey: string, showAsAction: boolean) {
    if (!bridgeReady) return;
    if (showAsAction) {
      setActionState({ name: `全量拉取(${accountKey})`, status: 'running', detail: '正在拉取该邮箱全部文件夹...' });
    }
    try {
      const result = await syncOneAccountAllFolders(accountKey);
      const deduped = dedupeMails(result.rows);
      mergeMetaWithRows(deduped);
      setMails((prev) => dedupeMails([...deduped, ...prev]));
      if (result.folders.length > 0 && accountKey === activeAccount) setFolders(result.folders);
      setLastSyncAt(new Date().toLocaleTimeString());
      if (result.errors.length > 0) {
        setActionState({ name: `全量拉取(${accountKey})`, status: 'error', detail: result.errors.join('\n\n') });
      } else if (showAsAction) {
        setActionState({
          name: `全量拉取(${accountKey})`,
          status: 'success',
          detail: `完成：${result.folders.length} 个文件夹，${deduped.length} 封邮件`,
        });
      }
    } catch (error) {
      if (showAsAction) setErrorLog(`全量拉取(${accountKey})失败`, error);
    }
  }

  async function autoSyncAllAccounts(showAsAction: boolean) {
    if (!bridgeReady) return;
    if (syncLock.current) return;
    const targets = visibleAccounts;
    if (targets.length === 0) return;

    syncLock.current = true;
    setAutoSyncing(true);
    if (showAsAction) setActionState({ name: '自动拉取新邮件', status: 'running', detail: '正在同步已登录账号...' });
    try {
      const incoming: MailRow[] = [];
      const errors: string[] = [];
      const settled = await Promise.allSettled(targets.map((acc) => syncOneAccountInbox(acc)));
      settled.forEach((s, idx) => {
        const acc = targets[idx];
        if (s.status === 'rejected') {
          errors.push(`[${acc}] ${String(s.reason)}`);
          return;
        }
        incoming.push(...s.value.rows);
        if (s.value.errors.length > 0) errors.push(...s.value.errors);
      });

      const dedupedIncoming = dedupeMails(incoming);
      mergeMetaWithRows(dedupedIncoming);
      setMails((prev) => dedupeMails([...dedupedIncoming, ...prev]));
      setLastSyncAt(new Date().toLocaleTimeString());

      if (errors.length > 0) {
        setActionState({ name: '自动拉取新邮件', status: 'error', detail: errors.join('\n\n') });
      } else if (showAsAction) {
        setActionState({ name: '自动拉取新邮件', status: 'success', detail: `已同步 ${targets.length} 个账号，共 ${dedupedIncoming.length} 条` });
      }
    } catch (error) {
      if (showAsAction) setErrorLog('自动拉取失败', error);
    } finally {
      syncLock.current = false;
      setAutoSyncing(false);
    }
  }

  useEffect(() => {
    if (!bridgeReady) return;
    // Keep startup light: mail operations are local-first and should not spawn OpenClaw processes automatically.
    void refreshAccounts();
  }, [bridgeReady]);

  useEffect(() => {
    if (!activeAccount && accounts.length > 0) {
      setActiveAccount(accounts[0].accountKey);
    }
  }, [activeAccount, accounts]);

  useEffect(() => {
    const onDown = () => setMailContextMenu(null);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMailContextMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, []);

  useEffect(() => {
    if (!bridgeReady) return;
    if (!document.hidden) void autoSyncAllAccounts(false);
    const timer = setInterval(() => {
      if (document.hidden) return;
      void autoSyncAllAccounts(false);
    }, 90000);
    return () => clearInterval(timer);
  }, [bridgeReady, visibleAccounts.join('|')]);

  const workspaces = useMemo(() => WORKSPACES, []);

  return (
    <div className="app">
      <header className="header">
        <div className="header-left">
          <div className="header-top-icon">
            <img src={lobsterIcon} alt="lobster" />
          </div>
          <div className="header-title-wrap">
            <div className="header-title">OpenClaw 控制台</div>
            <div className="header-subtitle">邮箱插件固定走网页登录授权路径（网易邮箱大师同模式）</div>
            <div className="header-controls">
              <button disabled={busy || !bridgeReady} onClick={() => runAction('网关开启', () => requireApi().gatewayStart())}>OpenClaw [开启]</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('网关关闭', () => requireApi().gatewayStop())}>OpenClaw [关闭]</button>
            </div>
          </div>
        </div>

        <div className="header-right">
          <div className="tech-card terminal-card">
            <div className="terminal-head">
              <div className="tech-title">运行终端</div>
              <div className="terminal-current">
                {actionState.status === 'running' ? `正在执行: ${actionState.name}` : '空闲'}
              </div>
            </div>
            <div className="terminal-box">
              {terminalLines.map((line, idx) => (
                <div key={`${idx}-${line.slice(0, 16)}`}>{line}</div>
              ))}
            </div>
            <div className="otp-strip">
              <span>验证码</span>
              {otpHints.length === 0 ? <b>暂无</b> : otpHints.map((x) => <b key={`${x.code}-${x.time}`}>{x.code}</b>)}
            </div>
          </div>
          <div className="tech-card status-card">
            <div className="tech-title">网关状态</div>
            <div className={`status-pill ${gatewayState === '已开启' ? 'ok' : gatewayState === '未就绪' ? 'warn' : 'err'}`}>{gatewayState}</div>
            <div className="tech-mini">自动拉取：{autoSyncing ? '同步中' : '空闲'} · 上次同步：{lastSyncAt || '--:--:--'}</div>
          </div>
          <div className="tech-card details-card">
            <div className="tech-title">Token / 网关细节</div>
            <div className="tech-kv"><span>Token</span><b>{gatewayDetails.tokenHint}</b></div>
            <div className="tech-kv"><span>WS</span><b>{gatewayDetails.wsUrl}</b></div>
            <div className="tech-kv"><span>Dashboard</span><b>{gatewayDetails.dashboard}</b></div>
            <div className="tech-kv"><span>Config</span><b>{gatewayDetails.configPath}</b></div>
          </div>
        </div>
      </header>

      <button className="gear" onClick={() => setSettingsOpen(true)} title="设置">⚙</button>

      <main className="main">
        <div className={`action-state ${actionState.status}`}>
          <b>{actionState.name}</b>：{actionState.status === 'running' ? '执行中' : actionState.status === 'error' ? '失败' : actionState.status === 'success' ? '成功' : '待命'}
        </div>
        {!bridgeReady && <div className="bridge-error">桥接未加载：请关闭旧版 App，打开最新打包版。</div>}

        {activeWorkspace === 'mail' ? (
          <div className="mail-grid">
            <section className="panel left">
              <div className="panel-header">
                <h3>文件夹</h3>
                <div className="row-buttons">
                  <button onClick={() => webLogin(activeAccount)} disabled={!bridgeReady || !activeAccount}>网页登录</button>
                  <button onClick={() => loadFolders(activeAccount)} disabled={!bridgeReady || !activeAccount}>刷新</button>
                  <button onClick={() => syncSpecificAccountAllMails(activeAccount, true)} disabled={!bridgeReady || !activeAccount}>全量拉取</button>
                </div>
              </div>
              <div className="account-manager-bar">
                <div className="account-manager-title">账号管理条</div>
                <div className="account-tabs">
                  {accounts.map((acc) => (
                    <button
                      key={acc.accountKey}
                      className={acc.accountKey === activeAccount ? 'mini active' : 'mini'}
                      onClick={() => {
                        setActiveAccount(acc.accountKey);
                        setActionState({ name: '切换账号', status: 'success', detail: `当前账号 ${acc.accountKey}` });
                      }}
                      title={`${acc.mode}${acc.user ? ` · ${acc.user}` : ''}`}
                    >
                      {acc.loggedIn ? '● ' : ''}{acc.accountKey}
                    </button>
                  ))}
                </div>
                <button className="account-plus" onClick={() => setAccountModalOpen(true)}>+</button>
              </div>
              <div className="list">
                {folders.map((f) => (
                  <button
                    key={f}
                    className={f === activeFolder ? 'item active drop-target' : 'item drop-target'}
                    onClick={() => {
                      setActiveFolder(f);
                      void loadMessages(activeAccount, f);
                    }}
                    onDragOver={(e) => {
                      if (!draggingMailKey) return;
                      e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const key = e.dataTransfer.getData('text/plain') || draggingMailKey;
                      const mail = mails.find((x) => x.key === key);
                      setDraggingMailKey('');
                      if (!mail) return;
                      void moveMailRemote(mail, f);
                    }}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </section>

            <section className="panel mid">
              <div className="panel-header">
                <h3>邮件列表</h3>
                <div className="row-buttons">
                  <span className="counter-badge">新邮件 {unreadNewCount}</span>
                  <button onClick={() => loadMessages(activeAccount, activeFolder)} disabled={!bridgeReady || !activeAccount}>读取</button>
                  <button onClick={() => loadMessagesAggregate(activeFolder)} disabled={!bridgeReady || visibleAccounts.length === 0}>聚合读取</button>
                </div>
              </div>
              <div className="list">
                {mails.map((m) => {
                  const meta = mailMeta[m.key];
                  const showBlue = !!meta && !meta.userRead && meta.aiRead;
                  const showRed = !!meta && !meta.userRead && !meta.aiRead && (meta.newUnread || m.unread);
                  return (
                    <button
                      key={m.key}
                      className={draggingMailKey === m.key ? 'mail-item dragging' : 'mail-item'}
                      onClick={() => openMessage(m)}
                      draggable
                      onDragStart={(e) => {
                        setDraggingMailKey(m.key);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', m.key);
                      }}
                      onDragEnd={() => setDraggingMailKey('')}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setMailContextMenu({ x: e.clientX, y: e.clientY, mail: m });
                      }}
                    >
                      <div className="mail-item-top">
                        <span className="mail-from">[{m.accountKey}] {m.from}</span>
                        <span className="mail-time">{m.time || '--'}</span>
                      </div>
                      <div className="mail-subject-row">
                        {showRed && <span className="dot red" title="新未读" />}
                        {showBlue && <span className="dot blue" title="AI代读" />}
                        {meta?.important && <span className="flag" title="重要">🚩</span>}
                        <span className="mail-subject">{m.subject}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="panel right">
              <div className="panel-header">
                <h3>邮件内容</h3>
                <div className="row-buttons">
                  <button disabled={!selectedMail || !bridgeReady} onClick={() => aiReadSelectedMail()}>AI代读</button>
                  <button disabled={!selectedMail || !bridgeReady} onClick={() => aiFlagSelectedMail()}>AI标记🚩</button>
                </div>
              </div>
              <article className="mail-content">
                <h4>{selectedMail?.subject || '请选择一封邮件'}</h4>
                <pre>{selectedMail?.body || ''}</pre>
                {selectedMail?.aiSummary && (
                  <div className="ai-summary">
                    <h5>AI 代读结果</h5>
                    <pre>{selectedMail.aiSummary}</pre>
                  </div>
                )}
              </article>
            </section>

            <section className="panel chat">
              <div className="panel-header"><h3>OpenClaw 会话</h3></div>
              <div className="preset-wrap">
                {PRESET_PROMPTS.map((p) => (
                  <button key={p} className="preset" onClick={() => sendChat(p)} disabled={busy || !bridgeReady}>{p}</button>
                ))}
              </div>
              <div className="chat-log">
                {chat.map((c, i) => (
                  <div key={i} className={`bubble ${c.role}`}>
                    <b>{c.role === 'user' ? '你' : 'OpenClaw'}：</b>{c.text}
                  </div>
                ))}
              </div>
              <div className="chat-input">
                <textarea value={chatInput} onChange={(e) => setChatInput(e.target.value)} placeholder="给 OpenClaw 下达指令" />
                <button onClick={() => sendChat()} disabled={busy || !bridgeReady}>发送</button>
              </div>
              <div className="diag-box">
                <b>会话诊断</b>
                <pre>{sessionError || actionState.detail || '暂无异常'}</pre>
              </div>
            </section>
          </div>
        ) : activeWorkspace === 'plugins' ? (
          <section className="panel placeholder">
            <h3>插件扩展</h3>
            <p>这里的按钮都可执行：扫描插件、查看会话、刷新网关状态。</p>
            <div className="row-buttons">
              <button disabled={busy || !bridgeReady} onClick={() => runAction('扫描插件', () => requireApi().pluginsList())}>扫描插件</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('查看会话', () => requireApi().sessionsList())}>查看会话</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('网关状态', () => requireApi().gatewayStatus())}>刷新网关状态</button>
            </div>
            <pre className="log-box">{gatewayLog || '暂无日志'}</pre>
          </section>
        ) : (
          <section className="panel placeholder">
            <h3>开发工作区</h3>
            <p>用于运行系统检查、网关信息和重启动作。</p>
            <div className="row-buttons">
              <button disabled={busy || !bridgeReady} onClick={() => runAction('系统状态', () => requireApi().systemStatus())}>系统状态</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('读取网关信息', () => requireApi().gatewayInfo())}>网关信息</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('重启网关', () => requireApi().gatewayRestart())}>重启网关</button>
            </div>
            <pre className="log-box">{gatewayLog || '暂无日志'}</pre>
          </section>
        )}
      </main>

      <footer className="workspace-bar">
        {workspaces.map((w) => (
          <button key={w.id} className={w.id === activeWorkspace ? 'ws active' : 'ws'} onClick={() => setActiveWorkspace(w.id)}>
            <span>{w.icon}</span>
            <span>{w.name}</span>
            {w.id === 'mail' && unreadNewCount > 0 && <span className="ws-red-badge">{unreadNewCount}</span>}
          </button>
        ))}
      </footer>

      {mailContextMenu && (
        <div
          className="mail-context-menu"
          style={{ left: mailContextMenu.x, top: mailContextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              const important = !(mailMeta[mailContextMenu.mail.key]?.important || false);
              void setFlagRemote(mailContextMenu.mail, important);
              setMailContextMenu(null);
            }}
          >
            {(mailMeta[mailContextMenu.mail.key]?.important || false) ? '取消🚩 重要' : '标记🚩 重要'}
          </button>
          <button
            onClick={() => {
              void deleteMailRemote(mailContextMenu.mail);
              setMailContextMenu(null);
            }}
          >
            删除邮件
          </button>
          <div className="mail-context-move">
            <span>移动到</span>
            {folders
              .filter((f) => f !== mailContextMenu.mail.folder)
              .slice(0, 10)
              .map((f) => (
                <button
                  key={f}
                  onClick={() => {
                    void moveMailRemote(mailContextMenu.mail, f);
                    setMailContextMenu(null);
                  }}
                >
                  {f}
                </button>
              ))}
          </div>
        </div>
      )}

      {accountModalOpen && (
        <div className="modal-mask" onClick={() => setAccountModalOpen(false)}>
          <div className="modal account-modal" onClick={(e) => e.stopPropagation()}>
            <h3>添加邮箱</h3>
            <div className="account-form-grid">
              <label>账号标识（建议邮箱地址）</label>
              <input
                value={newAccount.accountKey}
                onChange={(e) => setNewAccount((p) => ({ ...p, accountKey: e.target.value }))}
                placeholder="125091035@link.cuhk.edu.cn"
              />
              <label>授权方式</label>
              <select
                value={newAccount.mode}
                onChange={(e) => setNewAccount((p) => ({ ...withModeDefaults({ ...p, mode: e.target.value as AccountMode }) }))}
              >
                <option value="web_outlook">网页登录（Outlook/学校邮箱）</option>
                <option value="qq_authcode">QQ 邮箱（IMAP 授权码）</option>
                <option value="netease_password">网易邮箱（IMAP 密码）</option>
                <option value="gmail_api">谷歌邮箱（Gmail API Token）</option>
              </select>

              {newAccount.mode !== 'web_outlook' && (
                <>
                  <label>邮箱账号</label>
                  <input
                    value={newAccount.user}
                    onChange={(e) => setNewAccount((p) => ({ ...p, user: e.target.value }))}
                    placeholder="you@example.com"
                  />
                </>
              )}
              {(newAccount.mode === 'qq_authcode' || newAccount.mode === 'netease_password') && (
                <>
                  <label>{newAccount.mode === 'qq_authcode' ? '授权码' : '邮箱密码'}</label>
                  <input
                    type="password"
                    value={newAccount.password}
                    onChange={(e) => setNewAccount((p) => ({ ...p, password: e.target.value }))}
                    placeholder="输入授权码/密码"
                  />
                </>
              )}
              {newAccount.mode === 'gmail_api' && (
                <>
                  <label>Gmail OAuth Access Token</label>
                  <input
                    type="password"
                    value={newAccount.oauthAccessToken}
                    onChange={(e) => setNewAccount((p) => ({ ...p, oauthAccessToken: e.target.value }))}
                    placeholder="ya29..."
                  />
                </>
              )}

              {newAccount.mode !== 'web_outlook' && (
                <>
                  <label>IMAP Host</label>
                  <input value={newAccount.imapHost} onChange={(e) => setNewAccount((p) => ({ ...p, imapHost: e.target.value }))} />
                  <label>IMAP Port</label>
                  <input value={newAccount.imapPort} onChange={(e) => setNewAccount((p) => ({ ...p, imapPort: e.target.value }))} />
                  <label>IMAP Secure</label>
                  <input type="checkbox" checked={newAccount.imapSecure} onChange={(e) => setNewAccount((p) => ({ ...p, imapSecure: e.target.checked }))} />
                  <label>SMTP Host</label>
                  <input value={newAccount.smtpHost} onChange={(e) => setNewAccount((p) => ({ ...p, smtpHost: e.target.value }))} />
                  <label>SMTP Port</label>
                  <input value={newAccount.smtpPort} onChange={(e) => setNewAccount((p) => ({ ...p, smtpPort: e.target.value }))} />
                  <label>SMTP Secure</label>
                  <input type="checkbox" checked={newAccount.smtpSecure} onChange={(e) => setNewAccount((p) => ({ ...p, smtpSecure: e.target.checked }))} />
                </>
              )}
            </div>
            <div className="row-buttons">
              <button disabled={busy} onClick={() => addOrUpdateAccount()}>
                {newAccount.mode === 'web_outlook' ? '保存并打开网页登录' : '保存并连接'}
              </button>
              <button onClick={() => setAccountModalOpen(false)}>取消</button>
              <button onClick={() => refreshAccounts()} disabled={busy || !bridgeReady}>刷新账号</button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div className="modal-mask" onClick={() => setSettingsOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>设置</h3>
            <p>{gatewayDetails.modeHint}</p>
            <div className="row-buttons">
              <button disabled={busy || !bridgeReady} onClick={() => runAction('读取网关信息', () => requireApi().gatewayInfo())}>读取网关信息</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('注册向导说明', () => requireApi().registerUser())}>注册新用户</button>
              <button disabled={busy || !bridgeReady} onClick={() => runAction('网关重启', () => requireApi().gatewayRestart())}>重启网关</button>
              <button disabled={busy || !bridgeReady || autoSyncing} onClick={() => autoSyncAllAccounts(true)}>立即同步邮件</button>
            </div>
            <pre className="log-box">{gatewayLog || '暂无日志'}</pre>
            <button onClick={() => setSettingsOpen(false)}>关闭</button>
          </div>
        </div>
      )}
    </div>
  );
}
