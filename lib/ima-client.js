// ima 知识库 OpenAPI 客户端（凭证与端点均已用真实账号实测，2026-11-27）
// 认证：header ima-openapi-clientid + ima-openapi-apikey（在 https://ima.qq.com/agent-interface 生成）
// 标准入库流程：import_doc(建笔记) → add_knowledge(挂到知识库/文件夹)
// 已实测坑位：
//  - content_format 必须为 1（Markdown）
//  - folder_id 必须是已存在文件夹，否则 code=222000；省略则落知识库根
//  - create_folder 返回字段是 data.media_id（值形如 folder_<num>），不是 folder_id
//  - search/list 类端点必须带 limit，否则 code=51
//  - API 无删除接口（delete_note/delete_knowledge 均 404），勿在探针里造垃圾数据

const BASE = 'https://ima.qq.com';

export class ImaError extends Error {
	constructor(message, { code, http, path } = {}) {
		super(message);
		this.name = 'ImaError';
		this.code = code;
		this.http = http;
		this.path = path;
	}
}

export function createImaClient({ clientId, apiKey }) {
	if (!clientId || !apiKey) throw new ImaError('缺少 ima 凭证（clientId / apiKey）', { code: 'no_credentials' });
	const headers = {
		'content-type': 'application/json',
		'ima-openapi-clientid': clientId,
		'ima-openapi-apikey': apiKey,
	};

	async function call(path, body, { signal, retried = true } = {}) {
		let res;
		try {
			res = await fetch(BASE + path, {
				method: 'POST',
				headers,
				body: JSON.stringify(body ?? {}),
				signal,
			});
		} catch (err) {
			if (err?.name === 'AbortError') throw err;
			if (retried) return call(path, body, { signal, retried: false });
			throw new ImaError(`ima 网络请求失败: ${err?.message ?? err}`, { path });
		}
		const text = await res.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* 非 JSON 响应按 HTTP 错误处理 */ }
		if (!res.ok) {
			throw new ImaError(`ima HTTP ${res.status}: ${text.slice(0, 300)}`, { http: res.status, path });
		}
		if (!json) throw new ImaError(`ima 响应非 JSON: ${text.slice(0, 200)}`, { path });
		if (json.code !== 0) {
			throw new ImaError(json.msg || json.message || `ima 业务错误 code=${json.code}`, { code: json.code, path });
		}
		return json.data ?? {};
	}

	return {
		/** 按名称模糊搜知识库 → knowledge_base_list[]{knowledge_base_id,name}（实测 limit 必填） */
		searchKnowledgeBase(name, { limit = 20, signal } = {}) {
			return call('/openapi/wiki/v1/search_knowledge_base', { name, limit }, { signal });
		},
		/** 当前账号可写入的知识库列表（实测 limit 必须在 (0,50]，超范围整个请求被拒） */
		listAddableKnowledgeBases({ limit = 50, signal } = {}) {
			return call('/openapi/wiki/v1/get_addable_knowledge_base_list', { limit: Math.min(50, Math.max(1, limit)) }, { signal });
		},
		/** 建 Markdown 笔记 → { note_id } */
		importDoc({ title, content, signal }) {
			return call('/openapi/note/v1/import_doc', { title, content, content_format: 1 }, { signal });
		},
		/** 把笔记挂进知识库（可指定 folder_id；文件夹须已存在）→ { media_id } */
		addNoteKnowledge({ knowledgeBaseId, noteId, folderId, signal }) {
			const body = { knowledge_base_id: knowledgeBaseId, media_type: 11, note_info: { content_id: noteId } };
			if (folderId) body.folder_id = folderId;
			return call('/openapi/wiki/v1/add_knowledge', body, { signal });
		},
		/** 在知识库下建文件夹 → { media_id: 'folder_<num>' }（字段名实测是 media_id） */
		createFolder({ knowledgeBaseId, name, signal }) {
			return call('/openapi/wiki/v1/create_folder', { knowledge_base_id: knowledgeBaseId, name: name.slice(0, 100) }, { signal });
		},
		/** 列知识库/文件夹内容 → { knowledge_list[]{media_id,title,parent_folder_id,media_type}, current_path }（media_type 99=目录 11=笔记；实测 limit ∈(0,50]，同 addable 接口） */
		listKnowledge({ knowledgeBaseId, folderId, limit = 50, signal }) {
			const body = { knowledge_base_id: knowledgeBaseId, limit: Math.min(50, Math.max(1, limit)) };
			if (folderId) body.folder_id = folderId;
			return call('/openapi/wiki/v1/get_knowledge_list', body, { signal });
		},
	};
}

/**
 * 确保知识库下存在指定名称的一级文件夹，返回 folder_id。
 * 通过 get_knowledge_list 根目录扫描重名（API 无按名查文件夹接口，无删除接口，复用优于新建）。
 */
export async function ensureFolder(client, knowledgeBaseId, name, { signal } = {}) {
	const list = await client.listKnowledge({ knowledgeBaseId, limit: 50, signal });
	const folders = list.knowledge_list ?? [];
	const hit = folders.find((k) => k.media_type === 99 && k.title === name);
	if (hit) return hit.media_id;
	const created = await client.createFolder({ knowledgeBaseId, name, signal });
	const id = created.media_id ?? created.folder_id ?? created.id;
	if (!id) throw new ImaError('create_folder 未返回文件夹 id', { code: 'bad_folder' });
	return id;
}

/**
 * 一步入库：Markdown → 笔记 → 知识库(可选文件夹)。
 * 返回 { noteId, mediaId, folderId }。
 */
export async function publishCard(client, { knowledgeBaseId, folderId, title, markdown, signal } = {}) {
	const doc = await client.importDoc({ title, content: markdown, signal });
	const noteId = doc.note_id ?? doc.noteId;
	if (!noteId) throw new ImaError('import_doc 未返回 note_id', { code: 'bad_note' });
	const added = await client.addNoteKnowledge({ knowledgeBaseId, noteId, folderId, signal });
	return { noteId, mediaId: added.media_id, folderId: folderId ?? null };
}
