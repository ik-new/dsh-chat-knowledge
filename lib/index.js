/**
 * `dsh-chat-knowledge`（知识汇总）Host 半边。
 *
 * 读取 DeepSeek 网页版对话 → ctx.llm 提炼知识卡片 → 勾选后同步 ima 知识库。
 * 组成：
 *  - ChatKnowledgeService：Typert Remote 服务（namespace=chatKnowledge），Client 的全部入口
 *  - knowledge_summary agent 工具（run/list/import/status 四动作，同方法复用）
 *  - schedule 托管的每日自动总结（saveSettings 同步任务）
 *  - 凭证：credentialKey('dsh-chat-knowledge','ds-token'|'ima-api') GrantRecord，绝不下发到 Client
 *
 * 刻意不 import @deepseek-ai/dsh-typert-protocol —— 手写 typertRemote 绑定与
 * remote-methods 描述符（形状与该包 bindTypertRemote/Remote 装饰器产物逐字段一致），
 * 避免第三方 bundle 依赖宿主内部包的解析。
 *
 * @module dsh-chat-knowledge
 */
import { Service } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore, knowledgeDomainSpec } from './store.js';
import { createImaClient, ensureFolder, publishCard, ImaError } from './ima-client.js';
import { createDsWebClient, DsWebError, parseProbe } from './dsweb-client.js';
import { browserLoginCapture } from './ds-login.js';
import { analyzeOneSession, renderTranscript, renderCardMarkdown } from './analyzer.js';

/** Remote 命名空间与服务 key（gateway 的 endpoint = `chatKnowledge/<method>`） */
const SERVICE_KEY = 'chatKnowledge';
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods';
const CRED_DS = 'dsh-chat-knowledge/ds-token';
const CRED_IMA = 'dsh-chat-knowledge/ima-api';
const AUTO_TITLE = '知识汇总·自动总结';
/** 凭证掩码：前4后3中间占位，仅用于 UI 提示"已配置"；原始 token 从不下发 Client。 */
const maskSecret = (s) => (typeof s === 'string' && s.length >= 8 ? `${s.slice(0, 4)}•••••${s.slice(-3)}` : s ? '•••••' : '');
const AUTO_PROMPT = '请立即调用 knowledge_summary 工具（action="run"）执行 DeepSeek 对话知识总结，等待其完成后用一句话汇报新增候选数量；若失败请汇报错误原因。不要做其他事情。';

