/**
 * 浏览器登录自动获取 DeepSeek 网页版凭证。
 *
 * 思路移植自社区插件 cv-superding/dsh-deepseek-web-login 的 browser-login 路径：
 * 插件宿主（DSH utility 进程）拿不到 Electron 的 BrowserWindow/session（主进程专属），
 * 所以走 CDP：spawn 一个真实 Edge/Chrome（独立 user-data-dir + --remote-debugging-port），
 * 用户在窗口里正常登录，我们从旁轮询 localStorage.userToken（AppKit 包装要解包）与
 * HttpOnly cookie `auth-token`，逐个拿去服务端校验，通过即返回。
 *
 * 与 Electron webRequest 钩子相比：真实浏览器没有「使用环境异常」指纹问题，也不需要 UA 伪装。
 * 独立 profile 目录让登录态跨次复用（下次点开秒过）。只读凭证，不代做任何写操作。
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOGIN_URL = 'https://chat.deepseek.com/';
const API = 'https://chat.deepseek.com/api/v0';

const HEADERS = {
	accept: '*/*',
	origin: 'https://chat.deepseek.com',
	referer: 'https://chat.deepseek.com/',
	'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
	'x-client-locale': 'zh_CN',
	'x-client-platform': 'web',
	'x-client-version': '2.5.0',
};

const BROWSER_CANDIDATES = [
	'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
	'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
	'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
	'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowser() {
	for (const p of BROWSER_CANDIDATES) if (existsSync(p)) return p;
	const local = process.env.LOCALAPPDATA;
	if (local) {
		for (const rel of ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']) {
			const p = path.join(local, rel);
			if (existsSync(p)) return p;
		}
	}
	return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ────────────── 复用本机浏览器登录态 ──────────────
 * 独立 profile 每次都要重新登录，很烦。这里在启动前把用户真实浏览器 profile 里
 * 与登录态相关的少量文件（Local State 里的密钥 + Cookies 库）拷进插件的独立
 * profile：真实浏览器自身能解密这些 cookie（我们不解密，只负责搬文件），
 * 启动后用 CDP 读到的就是已登录状态。拷贝是尽力而为：文件被占用/找不到就跳过，
 * 用户仍可在打开的窗口里登录一次，之后由独立 profile 记住。 */
const PROFILE_ROOTS = [
	{ browser: 'edge', rel: 'Microsoft\\Edge\\User Data' },
	{ browser: 'chrome', rel: 'Google\\Chrome\\User Data' },
];

function candidateProfileDirs() {
	const local = process.env.LOCALAPPDATA;
	if (!local) return [];
	const out = [];
	for (const root of PROFILE_ROOTS) {
		const rootDir = path.join(local, root.rel);
		if (!existsSync(rootDir)) continue;
		let names = [];
		try { names = existsSync(path.join(rootDir, 'Default')) ? ['Default'] : []; } catch { names = []; }
		for (let i = 1; i <= 3; i++) if (existsSync(path.join(rootDir, `Profile ${i}`))) names.push(`Profile ${i}`);
		for (const name of names) out.push({ rootDir, profile: name, browser: root.browser });
	}
	return out;
}

/** 把真实 profile 的 cookie 库与密钥文件搬进 dstProfile（返回搬动的文件数）。 */
function borrowLoginState(dstRoot, dstProfile) {
	const dirs = candidateProfileDirs();
	if (dirs.length === 0) return { copied: 0, from: '' };
	// 多个 profile 时选 Cookies 最新的那个（最近在用的）
	let best = null; let bestMtime = -1;
	for (const d of dirs) {
		for (const rel of ['Network/Cookies', 'Cookies']) {
			try {
				const st = statSync(path.join(d.rootDir, d.profile, rel));
				if (st.mtimeMs > bestMtime) { bestMtime = st.mtimeMs; best = { ...d, rel }; }
			} catch { /* 该 profile 没有这个文件 */ }
		}
	}
	if (!best) return { copied: 0, from: '' };
	let copied = 0;
	const copy = (srcRel, dstRel) => {
		try {
			const src = path.join(best.rootDir, srcRel);
			const st = statSync(src);
			if (st.size > 64 * 1024 * 1024) return;
			mkdirSync(path.dirname(path.join(dstRoot, dstRel)), { recursive: true });
			copyFileSync(src, path.join(dstRoot, dstRel));
			copied += 1;
		} catch { /* 被浏览器占用或不存在：跳过，退回窗口登录 */ }
	};
	copy('Local State', 'Local State');
	for (const suffix of ['', '-journal', '-wal', '-shm']) {
		copy(`${best.profile}/Network/Cookies${suffix}`, `${dstProfile}/Network/Cookies${suffix}`);
		copy(`${best.profile}/Cookies${suffix}`, `${dstProfile}/Cookies${suffix}`);
	}
	try { copy(`${best.profile}/Preferences`, `${dstProfile}/Preferences`); } catch { /* 可选 */ }
	return { copied, from: `${best.browser ?? 'browser'}/${best.profile}` };
}

async function httpJson(port, pathname, method = 'GET', timeoutMs = 1500) {
	const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, signal: AbortSignal.timeout(timeoutMs) });
	const text = await res.text();
	try { return JSON.parse(text); } catch { throw new Error(`CDP HTTP ${res.status}: ${text.slice(0, 80)}`); }
}

