// 持久层：storageDomain 声明 + 轻量仓储封装
// 事实源：global = 设置/文件夹缓存/最近一次运行；table cards = 全部知识卡片。
// 依赖仅 zod（与宿主内 chat-import 同版本 4.6.6）。
import { z } from 'zod';

export const sourceSchema = z.object({
	sessionId: z.string(),
	sessionTitle: z.string(),
	messageId: z.string(),
	messageTime: z.number().optional(),
});

export const cardSchema = z.object({
	id: z.string(),
	fingerprint: z.string(),
	title: z.string(),
	body: z.string(),
	layer: z.string(),
	domain: z.string(),
	tags: z.array(z.string()),
	sources: z.array(sourceSchema),
	date: z.number(),
	runId: z.string(),
	status: z.enum(['candidate', 'imported', 'dismissed']),
	/** 去向分流：knowledge=知识库 / material=素材库（AI 提炼时判定，可人工改判）。旧数据无此字段=knowledge */
	bucket: z.enum(['knowledge', 'material']).default('knowledge'),
	importInfo: z.object({ noteId: z.string(), mediaId: z.string(), folderId: z.string().nullable() }).nullable(),
	createdAt: z.number(),
});

export const runSchema = z.object({
	runId: z.string(),
	startedAt: z.number(),
	finishedAt: z.number().nullable(),
	status: z.enum(['running', 'done', 'error', 'cancelled']),
	phase: z.string(),
	message: z.string().default(''),
	stats: z.object({ sessions: z.number().default(0), batches: z.number().default(0), found: z.number().default(0), analyzed: z.number().default(0), fresh: z.number().default(0) }),
});

/** 增量汇总的会话标记：键 = DeepSeek 的 chat_session_id，记录「这个会话上次分析到什么时候」 */
export const sessionMarkSchema = z.object({
	sessionId: z.string(),
	title: z.string().default(''),
	updatedAt: z.number().default(0), // 分析当时会话的 updated_at（毫秒），会话没再改动就整段跳过
	msgCount: z.number().default(0), // 当时纳入分析的会话消息条数
	lastMsgTime: z.number().default(0), // 当时最后一条消息的时间，增量只取它之后的新消息
	cardsFound: z.number().default(0),
	status: z.enum(['ok', 'short']).default('ok'), // short = 首次即过短（不再重复拉取）
	analyzedAt: z.number().default(0),
});

/** 一次导入批次的历史记录（设置→导入记录 页签展示） */
export const importLogSchema = z.object({
	batchId: z.string(),
	at: z.number(), // 结束时间
	kbId: z.string().default(''),
	kbName: z.string().default(''),
	total: z.number().default(0),
	okCount: z.number().default(0),
	failCount: z.number().default(0),
	message: z.string().default(''),
	items: z.array(z.object({
		cardId: z.string(),
		title: z.string().default(''),
		ok: z.boolean(),
		error: z.string().default(''),
		mediaId: z.string().default(''), // ima 侧笔记 media_id，成功时可供跳转/核对
		bucket: z.string().default(''), // 该卡去向 knowledge/material（分流后可追溯）
	})).default([]),
});

export const settingsSchema = z.object({
	kbName: z.string().default('我的知识库'),
	kbId: z.string().default(''),
	/** 素材库（bucket=material 的卡片导入去向）。留空=未启用分流，全部进知识库 */
	matKbName: z.string().default(''),
	matKbId: z.string().default(''),
	windowDays: z.number().int().min(1).max(180).default(7),
	incremental: z.boolean().default(true), // 只分析自上次以来有更新/新消息的会话
	autoSummary: z.boolean().default(false),
	autoTime: z.string().default('09:00'), // 每日 HH:mm（Asia/Shanghai）
	autoScheduleId: z.string().default(''), // 托管的 schedule 任务 id
	provider: z.string().default(''),
	model: z.string().default(''),
});

export const globalSchema = z.object({
	settings: settingsSchema,
	folderCache: z.record(z.string(), z.string()), // `${kbId}|${domain}` → folder_id
	lastRun: runSchema.nullable().default(null),
	lastSuccessAt: z.number().nullable().default(null),
	importLogSeeded: z.boolean().default(false), // 老卡回填历史只做一次
});

