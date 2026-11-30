// DeepSeek 网页版只读客户端（Node 直连，非官方接口）
// 认证：authorization: Bearer <auth-token>，即 chat.deepseek.com 的 cookie auth-token 值。
// 情报来源（社区逆向，均已核对）：Fundiman/dskpp、Map9876/DeepSeek-backup-web。
//  - 会话列表 GET /api/v0/chat_session/fetch_page?count=500 → data.biz_data.chat_sessions[]{id,title,updated_at}
//    翻页形态：count=100&lte_cursor.pinned=false&lte_cursor.value=<上一页锚点>
//  - 消息历史 GET /api/v0/chat/history_messages?chat_session_id=<id> → data.biz_data.messages[]
//  - Cloudflare 拦截特征：响应含 "Just a moment"
// 只读接口带浏览器头即可；写操作（chat/completion）才必需 PoW，本插件不触碰。

const BASE = 'https://chat.deepseek.com/api/v0';

const BASE_HEADERS = {
	accept: '*/*',
	'content-type': 'application/json',
	origin: 'https://chat.deepseek.com',
	referer: 'https://chat.deepseek.com/',
	'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
	'x-app-version': '20241129.1',
	'x-client-locale': 'zh_CN',
	'x-client-platform': 'web',
	'x-client-version': '2.5.0',
};

export class DsWebError extends Error {
	constructor(message, { kind, status } = {}) {
		super(message);
		this.name = 'DsWebError';
		this.kind = kind; // unauthorized | cloudflare | rate_limit | http | network | parse
		this.status = status;
	}
}

/** 临时诊断：最近一次 history_messages 解析为空时的原始形状样本（验证后删除）。 */
export const parseProbe = { sample: '', calls: 0, nonEmpty: 0 };

function normalizeMessage(m) {
	if (!m || typeof m !== 'object') return null;
	// 兼容两种形态：{role, content} 扁平，或 {message: {...}} / {content:{parts:[...]}} 嵌套
	const msg = m.message ?? m;
	const rawRole = String(msg.role ?? msg.author?.role ?? '').toLowerCase();
	const role = rawRole === 'user' || rawRole === 'human' ? 'user' : rawRole === 'assistant' ? 'assistant' : undefined;
	// DeepSeek 网页版真实形状（diag 实测）：正文在 fragments[]{type,content}：
	//   USER 消息 → type:"REQUEST" 的 content（"FILE" fragment 只有 files[]，跳过）
	//   ASSISTANT 消息 → 文本类 fragment 的 content；THOUGHT/REASONING（深度思考）噪声大，不入库
	let content;
	if (Array.isArray(msg.fragments)) {
		if (!role) return null;
		const parts = [];
		for (const f of msg.fragments) {
			if (!f || typeof f !== 'object' || typeof f.content !== 'string' || !f.content) continue;
			const t = String(f.type ?? '').toUpperCase();
			if (t === 'THOUGHT' || t === 'REASONING') continue;
			parts.push(f.content);
		}
		content = parts.join('\n');
	} else {
		content = msg.content;
		if (content && typeof content === 'object') {
			if (Array.isArray(content.parts)) content = content.parts.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
			// DeepSeek 实际形状：content = { content: "<文本>" }；text 作兜底
			else if (typeof content.content === 'string') content = content.content;
			else content = content.text ?? '';
		}
	}
	if (typeof content !== 'string') return null;
	const create = msg.inserted_at ?? msg.create_time ?? msg.createTime ?? m.create_time ?? m.timestamp;
	return {
		id: msg.message_id ?? msg.id ?? m.id ?? null,
		role,
		content,
		createTime: typeof create === 'number' ? (create < 1e12 ? create * 1000 : create) : null,
	};
}

