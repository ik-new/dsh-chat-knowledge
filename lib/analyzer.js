// 知识提炼：会话转录 → 大模型 → 候选知识卡片
// 纯函数 + 编排器（llm 回调由 index.js 注入，便于测试与替换模型）
import { createHash } from 'node:crypto';

export const LAYERS = ['操作层', '策略层', '认知层'];

export function sha256(text) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 卡片指纹：标题+层+领域，小写去空白 —— 跨次运行防重复 */
export function cardFingerprint({ title, layer, domain }) {
	const core = `${(title || '').toLowerCase().replace(/\s+/g, '')}|${layer || ''}|${domain || ''}`;
	return sha256(core).slice(0, 16);
}

// 目标：为公众号文章创作沉淀「选题 + 内容素材」。调词记录见 README「提示词」一节。
export const SYSTEM_PROMPT = `你是公众号作者的素材分析器。你会收到若干段「用户与 DeepSeek 的对话记录」。这位作者要把其中有价值的知识沉淀成卡片，供日后公众号文章取选题与内容素材。你的任务：挑出能写给第三方读者看的内容，整理成知识卡片。

选题标准——具备任一项才值得提取：
- 可复用的方法、步骤、操作技巧，读者照着能做（layer=操作层）
- 决策依据、方案权衡、踩过的坑与经验教训，读者能少走弯路（layer=策略层）
- 概念澄清、原理讲透、思维模型、反直觉的事实结论，读者能涨见识（layer=认知层）
并且必须同时满足：脱离原对话讲得清楚、对陌生读者有信息量、不是只服务于作者本人的一次性事务。

硬性忽略（宁缺毋滥，绝不为凑产出勉强成卡）：
- 一次性任务类对话：让 AI 处理/转换某个文件、写或改一段代码、跑脚本、分析一段日志、翻译润色一段文字、算一道题——成果只对那次任务有用，整段直接跳过，连"方法"都不要顺手提炼
- 简单事实问答（一句话能答完、没有延伸）
- 闲聊、寒暄、纯情绪表达、日程安排
- 报错调试流水账（除非结论是可复用的通用经验，例如"这类报错通常是 X 导致"）
- 依赖作者私有账号、私有项目、本地路径或内部数据，外人读不懂也补不全的内容

成卡规则（最重要，严格遵守）：
- 一个会话原则上只出一张卡。若整段对话始终围绕同一个主体/同一个目标，后续轮次只是追问、补充、细化、纠错而衍生出的知识，必须整合进同一张卡：把衍生要点写进这张卡的 body，绝不允许按轮次拆成多张卡。
- 只有当同一会话里确实出现了与原主体互不相干的另一个主题时，才可以出第二张卡。
- 同一主题散落在多个会话的内容合并成一张，sources 列出全部来源编号。
- 拿不准要不要单独成卡时，合并不拆分；拿不准要不要提取时，直接放弃。

字段要求：
- title：15 字以内，写成能直接用在公众号文章里的小标题（突出结论或方法），不要用会话标题
- body：200~600 字自包含 Markdown，要能直接作为文章素材段落使用——先给结论或一句话价值，再展开要点/步骤（可用列表），对话里出现的具体例子、数字、命令、原文结论尽量带上，结尾可补一句适用边界或注意事项。中立表述，不得出现"你在对话里问的""我们聊到"
- layer：操作层|策略层|认知层 三选一
- bucket：卡片去向，二选一——material=具体素材（案例、数据、步骤清单、话术、踩坑细节、可直接引用的具体做法，写文章时拿来即用）；knowledge=长期知识（概念、原理、方法框架、判断标准，脱离具体选题也成立、可反复复用的底层认知）。拿不准时归 material
- domain：2~6 字领域标签，如 编程、写作、产品、投资、健康、AI工具、学习方法、职场…
- tags：1~4 个细粒度标签
- source_ids：支撑该卡片的消息编号列表（用给到的编号，形如 M12）
- 整批都没有可写进公众号的内容时，输出 []
- 只输出 JSON 数组，不要任何其他文字、不要代码围栏`;