async function pickFreePort() {
	for (let i = 0; i < 6; i++) {
		const port = 9100 + Math.floor(Math.random() * 800);
		try { await httpJson(port, '/json/version'); } catch { return port; }
	}
	throw new Error('找不到空闲的调试端口');
}

async function waitUp(port, timeoutMs, signal) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw new Error('登录已取消');
		try { await httpJson(port, '/json/version'); return; } catch { /* 浏览器还没起来 */ }
		await sleep(400);
	}
	throw new Error('浏览器调试端口未就绪（可能被安全软件拦截）');
}

async function pageTarget(port) {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		let list = [];
		try { list = await httpJson(port, '/json/list'); } catch { /* 稍后重试 */ }
		const hit = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && String(t.url ?? '').startsWith('https://chat.deepseek.com'))
			?? (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
		if (hit?.webSocketDebuggerUrl) return hit;
		try {
			const created = await httpJson(port, `/json/new?${LOGIN_URL}`, 'PUT');
			if (created?.webSocketDebuggerUrl) return created;
		} catch { /* 有的版本只支持 GET /json/new */ }
		await sleep(500);
	}
	throw new Error('拿不到浏览器页面的调试目标');
}

/** 最小 CDP 客户端（Node 24 全局 WebSocket，无需依赖）。 */
class Cdp {
	constructor(wsUrl) {
		this.ws = new WebSocket(wsUrl);
		this.pending = new Map();
		this.seq = 0;
		this.ready = new Promise((resolve, reject) => {
			this.ws.addEventListener('open', resolve, { once: true });
			this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
		});
		this.ws.addEventListener('message', (ev) => {
			let msg;
			try { msg = JSON.parse(String(ev.data)); } catch { return; }
			if (msg.id == null) return;
			const slot = this.pending.get(msg.id);
			if (!slot) return;
			this.pending.delete(msg.id);
			if (msg.error) slot.reject(new Error(`CDP ${msg.error.message ?? msg.error.code ?? 'error'}`));
			else slot.resolve(msg.result);
		});
	}
	send(method, params = {}) {
		const id = ++this.seq;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			const timer = setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`CDP ${method} 超时`)); }, 10_000);
			try { this.ws.send(JSON.stringify({ id, method, params })); }
			catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
		});
	}
	async evaluate(expression) {
		const r = await this.send('Runtime.evaluate', { expression, returnByValue: true });
		return r?.exceptionDetails ? '' : String(r?.result?.value ?? '');
	}
	close() { try { this.ws.close(); } catch { /* 已关闭 */ } }
}

/** localStorage.userToken 是 AppKit 包装 JSON（{"value":…}）时要解包；裸值直接用。 */
function unwrapStored(raw) {
	const s = String(raw ?? '').trim();
	if (!s) return '';
	if (s.startsWith('{')) {
		try { const p = JSON.parse(s); return typeof p.value === 'string' ? p.value.trim() : ''; } catch { return ''; }
	}
	return s;
}

const LOCAL_READ = `(function(){try{var raw=localStorage.getItem('userToken');if(!raw)return '';if(raw.charAt(0)==='{'){var p=JSON.parse(raw);return p&&typeof p.value==='string'?p.value:'';}return raw;}catch(e){return '';}})()`;

async function readCandidates(cdp) {
	const out = [];
	try {
		const token = unwrapStored(await cdp.evaluate(LOCAL_READ));
		if (token.length > 8) out.push({ token, source: 'localStorage' });
	} catch { /* 页面导航中 */ }
	if (!out.length) {
		try {
			const ck = await cdp.send('Storage.getCookies', {});
			const hit = (ck?.cookies ?? []).find((c) => c.name === 'auth-token' && String(c.domain ?? '').includes('deepseek.com'));
			if (hit?.value && hit.value.length > 8) out.push({ token: hit.value, source: 'cookie' });
		} catch { /* cookie 域尚未就绪 */ }
	}
	return out;
}