/** 简易远程错误：gateway 的 rebuiltFailure 认 isDSHRemoteError + code */
function remoteFail(code, message) {
	const error = new Error(message);
	error.isDSHRemoteError = true;
	error.code = code;
	error.details = {};
	throw error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ChatKnowledgeService extends Service {
	constructor(ctx) {
		super(ctx, SERVICE_KEY);
		// bindTypertRemote 等价物（校验过 gateway readBinding 的三字段）
		this.typertRemote = Object.freeze({ service: this, serviceKey: SERVICE_KEY, namespace: SERVICE_KEY });
		// provideInvocationAccessor 等价物：非 Remote 调用时 ctx.invocation === undefined
		try {
			if (!Object.hasOwn(ctx.root.reflect.props, 'invocation')) ctx.root.accessor('invocation', { get: () => undefined });
		} catch { /* 宿主已提供或结构变化：owner 判定退化为放行 */ }
		/** @type {{runId:string, controller:AbortController, kind:'summary'|'import'}|undefined} */
		this.active = undefined;
		/** 导入进度（Remote getStatus 轮询；结构见 importCards） */
		this.importRun = undefined;
		/** 浏览器登录捕获状态（Remote getDsLogin 轮询用） */
		this.login = { active: false, stage: '', message: '', error: '', who: '', finishedAt: null };
		this.loginController = undefined;
		/** @type {Promise<KnowledgeStore>|undefined} */
		this.storePromise = ctx.storageDomain.open(knowledgeDomainSpec).then((domain) => {
			ctx.effect(() => () => domain.close(), 'chat-knowledge: domain');
			return new KnowledgeStore(domain);
		});
		this.ds = createDsWebClient({ getToken: () => this._dsToken() });
		this._startStoreBackup();
	}

	/**
	 * 存储文件滚动备份：storages/chat_knowledge.json → ~/.dsh/dsh-chat-knowledge/backups/（每 5 分钟至多一份，留 24 份）。
	 * 背景：宿主 JSON 存储是整文件全量重写，无任何 journal/回收；曾因未知原因 46 张卡丢失且无法恢复（2026-11-30）。
	 */
	_startStoreBackup() {
		const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
		const src = path.join(home, 'storages', 'chat_knowledge.json');
		const dir = path.join(home, 'dsh-chat-knowledge', 'backups');
		let last = '';
		const tick = () => {
			try {
				const st = fs.statSync(src);
				const stamp = new Date(st.mtimeMs).toISOString().replace(/[:.]/g, '-');
				if (stamp === last) return; // 文件没变就不复制
				fs.mkdirSync(dir, { recursive: true });
				fs.copyFileSync(src, path.join(dir, `chat_knowledge-${stamp}.json`));
				last = stamp;
				const all = fs.readdirSync(dir).filter((f) => f.startsWith('chat_knowledge-') && f.endsWith('.json')).sort();
				for (const old of all.slice(0, Math.max(0, all.length - 24))) fs.rmSync(path.join(dir, old), { force: true });
			} catch { /* 备份失败绝不影响主流程 */ }
		};
		tick();
		const timer = setInterval(tick, 5 * 60_000);
		timer.unref?.();
		try { this.ctx.effect(() => clearInterval(timer), 'chat-knowledge: backup-timer'); } catch { /* effect 不可用则进程退出兜底 */ }
	}

	/** 每次运行结束再从内存态导出一份卡片快照（独立于宿主文件，捕获「写坏瞬间」之前的内存真相） */
	async _snapshotCards(store) {
		try {
			const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
			const dir = path.join(home, 'dsh-chat-knowledge', 'backups');
			fs.mkdirSync(dir, { recursive: true });
			const cards = store.listCards({ limit: 10_000 });
			fs.writeFileSync(path.join(dir, 'cards-latest.json'), JSON.stringify(cards, null, 1));
		} catch { /* 同上不抛 */ }
	}

	async _store() { return this.storePromise; }

	/** 临时自诊断环形缓冲（Client 阶段上报）。验证完成后删除。 */
	diagLines = [];
	diagLog(line) {
		const stamp = new Date().toISOString().slice(11, 23);
		this.diagLines.push(`${stamp} ${line}`);
		if (this.diagLines.length > 80) this.diagLines.shift();
		this.ctx.logger?.info?.(`chat-knowledge diag: ${line}`);
	}

	async _creds(key) {
		const record = await this.ctx.credentials.readRecord(key);
		return record?.kind === 'grant' ? record.payload : undefined;
	}

	_dsToken() { return this._creds(CRED_DS).then((p) => p?.token ?? ''); }

	async _imaClient() {
		const p = await this._creds(CRED_IMA);
		if (!p?.clientId || !p?.apiKey) remoteFail('chatKnowledge/ima-credentials-missing', '尚未配置 ima 凭证（Client ID / API Key）');
		return createImaClient({ clientId: p.clientId, apiKey: p.apiKey });
	}

	// ─────────────────────────── Remote 方法 ───────────────────────────

	/** 面板初始状态：设置、凭证是否已配、运行状态、卡片计数。 */
	async getStatus() {
		const store = await this._store();
		const [ds, ima] = [await this._creds(CRED_DS), await this._creds(CRED_IMA)];
		const counts = { candidate: 0, imported: 0, dismissed: 0 };
		for (const [, c] of store.cards.entries()) counts[c.status] = (counts[c.status] ?? 0) + 1;
		return {
			settings: store.settings,
			hasDsToken: !!ds?.token,
			dsMask: maskSecret(ds?.token),
			hasIma: !!(ima?.clientId && ima?.apiKey),
			imaMask: maskSecret(ima?.apiKey),
			imaClientMask: maskSecret(ima?.clientId),
			running: this.active?.kind ?? null,
			run: store.lastRun,
			importRun: this.importRun ?? null,
			markCount: store.markCount(),
			lastSuccessAt: store.global.get().lastSuccessAt,
			counts,
		};
	}

	/** 卡片列表（摘要视图，不含 body）。 */
	async listCards(request) {
		const store = await this._store();
		const limit = Math.min(Math.max(1, request?.limit ?? 200), 500);
		const cards = store.listCards({ limit }).map((c) => ({
			id: c.id, title: c.title, layer: c.layer, domain: c.domain, tags: c.tags,
			status: c.status, date: c.date, createdAt: c.createdAt, bucket: c.bucket ?? 'knowledge',
			sourceCount: c.sources.length, sourceTitles: c.sources.map((s) => s.sessionTitle).slice(0, 3),
		}));
		return { cards };
	}

	/** 单卡全文（右侧详情抽屉）。 */
	async getCard(request) {
		const store = await this._store();
		const card = request?.id ? store.getCard(request.id) : undefined;
		return { card: card ?? null };
	}

	/** 启动一次总结（后台执行；进度经 getStatus.lastRun 观察）。 */
	async runSummary() {
		if (this.active) return { started: false, message: '已有任务在进行中' };
		const runId = `r${Date.now().toString(36)}`;
		const controller = new AbortController();
		this.active = { runId, controller, kind: 'summary' };
		const store = await this._store();
		await store.setLastRun({ runId, startedAt: Date.now(), finishedAt: null, status: 'running', phase: 'fetch', message: '正在拉取会话列表…', stats: { sessions: 0, batches: 0, found: 0 } });
		this._summaryLoop(store, runId, controller.signal).catch((error) => {
			this.ctx.logger?.warn?.('chat-knowledge: summary loop crashed', error);
		});
		return { started: true, message: '已开始' };
	}

	/** 取消当前总结/导入。 */
	async cancelRun() {
		if (!this.active) return { cancelled: false };
		this.active.controller.abort();
		return { cancelled: true };
	}

	/** 弃用一张候选卡。 */
	async dismissCard(request) {
		const store = await this._store();
		const card = request?.id ? store.getCard(request.id) : undefined;
		if (!card) remoteFail('chatKnowledge/card-missing', '卡片不存在');
		await store.putCard({ ...card, status: 'dismissed' });
		return { ok: true };
	}

	/** 恢复一张已弃用卡为候选。 */
	async restoreCard(request) {
		const store = await this._store();
		const card = request?.id ? store.getCard(request.id) : undefined;
		if (!card) remoteFail('chatKnowledge/card-missing', '卡片不存在');
		await store.putCard({ ...card, status: 'candidate' });
		return { ok: true };
	}

	/** 改判卡片去向（knowledge|material），单卡或批量。 */
	async setCardBucket(request) {
		const store = await this._store();
		const bucket = request?.bucket === 'material' ? 'material' : 'knowledge';
		const ids = Array.isArray(request?.ids) ? request.ids.slice(0, 200) : [];
		let changed = 0;
		for (const id of ids) {
			const card = store.getCard(id);
			if (!card || card.status === 'imported' || (card.bucket ?? 'knowledge') === bucket) continue;
			await store.putCard({ ...card, bucket });
			changed++;
		}
		return { ok: true, changed };
	}

	/** 删除一张本地卡片（不删 ima 侧，ima OpenAPI 无删除接口）。 */
	async deleteCard(request) {
		const store = await this._store();
		if (!request?.id || !store.getCard(request.id)) remoteFail('chatKnowledge/card-missing', '卡片不存在');
		await store.cards.delete(request.id);
		return { ok: true };
	}

	/** 启动批量导入到 ima（后台执行；每张卡状态即时入库，进度放 this.importRun 供 getStatus 轮询）。 */
	async importCards(request) {
		if (this.active) return { started: false, message: '已有任务在进行中' };
		const ids = Array.isArray(request?.ids) ? request.ids.slice(0, 100) : [];
		if (!ids.length) return { started: false, message: '未选择卡片' };
		const controller = new AbortController();
		const runId = `i${Date.now().toString(36)}`;
		this.active = { runId, controller, kind: 'import' };
		this.importRun = { runId, total: ids.length, done: 0, failed: 0, current: '', errors: [], items: [], startedAt: Date.now(), finishedAt: null, message: '' };
		const store = await this._store();
		this._importLoop(store, ids, controller.signal).catch((error) => {
			this.ctx.logger?.warn?.('chat-knowledge: import loop crashed', error);
		});
		return { started: true, message: `开始导入 ${ids.length} 张卡片` };
	}

	/** 保存设置并同步自动总结定时任务。 */
	async saveSettings(request) {
		const store = await this._store();
		const patch = request?.patch ?? {};
		const cleaned = {};
		if (typeof patch.kbName === 'string' && patch.kbName.trim()) cleaned.kbName = patch.kbName.trim();
		if (typeof patch.kbId === 'string') cleaned.kbId = patch.kbId.trim();
		if (typeof patch.matKbName === 'string') cleaned.matKbName = patch.matKbName.trim();
		if (typeof patch.matKbId === 'string') cleaned.matKbId = patch.matKbId.trim();
		if (typeof patch.windowDays === 'number') cleaned.windowDays = Math.min(180, Math.max(1, Math.round(patch.windowDays)));
		if (typeof patch.incremental === 'boolean') cleaned.incremental = patch.incremental;
		if (typeof patch.autoSummary === 'boolean') cleaned.autoSummary = patch.autoSummary;
		if (typeof patch.autoTime === 'string' && /^\d{2}:\d{2}$/.test(patch.autoTime)) cleaned.autoTime = patch.autoTime;
		if (typeof patch.provider === 'string') cleaned.provider = patch.provider;
		if (typeof patch.model === 'string') cleaned.model = patch.model;
		const settings = await store.patchSettings(cleaned);
		try {
			await this._syncSchedule(settings);
		} catch (error) {
			this.ctx.logger?.warn?.('chat-knowledge: schedule sync failed', error);
		}
		return { settings: (await this._store()).settings };
	}

	/** 写入 ima 凭证（存 credentials，不进配置/日志）。 */
	async saveImaCredentials(request) {
		const clientId = String(request?.clientId ?? '').trim();
		const apiKey = String(request?.apiKey ?? '').trim();
		if (!clientId || !apiKey) remoteFail('chatKnowledge/input-invalid', 'clientId 与 apiKey 均不能为空');
		await this.ctx.credentials.modifyRecord(CRED_IMA, async () => ({ kind: 'grant', payload: { clientId, apiKey } }));
		return { ok: true };
	}

	/** 写入 DeepSeek auth-token（浏览器 F12 从 cookie auth-token 复制）。 */
	async saveDsToken(request) {
		const token = String(request?.token ?? '').trim();
		if (!token) remoteFail('chatKnowledge/input-invalid', 'token 不能为空');
		await this.ctx.credentials.modifyRecord(CRED_DS, async () => ({ kind: 'grant', payload: { token } }));
		return { ok: true };
	}

	/** 清除 DeepSeek auth-token。 */
	async clearDsToken() {
		await this.ctx.credentials.modifyRecord(CRED_DS, async () => undefined);
		return { ok: true };
	}

	/** 清除增量汇总的会话标记（下次运行回到全量）。 */
	async resetMarks() {
		const store = await this._store();
		const n = await store.clearMarks();
		return { ok: true, cleared: n };
	}

	/**
	 * 启动浏览器登录捕获：Host 拉起真实 Edge/Chrome（独立 profile + CDP），
	 * 用户在窗口里登录，旁路读取 userToken/auth-token cookie 并校验后直接入库。
	 * 后台执行，进度经 getDsLogin 观察（与 runSummary 同一套模式）。
	 */
	async startDsLogin() {
		if (this.login.active) return { started: false, message: '已有登录捕获在进行中' };
		this.login = { active: true, stage: 'launch', message: '正在启动浏览器…', error: '', who: '', finishedAt: null };
		this.loginController = new AbortController();
		const signal = this.loginController.signal;
		browserLoginCapture({
			signal,
			onStage: (stage, message) => {
				if (!this.login.active) return;
				this.login = { ...this.login, stage, message };
			},
		}).then(async (captured) => {
			await this.ctx.credentials.modifyRecord(CRED_DS, async () => ({ kind: 'grant', payload: { token: captured.token } }));
			this.login = { active: false, stage: 'done', message: `已获取登录凭证${captured.who ? `（${captured.who}）` : ''}`, error: '', who: captured.who, finishedAt: Date.now() };
		}, (error) => {
			const message = String(error?.message ?? error);
			this.login = { ...this.login, active: false, stage: 'failed', error: message, message, finishedAt: Date.now() };
			this.ctx.logger?.warn?.('chat-knowledge: browser login capture failed', error);
		}).finally(() => { this.loginController = undefined; });
		return { started: true, message: '浏览器正在打开，请在窗口中完成登录' };
	}

	/** 浏览器登录捕获进度。 */
	async getDsLogin() { return { ...this.login }; }

	/** 取消浏览器登录捕获。 */
	async cancelDsLogin() {
		if (!this.login.active) return { cancelled: false };
		try { this.loginController?.abort(); } catch { /* 已结束 */ }
		return { cancelled: true };
	}

	/** 连通性自检：DeepSeek 拉 1 页会话 + ima 列可写知识库并解析 kbName→kbId。 */
	async testConnections() {
		const out = { ds: { ok: false, message: '' }, ima: { ok: false, message: '' } };
		try {
			const sessions = await this.ds.listSessions({ maxPages: 1 });
			out.ds = { ok: true, message: `可见会话 ${sessions.length} 个` };
		} catch (error) { out.ds = { ok: false, message: error?.message ?? String(error) }; }
		try {
			const client = await this._imaClient();
			const data = await client.listAddableKnowledgeBases({ limit: 50 });
			const list = data.knowledge_base_list ?? data.addable_knowledge_base_list ?? [];
			out.ima = { ok: true, message: `可写知识库 ${list.length} 个`, items: list.map((k) => ({ id: k.knowledge_base_id, name: k.name })).slice(0, 30) };
		} catch (error) {
			out.ima = { ok: false, message: error instanceof ImaError ? `${error.message}` : String(error?.message ?? error) };
		}
		return out;
	}

	/** 按名称搜知识库（设置面板绑定用）。搜索接口字段名/权限与文档不符时退回「可写列表」本地过滤。 */
	async searchKnowledgeBases(request) {
		const client = await this._imaClient();
		const name = String(request?.name ?? '').trim();
		/** @type {{id:string,name:string}[]} */
		let items = [];
		const errors = [];
		const pick = (data) => (data?.knowledge_base_list ?? data?.addable_knowledge_base_list ?? data?.list ?? data?.items ?? [])
			.map((k) => ({ id: String(k.knowledge_base_id ?? k.id ?? ''), name: k.name ?? '' }))
			.filter((k) => k.id);
		try {
			items = pick(await client.searchKnowledgeBase(name, { limit: 20 }));
		} catch (error) { errors.push(`search: ${error?.message ?? error}`); }
		let total = 0;
		if (!items.length) {
			try {
				const all = pick(await client.listAddableKnowledgeBases({ limit: 50 }));
				total = all.length;
				items = name ? all.filter((k) => (k.name || '').includes(name)) : all;
			} catch (error) { errors.push(`addable: ${error?.message ?? error}`); }
		}
		const message = items.length ? '' : (errors[0] ?? `可写知识库共 ${total} 个，没有名称包含「${name}」的`);
		return { items, total, message };
	}

	/** 导入历史（新→旧，含每批明细）。首次查看时把已入库的老卡片回填成一条「历史导入」记录。 */
	async listImportLogs(request) {
		const store = await this._store();
		if (!store.importLogSeeded) await this._seedImportLog(store);
		return { items: store.listImportLogs({ limit: Math.min(50, Math.max(1, request?.limit ?? 20)) }) };
	}

	/** 老版本没有逐批记录：把所有 status=imported 的卡合并成一条近似的历史批次（时间取卡片创建时间），只做一次 */
	async _seedImportLog(store) {
		try {
			const imported = store.listCards({ limit: 5000 }).filter((c) => c.status === 'imported');
			if (imported.length) {
				await store.putImportLog({
					batchId: 'seed-history', at: Math.max(...imported.map((c) => c.createdAt ?? 0)),
					kbId: store.settings.kbId, kbName: store.settings.kbName,
					total: imported.length, okCount: imported.length, failCount: 0,
					message: '历史导入汇总（该功能上线前入库的卡片，时间为近似值）',
					items: imported.map((c) => ({ cardId: c.id, title: c.title, ok: true, error: '', mediaId: c.importInfo?.mediaId ?? '' })),
				});
			}
			await store.markImportLogSeeded();
		} catch { /* 回填失败下次再试 */ }
	}

	/** 清空导入历史（只删本机记录，不动 ima 笔记）。 */
	async clearImportLogs() {
		const store = await this._store();
		return { ok: true, cleared: await store.clearImportLogs() };
	}

	/** 可选提炼模型列表（providers × models）。 */
	async listModels() {
		const providers = this.ctx.llm.listProviders() ?? [];
		const items = [];
		for (const p of providers) {
			let models = [];
			try { models = await this.ctx.llm.listModels(p.id) ?? []; } catch { /* provider 不支持枚举 */ }
			for (const m of models) items.push({ provider: p.id, id: m.id, name: m.name || m.id });
		}
		return { items: items.slice(0, 300) };
	}

	// ─────────────────────────── 内部流水线 ───────────────────────────

	async _summaryLoop(store, runId, signal) {
		const update = async (patch) => {
			const run = (await this._store()).lastRun;
			if (run && run.runId === runId) await store.setLastRun({ ...run, ...patch, stats: { ...run.stats, ...(patch.stats ?? {}) } });
		};
		try {
			const token = await this._dsToken();
			if (!token) throw new DsWebError('未配置 DeepSeek 登录凭证（在设置里粘贴 auth-token）', { kind: 'unauthorized' });
			const settings = store.settings;
			let sessions = await this.ds.listSessions({ maxPages: 5, signal });
			const cutoff = Date.now() - settings.windowDays * 86_400_000;
			sessions = sessions.filter((s) => (s.updatedAt ?? 0) >= cutoff).slice(0, 200);

			// 增量：以 session_id 为键的标记表。updatedAt<=标记 的会话连消息都不拉（省接口调用）；
			// 有更新的会话只取 lastMsgTime 之后的新消息（省 token）
			const marks = store.allMarks();
			const pending = [];
			let unchanged = 0;
			for (const s of sessions) {
				const mark = settings.incremental ? marks.get(s.id) : undefined;
				if (mark && (s.updatedAt ?? 0) <= mark.updatedAt) { unchanged++; continue; }
				pending.push({ s, mark });
			}
			await update({
				phase: 'fetch',
				message: `窗口内 ${sessions.length} 个会话，需分析 ${pending.length} 个${unchanged ? `（${unchanged} 个无更新跳过）` : ''}`,
				stats: { sessions: sessions.length, fresh: unchanged },
			});

			const known = store.knownFingerprints();
			const byTitle = new Map(); // 标题 → 已有卡：增量整合时同名覆盖更新而非新增
			const cardsBySession = new Map(); // session_id → 已产卡（含 body，增量重析时让模型基于旧正文整合）
			for (const [, c] of store.cards.entries()) {
				byTitle.set(c.title.trim().toLowerCase(), c);
				for (const src of c.sources ?? []) {
					if (!cardsBySession.has(src.sessionId)) cardsBySession.set(src.sessionId, []);
					cardsBySession.get(src.sessionId).push(c);
				}
			}

			let analyzed = 0, added = 0, skipped = 0;
			let firstFetchError = '';
			let msgSeq = 0; // 运行内全局短编号 M1/M2…：message_id 只在会话内唯一，跨会话直接用会撞键
			for (let i = 0; i < pending.length; i++) {
				if (signal.aborted) throw new Error('aborted');
				const { s, mark } = pending[i];
				await update({ phase: 'analyze', message: `分析会话 ${i + 1}/${pending.length}：${(s.title ?? '').slice(0, 30)}`, stats: { analyzed, batches: analyzed } });
				try {
					const messages = await this.ds.getMessages(s.id, { signal });
					let kept = messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim());
					if (mark && mark.lastMsgTime > 0) kept = kept.filter((m) => (m.createTime ?? 0) > mark.lastMsgTime); // 增量只看新消息
					if (kept.length < 4) {
						// 首见即过短 → 记 short 标记不再反复拉；增量切出来的新消息太少 → 不记标记，等攒够了再分析
						if (!mark) await store.putMark({ sessionId: s.id, title: s.title ?? '', updatedAt: s.updatedAt ?? 0, msgCount: kept.length, lastMsgTime: 0, cardsFound: 0, status: 'short', analyzedAt: Date.now() });
						skipped++;
						continue;
					}
					const sessionIndex = new Map();
					for (const m of kept) {
						m.seq = `M${++msgSeq}`;
						sessionIndex.set(m.seq, { sessionId: s.id, sessionTitle: s.title, messageTime: m.createTime ?? undefined });
					}
					let priorCards = cardsBySession.get(s.id);
					if (!priorCards) { priorCards = []; cardsBySession.set(s.id, priorCards); }
					const cards = await analyzeOneSession({
						transcript: renderTranscript(s, kept),
						sessionIndex,
						priorCards,
						complete: (system, user) => this._complete(system, user, signal),
						runId,
						signal,
					});
					let sessionFound = 0;
					for (const card of cards) {
						const tKey = card.title.trim().toLowerCase();
						const prev = byTitle.get(tKey);
						if (prev) { // 同名卡整合覆盖：正文取新，来源合并，id/状态/导入信息保留
							const merged = {
								...prev, body: card.body, layer: card.layer, domain: card.domain, tags: card.tags, fingerprint: card.fingerprint, bucket: card.bucket,
								sources: [...prev.sources, ...card.sources.filter((x) => !prev.sources.some((p) => p.sessionId === x.sessionId && p.messageId === x.messageId))],
								date: Math.max(prev.date, card.date),
							};
							await store.putCard(merged);
							byTitle.set(tKey, merged);
							const pi = priorCards.findIndex((c) => c.id === prev.id);
							if (pi >= 0) priorCards[pi] = merged;
							sessionFound++;
							continue;
						}
						if (known.has(card.fingerprint)) continue; // 跨运行防重复
						await store.putCard(card);
						known.set(card.fingerprint, card.status);
						byTitle.set(tKey, card);
						priorCards.push(card);
						added++;
						sessionFound++;
					}
					await store.putMark({
						sessionId: s.id, title: s.title ?? '', updatedAt: s.updatedAt ?? 0, msgCount: kept.length,
						lastMsgTime: Math.max(0, ...kept.map((m) => m.createTime ?? 0)),
						cardsFound: sessionFound, status: 'ok', analyzedAt: Date.now(),
					});
					analyzed++;
				} catch (error) {
					if (error?.name === 'AbortError' || String(error?.message).includes('aborted')) throw error;
					if (!firstFetchError) firstFetchError = `${s.title}: ${error?.message ?? error}`;
					skipped++;
					await sleep(500);
					continue;
				}
				await sleep(400); // 轻限速，照顾 WAF
			}
			const tail = unchanged ? `，${unchanged} 个无更新跳过` : '';
			if (!pending.length) {
				await update({ status: 'done', phase: 'done', message: `没有需要分析的会话${tail}`, finishedAt: Date.now(), stats: { found: 0 } });
				await store.markSuccess(Date.now());
				return;
			}
			await update({
				status: 'done', phase: 'done',
				message: `新增候选 ${added} 条${skipped ? `（跳过 ${skipped} 个）` : ''}${tail}${firstFetchError ? `；首个错误：${firstFetchError}` : ''}`,
				finishedAt: Date.now(), stats: { analyzed, batches: analyzed, found: added },
			});
			await store.markSuccess(Date.now());
		} catch (error) {
			const aborted = error?.name === 'AbortError' || String(error?.message ?? '').includes('aborted');
			await update({ status: aborted ? 'cancelled' : 'error', phase: 'error', message: aborted ? '已取消' : String(error?.message ?? error).slice(0, 300), finishedAt: Date.now() });
		} finally {
			await this._snapshotCards(store);
			if (this.active?.runId === runId) this.active = undefined;
		}
	}

	/** 按设置解析某个去向的 ima 知识库 id（已绑定直接用；有名字按名字解析一次并回写）。解析不出返回空串。 */
	async _resolveKbId(store, client, settings, bucket, signal) {
		const idKey = bucket === 'material' ? 'matKbId' : 'kbId';
		const nameKey = bucket === 'material' ? 'matKbName' : 'kbName';
		const kbName = (settings[nameKey] ?? '').trim();
		if (settings[idKey]) return { kbId: settings[idKey], kbName: kbName || settings[idKey] };
		if (!kbName) return { kbId: '', kbName: '' };
		const data = await client.searchKnowledgeBase(kbName, { limit: 20, signal });
		const hit = (data.knowledge_base_list ?? []).find((k) => k.name === kbName) ?? (data.knowledge_base_list ?? [])[0];
		if (!hit) return { kbId: '', kbName };
		await store.patchSettings({ [idKey]: hit.knowledge_base_id });
		return { kbId: hit.knowledge_base_id, kbName: hit.name };
	}

	async _importLoop(store, ids, signal) {
		const prog = this.importRun;
		const note = (patch) => { if (this.importRun === prog) Object.assign(prog, patch); };
		let kbId = '';
		let matKbId = '';
		try {
			note({ message: '连接 ima…' });
			const client = await this._imaClient();
			let settings = store.settings;
			kbId = '';
			// 本批是否真的需要素材库（有未入库的 material 卡才解析，单库用户零打扰）
			const wantMaterial = ids.some((id) => { const c = store.getCard(id); return c && c.status !== 'imported' && (c.bucket ?? 'knowledge') === 'material'; });
			let okMsg = '';
			if (wantMaterial) {
				note({ message: '解析素材库…' });
				const mat = await this._resolveKbId(store, client, settings, 'material', signal);
				settings = (await this._store()).settings;
				if (!mat.kbId) throw new ImaError('素材库未绑定：请在 设置→知识库 搜索并绑定素材库后重试', { code: 'kb_not_found' });
				matKbId = mat.kbId;
			}
			let done = 0, failed = 0, doneK = 0, doneM = 0;
			for (const id of ids) {
				if (signal.aborted) throw new Error('aborted');
				const card = store.getCard(id);
				if (!card || card.status === 'imported') { note({ done: done + failed, message: okMsg }); continue; }
				const bucket = card.bucket ?? 'knowledge';
				// 分流：material→素材库，其余→知识库；对应库未解析成功则该卡失败（不污染另一个库）
				const target = bucket === 'material' ? matKbId : (kbId ||= await (async () => {
					if (settings.kbId) return settings.kbId;
					note({ message: `解析知识库「${settings.kbName}」…` });
					const r = await this._resolveKbId(store, client, settings, 'knowledge', signal);
					if (!r.kbId) throw new ImaError(`找不到知识库「${settings.kbName}」，请在设置→知识库里搜索并绑定`, { code: 'kb_not_found' });
					settings = (await this._store()).settings;
					return r.kbId;
				})());
				note({ done: done + failed, current: card.title, message: `上传《${(card.title || '').slice(0, 20)}》→ ${bucket === 'material' ? (settings.matKbName || '素材库') : (settings.kbName || '知识库')}` });
				try {
					let folderId = store.folderId(target, card.domain);
					if (!folderId) {
						folderId = await ensureFolder(client, target, card.domain, { signal });
						await store.setFolderId(target, card.domain, folderId);
					}
					const info = await publishCard(client, { knowledgeBaseId: target, folderId, title: card.title, markdown: renderCardMarkdown(card), signal });
					await store.putCard({ ...card, status: 'imported', importInfo: { noteId: info.noteId, mediaId: info.mediaId ?? '', folderId: info.folderId ?? folderId } });
					done++;
					if (bucket === 'material') doneM++; else doneK++;
					prog.items.push({ cardId: id, title: card.title, ok: true, error: '', mediaId: info.mediaId ?? '', bucket });
				} catch (error) {
					if (String(error?.message ?? '').includes('文件夹不存在')) await store.dropFolderId(target, card.domain); // 缓存失效，下次重建
					failed++;
					const msg = `${card.title}: ${error?.message ?? error}`;
					prog.errors.push(String(msg).slice(0, 200));
					prog.items.push({ cardId: id, title: card.title, ok: false, error: String(error?.message ?? error).slice(0, 200), mediaId: '', bucket });
					this.ctx.logger?.warn?.(`chat-knowledge: import card ${id} failed`, error);
				}
				await sleep(400);
			}
			const split = doneK && doneM ? `（知识 ${doneK} + 素材 ${doneM}）` : '';
			note({
				done: done + failed, current: '', finishedAt: Date.now(),
				message: failed
					? `导入完成：成功 ${done}${split}，失败 ${failed}（${prog.errors[0] ?? ''}）`
					: `导入完成：成功 ${done} 张${split}`,
			});
			this.ctx.logger?.info?.(`chat-knowledge: import done=${done}(k=${doneK},m=${doneM}) failed=${failed}`);
		} catch (error) {
			if (String(error?.message ?? '').includes('aborted')) {
				note({ current: '', finishedAt: Date.now(), message: '导入已取消' });
			} else {
				const msg = String(error?.message ?? error);
				if (prog) prog.errors.push(msg.slice(0, 200));
				note({ current: '', finishedAt: Date.now(), message: `导入失败：${msg.slice(0, 150)}` });
			}
			this.ctx.logger?.warn?.('chat-knowledge: import aborted/failed', error);
		} finally {
			await this._persistImportLog(store, prog, kbId || matKbId);
			if (this.active?.kind === 'import') this.active = undefined;
		}
	}

	/** 把本批导入明细落进 imports 表（任何结束路径都记，只要有 attempted 卡片或明确失败消息） */
	async _persistImportLog(store, prog, kbId) {
		try {
			if (!prog || (!prog.items.length && !prog.message)) return;
			const s = store.settings;
			const usedK = prog.items.some((i) => (i.bucket ?? 'knowledge') !== 'material');
			const usedM = prog.items.some((i) => i.bucket === 'material');
			const kbName = usedK && usedM ? `${s.kbName} + ${s.matKbName || '素材库'}` : usedM ? (s.matKbName || '素材库') : (s.kbName ?? '');
			await store.putImportLog({
				batchId: prog.runId, at: prog.finishedAt ?? Date.now(), kbId, kbName,
				total: prog.total, okCount: prog.items.filter((i) => i.ok).length,
				failCount: prog.items.filter((i) => !i.ok).length,
				message: prog.message, items: prog.items,
			});
			// 只留最近 50 批
			const stale = store.listImportLogs({ limit: 10_000 }).slice(50);
			for (const old of stale) await store.imports.delete(old.batchId);
		} catch { /* 历史落库失败不影响主流程 */ }
	}

	/** 单轮无状态补全（system 承载标准 + user 承载数据）：按候选路由依次尝试，流内 finish:error 或空响应自动降级到下一个模型。 */
	async _complete(system, user, signal) {
		const ctx = this.ctx;
		const settings = (await this._store()).settings;
		/** @type {{provider:string,model:string}[]} */
		const routes = [];
		if (settings.provider && settings.model) {
			routes.push({ provider: settings.provider, model: settings.model });
		} else {
			const providers = ctx.llm.listProviders() ?? [];
			// 有些 provider（如 deepseek-official）虽在列表但 listModels 为空——必须挑有模型的
			const ordered = [...providers].sort((a, b) => (b.id.toLowerCase().includes('deepseek') ? 1 : 0) - (a.id.toLowerCase().includes('deepseek') ? 1 : 0));
			for (const p of ordered) {
				let ms = [];
				try { ms = (await ctx.llm.listModels(p.id)) ?? []; } catch { /* 不支持枚举 */ }
				for (const m of ms) routes.push({ provider: p.id, model: m.id });
			}
		}
		if (!routes.length) throw new Error('没有列出任何可用模型的 LLM provider，请在设置里手动指定');
		const failures = [];
		for (const route of routes) {
			const { provider, model } = route;
			try {
				const prepared = await ctx.llm.prepareCall({ provider, model }, signal);
				// stream() 会严格比对实参与 prepareCall 解析出的 config（含默认 reasoningEffort/maxTokens），
				// 必须把 prepared.config 原样带上，否则抛 INVALID_PREPARED_CALL
				let text = '';
				let streamError = '';
				const chunkLog = [];
				parseProbe.lastRoute = `${provider}/${model}`;
				// content 必须是 typed block 数组（contentHasImage 对其调 .some），裸字符串在部分 adapter 抛 content.some is not a function
				// 前置 system 消息会被各 adapter 提为真正的 system prompt（dsh-llm-deepseek:1777 / dsh-llm-pi-ai:1291）
				const messages = [
					{ role: 'system', content: [{ type: 'text', text: system }] },
					{ role: 'user', content: [{ type: 'text', text: user }] },
				];
				for await (const chunk of prepared.stream({ ...prepared.config, provider, model, messages, signal })) {
					if (chunk.type === 'text-delta') { text += chunk.text; continue; }
					if (chunk.type === 'finish' && chunk.reason?.kind === 'error') streamError = chunk.reason.failure?.message ?? 'stream error';
					if (chunkLog.length < 6) chunkLog.push(`${chunk.type}:${JSON.stringify(chunk).slice(0, 160)}`);
				}
				parseProbe.lastPromptLen = system.length + user.length;
				parseProbe.lastText = text ? `ok(${text.length}) ${text.slice(0, 200)}` : `(empty) ${chunkLog.join(' | ')}`.slice(0, 900);
				if (text.trim() && !streamError) return text;
				failures.push(`${provider}/${model}: ${streamError || '空响应'}`);
			} catch (error) {
				if (error?.name === 'AbortError' || String(error?.message).includes('aborted')) throw error;
				failures.push(`${provider}/${model}: ${error?.message ?? error}`);
			}
		}
		throw new Error(`所有模型都调用失败：${failures.slice(0, 4).join('；').slice(0, 400)}`);
	}

	async _syncSchedule(settings) {
		const schedule = this.ctx.schedule;
		const id = settings.autoScheduleId;
		if (!settings.autoSummary) {
			if (id) { try { await schedule.edit({ id, action: 'delete' }); } catch { /* 可能已被清理 */ } await this._store().then((s) => s.patchSettings({ autoScheduleId: '' })); }
			return;
		}
		const timing = { kind: 'daily', daily: { time: `${settings.autoTime}:00`, time_zone: 'Asia/Shanghai' } };
		if (!id) {
			const entry = await schedule.create({ title: AUTO_TITLE, prompt: AUTO_PROMPT, timing });
			await this._store().then((s) => s.patchSettings({ autoScheduleId: entry.id }));
			return;
		}
		const outcome = await schedule.edit({ id, action: 'update', patch: { timing, prompt: AUTO_PROMPT, title: AUTO_TITLE } });
		if (outcome?.code === 'schedule_not_found') {
			const entry = await schedule.create({ title: AUTO_TITLE, prompt: AUTO_PROMPT, timing });
			await this._store().then((s) => s.patchSettings({ autoScheduleId: entry.id }));
		}
	}

	// ─────────────────────────── agent 工具共用入口 ───────────────────────────

	async toolInvoke(action, request = {}) {
		switch (action) {
			case 'run': return this.runSummary();
			case 'status': return this.getStatus();
			case 'list': return this.listCards(request);
			case 'import': return this.importCards(request);
			case 'diag': {
				const providers = this.ctx.llm.listProviders?.() ?? [];
				const llmDiag = [];
				for (const p of providers) {
					let n = 'err';
					try { n = (await this.ctx.llm.listModels(p.id))?.length ?? 'null'; } catch (e) { n = `err:${e?.message}`; }
					llmDiag.push({ id: p.id, models: n });
				}
				return { diag: this.diagLines, boot: this.bootRow ?? null, parseProbe, llmDiag };
			}
			default: remoteFail('chatKnowledge/input-invalid', `未知 action: ${action}`);
		}
	}
}