/** user 段：转录 + 一句任务指令（system 承载标准，user 只承载数据与动作） */
const USER_TAIL = '以上是最近的对话记录。按系统要求判断并输出 JSON 数组（无值得沉淀的内容就输出 []）：';

/** 会话消息 → 带编号的转录文本 */
export function renderTranscript(session, messages, { maxChars = 24000 } = {}) {
	const lines = [];
	let total = 0;
	for (const m of messages) {
		const who = m.role === 'user' ? '用户' : 'DeepSeek';
		let text = (m.content ?? '').trim();
		if (!text) continue;
		if (text.length > 6000) text = text.slice(0, 6000) + '\n[…截断]';
		const line = `[${m.seq ?? m.id}] ${who}: ${text}`; // 转录编号用全局 seq（M1…），跨会话唯一
		total += line.length;
		if (total > maxChars) { lines.push('[…转录过长，其余消息省略]'); break; }
		lines.push(line);
	}
	return `## 会话「${session.title}」(id=${session.id})\n${lines.join('\n')}`;
}

/** 按 token 预算把多个转录切成批次（粗估 1 token ≈ 1.7 中文字符） */
export function batchTranscripts(transcripts, { maxCharsPerBatch = 30000 } = {}) {
	const batches = [];
	let cur = [], size = 0;
	for (const t of transcripts) {
		if (size + t.length > maxCharsPerBatch && cur.length) { batches.push(cur); cur = []; size = 0; }
		cur.push(t); size += t.length;
	}
	if (cur.length) batches.push(cur);
	return batches;
}

/** 容错解析 LLM 输出的 JSON 数组（剥围栏 → 括号配平截取 → 逐对象兜底） */
export function parseLlmJsonArray(text) {
	if (!text) return [];
	let t = String(text).trim();
	const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
	if ( fence && fence[1].trim()) t = fence[1].trim();
	const start = t.indexOf('[');
	if (start === -1) return [];
	// 括号配平（跳过字符串内的括号）
	let depth = 0, inStr = false, esc = false, end = -1;
	for (let i = start; i < t.length; i++) {
		const ch = t[i];
		if (esc) { esc = false; continue; }
		if (ch === '\\') { if (inStr) esc = true; continue; }
		if (ch === '"') { inStr = !inStr; continue; }
		if (inStr) continue;
		if (ch === '[') depth++;
		else if (ch === ']') { depth--; if (depth === 0) { end = i; break; } }
	}
	const slice = end > start ? t.slice(start, end + 1) : t.slice(start);
	try {
		const arr = JSON.parse(slice);
		return Array.isArray(arr) ? arr : [];
	} catch {
		// 兜底：逐个 {...} 提取
		const out = [];
		for (const m of t.matchAll(/\{(?:[^{}]|\{[^{}]*\})*\}/g)) {
			try { const o = JSON.parse(m[0]); if (o && typeof o === 'object') out.push(o); } catch { /* 跳过坏对象 */ }
		}
		return out;
	}
}