export function createDsWebClient({ getToken, fetchImpl = globalThis.fetch }) {
	async function request(path, { signal } = {}) {
		const token = await getToken();
		if (!token) throw new DsWebError('未配置 DeepSeek auth-token', { kind: 'unauthorized' });
		let res;
		try {
			res = await fetchImpl(BASE + path, { method: 'GET', headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` }, signal });
		} catch (err) {
			if (err?.name === 'AbortError') throw err;
			throw new DsWebError(`DeepSeek 网络请求失败: ${err?.message ?? err}`, { kind: 'network' });
		}
		const text = await res.text();
		if (res.status === 401) throw new DsWebError('DeepSeek 登录态失效（401），请重新获取凭证', { kind: 'unauthorized', status: 401 });
		if (res.status === 429) throw new DsWebError('DeepSeek 限流（429），稍后重试', { kind: 'rate_limit', status: 429 });
		if (!res.ok) throw new DsWebError(`DeepSeek HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status });
		if (text.includes('Just a moment')) throw new DsWebError('被 Cloudflare 拦截，稍后重试或重新获取凭证', { kind: 'cloudflare' });
		let json;
		try { json = JSON.parse(text); } catch { throw new DsWebError(`DeepSeek 响应非 JSON: ${text.slice(0, 160)}`, { kind: 'parse' }); }
		if (json.code !== 0 && json.code !== undefined) throw new DsWebError(`DeepSeek 业务错误 code=${json.code}: ${json.msg ?? ''}`, { kind: 'http' });
		return json.data?.biz_data ?? {};
	}

	return {
		/** 拉取会话列表（含置顶），updated_at 毫秒。maxPages 防御死循环。 */
		async listSessions({ maxPages = 10, signal } = {}) {
			const sessions = [];
			const seen = new Set();
			let cursor = null;
			for (let page = 0; page < maxPages; page++) {
				let path = '/chat_session/fetch_page?count=100&lte_cursor.pinned=false';
				if (cursor) path += `&lte_cursor.value=${encodeURIComponent(cursor)}`;
				const data = await request(path, { signal });
				const batch = data.chat_sessions ?? [];
				let fresh = 0;
				for (const s of batch) {
					if (!s?.id || seen.has(s.id)) continue;
					seen.add(s.id);
					fresh++;
					const ts = s.updated_at ?? s.update_time ?? s.created_at ?? 0;
					sessions.push({ id: s.id, title: s.title ?? '(未命名)', updatedAt: ts < 1e12 ? ts * 1000 : ts, pinned: !!s.is_pinned });
				}
				const hasMore = data.has_more ?? data.hasMore;
				const next = data.anchor ?? data.next_cursor ?? data.cursor ?? (fresh ? batch[batch.length - 1]?.id : null);
				if (!hasMore || !next || fresh === 0) break;
				cursor = next;
			}
			return sessions;
		},
		/** 拉取单个会话的消息（防御解析出 {id, role, content, createTime}[]，按时间升序尽力而为） */
		async getMessages(sessionId, { signal } = {}) {
			const qs = `chat_session_id=${encodeURIComponent(sessionId)}`;
			let data;
			try { data = await request(`/chat/history_messages?${qs}&index=-200&count=200`, { signal }); }
			catch (error) {
				// 部分账号/网关不接受分页参数，退回最简查询
				if (error?.kind === 'unauthorized' || error?.name === 'AbortError') throw error;
				data = await request(`/chat/history_messages?${qs}`, { signal });
			}
			parseProbe.calls += 1;
			// 实测形状：data = { chat_session, chat_messages, … } —— 消息在 chat_messages
			let raw = data.chat_messages ?? data.messages ?? data.message_list ?? [];
			if (!Array.isArray(raw) && raw && typeof raw === 'object') raw = Object.values(raw);
			const idList = data.chat_session?.message_id_list?.list ?? data.message_id_list?.list ?? data.message_ids;
			if (Array.isArray(raw) && Array.isArray(idList) && idList.length) {
				const order = new Map(idList.map((id, i) => [id, i]));
				const keyOf = (x) => x?.message_id ?? x?.id ?? x?.message?.id;
				raw = [...raw].sort((a, b) => (order.get(keyOf(a)) ?? 1e9) - (order.get(keyOf(b)) ?? 1e9));
			}
			const out = [];
			for (const m of raw) {
				const n = normalizeMessage(m);
				if (n && n.content.trim()) out.push(n);
			}
			if (out.length) parseProbe.nonEmpty += 1;
			else if (!parseProbe.sample) parseProbe.sample = `keys=${JSON.stringify(Object.keys(data ?? {}))} msg0=${JSON.stringify(raw[0] ?? null).slice(0, 2600)}`;
			return out;
		},
	};
}