// Remote 标记：与 typert-protocol Remote 装饰器产物同形状（version/method/invocation.kind）
Object.defineProperty(ChatKnowledgeService.prototype, REMOTE_METHODS, {
	configurable: true,
	value: Object.freeze({
		version: 1,
		methods: Object.freeze([
			'getStatus', 'listCards', 'getCard', 'runSummary', 'cancelRun', 'dismissCard', 'restoreCard', 'deleteCard',
			'importCards', 'saveSettings', 'saveImaCredentials', 'saveDsToken', 'clearDsToken', 'testConnections',
			'searchKnowledgeBases', 'listModels', 'startDsLogin', 'getDsLogin', 'cancelDsLogin', 'resetMarks',
			'listImportLogs', 'clearImportLogs', 'setCardBucket',
		].map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))),
	}),
});

/** knowledge_summary agent 工具（与 Remote 同方法复用，凭证类操作不暴露） */
function knowledgeTool(service) {
	return defineTool({
		name: 'knowledge_summary',
		description: 'DeepSeek 网页版对话知识沉淀：run=对最近窗口内活跃会话跑一次 AI 总结生成候选卡片；status=查看总结进度与设置；list=列出候选卡片；import=把指定 id 的卡片导入绑定的 ima 知识库。',
		parameters: {
			action: { type: 'string', description: 'run | status | list | import' },
			ids: { type: 'string', description: 'import 时必填：卡片 id 逗号分隔（来自 list）' },
			limit: { type: 'number', description: 'list 时可选返回条数' },
		},
		output: {
			schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.text }],
		},
		execute: async (args) => {
			const request = { ids: String(args.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean), limit: args.limit };
			const value = await service.toolInvoke(String(args.action ?? 'status'), request);
			return { text: JSON.stringify(value) };
		},
	});
}