/** LLM 原始对象 → 规范化卡片；不合格返回 null */
export function normalizeCard(raw, { runId, sessionIndex, now = Date.now() }) {
	if (!raw || typeof raw !== 'object') return null;
	const title = String(raw.title ?? '').trim().slice(0, 60);
	let body = String(raw.body ?? '').trim();
	if (!title || body.length < 40) return null;
	if (body.length > 4000) body = body.slice(0, 4000) + '\n\n[…内容截断]';
	let layer = String(raw.layer ?? '').trim();
	if (!LAYERS.includes(layer)) layer = '认知层';
	let domain = (String(raw.domain ?? '').trim().slice(0, 12)) || '综合';
	const bucket = String(raw.bucket ?? '').trim() === 'material' ? 'material' : 'knowledge';
	let tags = Array.isArray(raw.tags) ? raw.tags : String(raw.tags ?? '').split(/[,，、\s]+/);
	tags = tags.map((x) => String(x).trim().replace(/^#/, '')).filter(Boolean).slice(0, 4);
	const sourceIds = Array.isArray(raw.source_ids) ? raw.source_ids.map((x) => String(x)) : [];
	const sources = [];
	for (const sid of sourceIds) {
		const hit = sessionIndex.get(sid);
		if (hit && !sources.some((s) => s.sessionId === hit.sessionId)) {
			sources.push({ sessionId: hit.sessionId, sessionTitle: hit.sessionTitle, messageId: sid, messageTime: hit.messageTime });
		}
	}
	if (!sources.length) return null; // 无来源不入库
	return {
		id: 'k' + sha256(`${runId}|${title}|${sources.map((s) => s.messageId).join(',')}`).slice(0, 12),
		fingerprint: cardFingerprint({ title, layer, domain }),
		title, body, layer, domain, tags, sources, bucket,
		date: Math.max(...sources.map((s) => s.messageTime ?? now).filter((x) => typeof x === 'number').concat(now)),
		runId,
		status: 'candidate',
		importInfo: null,
		createdAt: now,
	};
}

/** 卡片 → 推送到 ima 的 Markdown 全文 */
export function renderCardMarkdown(card) {
	const d = new Date(card.date);
	const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	const src = (card.sources ?? []).map((s) => `《${s.sessionTitle}》`).join('、');
	return [
		`# ${card.title}`,
		'',
		`> **分类**：${card.layer} · ${card.domain}　**日期**：${dateStr}${card.tags?.length ? `　**标签**：${card.tags.map((t) => `#${t}`).join(' ')}` : ''}`,
		src ? `> **来源**：与 DeepSeek 的对话 ${src}` : '',
		'',
		card.body,
		'',
		'---',
		'*由 DeepSeek Harness「知识汇总」插件自动整理沉淀*',
	].filter((l) => l !== '').join('\n');
}

/**
 * 编排：逐个会话分析（一次 LLM 调用只喂一个会话，配合会话标记表实现增量）。
 * @param {object} args
 * @param {string} args.transcript renderTranscript 产物（增量时只含新消息）
 * @param {Map<string,{sessionId,sessionTitle,messageTime}>} args.sessionIndex 本会话消息编号索引
 * @param {Array<{title,layer,domain,body}>} args.priorCards 本会话此前已提炼的卡片（含正文，供整合）
 * @param {(system:string,user:string)=>Promise<string>} args.complete 单轮补全回调（system 承载标准，user 承载转录）
 */
export async function analyzeOneSession({ transcript, sessionIndex, priorCards = [], complete, runId, signal }) {
	if (signal?.aborted) throw new Error('aborted');
	let note = '';
	if (priorCards.length) {
		const old = priorCards.map((c) => `《${c.title}》（${c.layer}/${c.domain}）：\n${c.body.slice(0, 800)}`).join('\n\n');
		note = `\n\n本会话此前已提炼出这些卡片（增量总结：下面转录只是新增的消息）：\n${old}\n`
			+ '若新增内容属于其中某个主题，请把它整合进该主题，输出**同名同层**的卡，body 必须是【旧正文+新信息的完整合并稿】（系统会按标题覆盖旧卡，正文只留你这次输出的版本）；'
			+ '若新增内容撑不起任何知识点，输出 []（旧卡原样保留）。不要为同一主题另起新标题。\n';
	}
	const text = await complete(SYSTEM_PROMPT, `${transcript}${note}\n\n${USER_TAIL}`);
	const cards = [];
	const seenFp = new Set();
	for (const item of parseLlmJsonArray(text)) {
		const card = normalizeCard(item, { runId, sessionIndex });
		if (!card || seenFp.has(card.fingerprint)) continue; // 单次调用内去重
		seenFp.add(card.fingerprint);
		cards.push(card);
	}
	return cards;
}