/** 两段式校验：/user/info 优先（能拿到昵称），不配合就退回会话列表接口。 */
async function validateToken(token, signal) {
	const headers = { ...HEADERS, authorization: `Bearer ${token}` };
	const run = async (p) => {
		const sigs = [AbortSignal.timeout(15_000)];
		if (signal) sigs.push(signal);
		const res = await fetch(`${API}${p}`, { headers, signal: AbortSignal.any(sigs) });
		const text = await res.text();
		if (res.status === 401) return { code: 401 };
		try { return JSON.parse(text); } catch { throw new Error('校验接口返回了非 JSON（可能被风控拦截）'); }
	};
	let lastReason = '';
	try {
		const info = await run('/user/info');
		if (info?.code === 0) return { ok: true, who: String(info.data?.name || info.data?.email || '') };
		lastReason = `user/info code=${info?.code ?? '?'}`;
	} catch (error) { lastReason = String(error?.message ?? error); }
	try {
		const page = await run('/chat_session/fetch_page?count=1&lte_cursor.pinned=false');
		if (page?.code === 0) return { ok: true, who: '' };
		return { ok: false, reason: `${lastReason}；fetch_page code=${page?.code ?? '?'} ${page?.msg ?? ''}` };
	} catch (error) { return { ok: false, reason: `${lastReason}；${String(error?.message ?? error)}` }; }
}

function killBrowser(child) {
	if (!child) return;
	try {
		if (process.platform === 'win32' && child.pid) {
			const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
			killer.on('error', () => { try { child.kill(); } catch { /* 已退出 */ } });
		} else child.kill();
	} catch { /* 已退出 */ }
}

/**
 * 打开真实浏览器等待用户登录，捕获并校验 DeepSeek 网页版 token。
 * @param {{signal?:AbortSignal, onStage?:(stage:string,message:string)=>void, timeoutMs?:number}} [options]
 * @returns {Promise<{token:string, source:string, who:string}>}
 */
export async function browserLoginCapture({ signal, onStage = () => {}, timeoutMs = 300_000 } = {}) {
	const browser = findBrowser();
	if (!browser) throw new Error('本机没有找到 Edge 或 Chrome，无法自动登录（请继续手动粘贴 token）');
	const profileDir = path.join(os.homedir(), '.dsh', 'dsh-chat-knowledge', 'login-profile');
	mkdirSync(profileDir, { recursive: true });
	onStage('launch', '正在启动浏览器…');
	// 上次已成功捕获 → 独立 profile 里已有登录态，直接复用，别拿本机浏览器的 cookie 覆盖它
	const marker = path.join(profileDir, '.dsh-captured');
	if (existsSync(marker)) {
		onStage('launch', '复用上次登录的浏览器窗口…');
	} else {
		const borrow = borrowLoginState(profileDir, 'Default');
		if (borrow.copied > 0) onStage('launch', `正在借用本机浏览器（${borrow.from}）的登录态…`);
	}
	const port = await pickFreePort();
	const child = spawn(browser, [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${profileDir}`,
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-sync',
		'--disable-background-timer-throttling',
		`--app=${LOGIN_URL}`,
	], { stdio: 'ignore' });
	child.on('error', () => { /* 启动失败由 waitUp 超时兜底报错 */ });
	let cdp = null;
	try {
		await waitUp(port, 25_000, signal);
		const target = await pageTarget(port);
		cdp = new Cdp(target.webSocketDebuggerUrl);
		await cdp.ready;
		await cdp.send('Runtime.enable').catch(() => { /* 页面晚点才可用， evaluate 自带兜底 */ });
		onStage('wait', '浏览器窗口已打开：请在窗口里登录 DeepSeek（验证码/扫码），完成后自动捕获');
		const rejected = new Set();
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error('登录已取消');
			for (const item of await readCandidates(cdp)) {
				if (rejected.has(item.token)) continue;
				onStage('validate', '已捕获凭证，正在校验…');
				const check = await validateToken(item.token, signal).catch((error) => ({ ok: false, reason: String(error?.message ?? error) }));
				if (check.ok) {
					try { writeFileSync(marker, new Date().toISOString()); } catch { /* 标记写失败只影响下次少复用一次 */ }
					onStage('done', '登录凭证已获取');
					return { token: item.token, source: item.source, who: check.who ?? '' };
				}
				rejected.add(item.token);
				onStage('wait', `捕获到的凭证未通过校验（${check.reason}），继续等待登录…`);
			}
			await sleep(1500);
		}
		throw new Error('5 分钟内没有检测到登录完成。请重新点击并在打开的窗口里完成登录，或继续手动粘贴 token。');
	} finally {
		cdp?.close();
		killBrowser(child);
	}
}