export const name = 'dsh-chat-knowledge';
export const inject = ['storageDomain', 'credentials', 'llm', 'schedule', 'tools', 'webServer', 'clientModules'];

/**
 * 临时自诊断通道（Client 半区在浏览器里出问题时的唯一观察口）：
 *  - POST /dsh-chat-knowledge/diag  收 Client 各阶段上报 → service.diagLog 环形缓冲
 *  - knowledge_summary(action="diag") 把缓冲 + boot 图里本插件那一行回给 agent
 * 验证完成后整段删除。
 */
function registerDiag(ctx, service) {
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: '/dsh-chat-knowledge/diag',
		handler: async (req, res) => {
			if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
			let body = '';
			req.setEncoding('utf8');
			for await (const chunk of req) {
				body += chunk;
				if (body.length > 2000) break;
			}
			service.diagLog(`client ${body.slice(0, 900)}`);
			res.statusCode = 204;
			res.end();
		},
	}), 'chat-knowledge: diag route');
}

/** boot 图里本插件相关片段（浏览器被告知的 inject/url/rev）。 */
function bootRowOf(ctx) {
	try {
		const graph = ctx.clientModules?.graph();
		if (!graph) return 'clientModules 不可用';
		const flat = JSON.stringify(graph);
		const hits = [];
		let idx = -1;
		while ((idx = flat.indexOf('chat-knowledge', idx + 1)) !== -1 && hits.length < 6) {
			hits.push(flat.slice(Math.max(0, idx - 120), idx + 320));
		}
		return { length: flat.length, hits: hits.length ? hits : 'boot 图里没有 chat-knowledge 行' };
	} catch (error) {
		return `boot 图读取失败: ${String(error?.message ?? error)}`;
	}
}

export function apply(ctx) {
	const service = new ChatKnowledgeService(ctx);
	ctx.tools.register(knowledgeTool(service));
	registerDiag(ctx, service);
	service.diagLog(`host applied build R15 ${new Date().toISOString()}`);
	void Promise.resolve().then(() => { service.bootRow = bootRowOf(ctx); service.diagLog('boot row sampled'); });
}