export const GLOBAL_INITIAL = {
	settings: { kbName: '我的知识库', kbId: '', matKbName: '', matKbId: '', windowDays: 7, incremental: true, autoSummary: false, autoTime: '09:00', autoScheduleId: '', provider: '', model: '' },
	folderCache: {},
	lastRun: null,
	lastSuccessAt: null,
	importLogSeeded: false,
};

/** 传给 ctx.storageDomain.open 的 spec（与 defineDomain 产出同形状：tables.*.valueSchema） */
export const knowledgeDomainSpec = {
	// rc.5 storage requires ^[a-z][a-z0-9_]*$ — hyphens crash the host at startup
	name: 'chat_knowledge',
	version: 4,
	compatibleVersions: [1, 2, 3], // v4：cards 加 bucket（去向分流），settings 加 matKb*；旧文件 zod 补默认值，原样可读
	global: { schema: globalSchema, initial: GLOBAL_INITIAL },
	tables: { cards: { valueSchema: cardSchema }, sessions: { valueSchema: sessionMarkSchema }, imports: { valueSchema: importLogSchema } },
};

export class KnowledgeStore {
	constructor(domain) {
		this.domain = domain;
		this.cards = domain.table('cards');
		this.marks = domain.table('sessions');
		this.imports = domain.table('imports');
		this.global = domain.global;
	}

	get settings() { return this.global.get().settings; }
	get lastRun() { return this.global.get().lastRun; }

	async patchSettings(patch) {
		const cur = this.global.get();
		const next = { ...cur, settings: { ...cur.settings, ...patch } };
		await this.global.set(settingsGuard(next));
		return next.settings;
	}

	async setLastRun(run) { await this.global.set({ ...this.global.get(), lastRun: run }); }
	async markSuccess(at) { await this.global.set({ ...this.global.get(), lastSuccessAt: at }); }
	get importLogSeeded() { return this.global.get().importLogSeeded === true; }
	async markImportLogSeeded() { await this.global.set({ ...this.global.get(), importLogSeeded: true }); }

	async setFolderId(kbId, domainName, folderId) {
		const cur = this.global.get();
		await this.global.set({ ...cur, folderCache: { ...cur.folderCache, [`${kbId}|${domainName}`]: folderId } });
	}
	folderId(kbId, domainName) { return this.global.get().folderCache[`${kbId}|${domainName}`]; }
	async dropFolderId(kbId, domainName) {
		const cur = this.global.get();
		const cache = { ...cur.folderCache };
		delete cache[`${kbId}|${domainName}`];
		await this.global.set({ ...cur, folderCache: cache });
	}

	/** 新→旧全部卡片；limit 防御 UI 负载。KvTable 只有 entries()/keys()，无 values() */
	listCards({ limit = 300 } = {}) {
		return [...this.cards.entries()].map(([, v]) => v)
			.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
	}
	getCard(id) { return this.cards.get(id); }
	async putCard(card) { await this.cards.put(card.id, card); }
	async deleteCard(id) { return this.cards.delete(id); }
	/** fingerprint → status（跨运行去重用） */
	knownFingerprints() {
		const map = new Map();
		for (const [, c] of this.cards.entries()) map.set(c.fingerprint, c.status);
		return map;
	}

	/** session_id → 已分析标记（增量汇总依据） */
	allMarks() {
		const map = new Map();
		for (const [k, v] of this.marks.entries()) map.set(k, v);
		return map;
	}
	markCount() { return this.marks.size; }
	async putMark(mark) { await this.marks.put(mark.sessionId, mark); }
	async clearMarks() {
		let n = 0;
		for (const key of [...this.marks.keys()]) { await this.marks.delete(key); n++; }
		return n;
	}

	/** 导入批次历史（新→旧） */
	listImportLogs({ limit = 50 } = {}) {
		return [...this.imports.entries()].map(([, v]) => v)
			.sort((a, b) => b.at - a.at).slice(0, limit);
	}
	async putImportLog(log) { await this.imports.put(log.batchId, log); }
	async clearImportLogs() {
		let n = 0;
		for (const key of [...this.imports.keys()]) { await this.imports.delete(key); n++; }
		return n;
	}
}

// 兜底：global 读出缺字段时补默认（schema.default 已覆盖，双保险）
function settingsGuard(next) {
	next.settings = { ...GLOBAL_INITIAL.settings, ...next.settings };
	return next;
}
