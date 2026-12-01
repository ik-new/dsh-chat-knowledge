/**
 * `dsh-chat-knowledge` Client 半边（手写 module-loader bundle，无构建步骤）。
 *
 * 浏览器模块表提供 react / react/jsx-runtime / zod；其余全部内联。
 * 结构照抄内置插件范式：window.__ModuleLoader__.load → {inject, apply}，
 * apply 里 ctx.remote.$mount(TYPERT_REMOTE) 后注入 UI。
 * 事件不可转发 → 运行中轮询 getStatus(2.5s)。
 * @module dsh-chat-knowledge/client
 */
window.__ModuleLoader__.load({
	id: 'dsh-chat-knowledge',
	factory: (require) => {
		// 临时自诊断（R2）：factory 物化失败（require 解析不到等）也要能观察到
		const ping = (msg) => {
			try {
				void fetch('/dsh-chat-knowledge/diag', {
					method: 'POST',
					headers: { 'content-type': 'text/plain' },
					body: `[C4#0] ${msg}`.slice(0, 500),
					keepalive: true,
				}).catch(() => { /* 观察失败不影响主流程 */ });
			} catch { /* 观察失败不影响主流程 */ }
		};
		ping('factory entered');
		let React, z;
		try {
			React = require('react');
			z = require('zod');
		} catch (error) {
			ping(`require FAILED: ${error?.stack ?? error?.message ?? String(error)}`);
			throw error;
		}
		ping('requires ok');

		const { useState, useEffect, useRef, useSyncExternalStore, useCallback } = React;
		const h = React.createElement;

		// ────────────── createTypertRemoteInfo（内联精简版，逻辑同 dsh-typert-protocol/remote-info） ──────────────
		class ResultValue {
			constructor(spec) { this.spec = spec; }
			get mode() { return this.spec.mode; }
			get typeSymbol() { return this.spec.typeSymbol; }
			get create() { return this.spec.create; }
			get description() { return this.spec.description; }
			get jsonSchema() { return this.spec.jsonSchema; }
		}
		class NamedInput {
			constructor(parameters, zod) { this.parameters = parameters; this.zod = zod; }
			create() {
				return this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((p) => {
					const value = p.codec.create();
					return [p.wire, p.acceptsUndefined === true ? value.optional() : value.nonoptional()];
				})));
			}
		}
		function createTypertRemoteInfo(spec, zod) {
			let cache;
			function resolve() {
				if (cache) return cache;
				const descriptors = [];
				const methods = Object.create(null);
				for (const [endpoint, definition] of Object.entries(spec.methods)) {
					const separator = endpoint.indexOf('/');
					const namespace = endpoint.slice(0, separator);
					const method = endpoint.slice(separator + 1);
					const parameters = definition.parameters.map((p) => ({ ...p, wire: p.wire ?? p.name }));
					const descriptor = {
						...definition,
						id: `${spec.package}#${endpoint}`,
						namespace,
						method,
						parameters,
						result: definition.result.description === undefined ? definition.result : new ResultValue(definition.result),
					};
					if (definition.invocation.kind === 'direct') {
						const inputs = [];
						descriptor.input = (options) => (options?.strict === true ? (inputs[1] ??= new NamedInput(parameters, zod)) : (inputs[0] ??= new NamedInput(parameters, zod)));
						descriptor.invoke = (remote, input, signal) => {
							const values = parameters.map((p) => input[p.wire]);
							if (definition.cancellation !== undefined) values.push(signal);
							const receiver = Reflect.get(remote, namespace);
							return Reflect.get(receiver, method).apply(receiver, values);
						};
						methods[endpoint] = descriptor;
					}
					descriptors.push(descriptor);
				}
				return (cache = { descriptors, methods });
			}
			return {
				get package() { return spec.package; },
				get descriptors() { return resolve().descriptors; },
				get methods() { return resolve().methods; },
			};
		}

		// ────────────── Remote 规格：与 Host ChatKnowledgeService 的标记一一对应 ──────────────
		const REQ = { name: 'request', source: 'json', codec: { mode: 'strict', typeSymbol: 'dsh-chat-knowledge#request', create: () => z.any() } };
		const RESULT = { mode: 'strict', typeSymbol: 'dsh-chat-knowledge#json', create: () => z.any() };
		// service = Host 侧 typertRemote 绑定的 serviceKey；typert registry 的
		// validateInvocation 第一行就 validateSegment('invocation service key', descriptor.service)，
		// 缺了这个字段 $mount 直接 TypeError（生成器产物每个方法都带 service）。
		const SERVICE = 'chatKnowledge';
		const direct0 = { service: SERVICE, invocation: { kind: 'direct' }, parameters: [], result: RESULT };
		const direct1 = { service: SERVICE, invocation: { kind: 'direct' }, parameters: [REQ], result: RESULT };
		const TYPERT_REMOTE = createTypertRemoteInfo({
			package: 'dsh-chat-knowledge',
			methods: {
				// 与 Host 方法签名严格对齐：direct0=无参，direct1=唯一 wire 参数 request
				'chatKnowledge/getStatus': direct0,
				'chatKnowledge/listModels': direct0,
				'chatKnowledge/clearDsToken': direct0,
				'chatKnowledge/startDsLogin': direct0,
				'chatKnowledge/getDsLogin': direct0,
				'chatKnowledge/cancelDsLogin': direct0,
				'chatKnowledge/resetMarks': direct0,
				'chatKnowledge/cancelRun': direct0,
				'chatKnowledge/testConnections': direct0,
				'chatKnowledge/runSummary': direct0,
				'chatKnowledge/listCards': direct1,
				'chatKnowledge/getCard': direct1,
				'chatKnowledge/dismissCard': direct1,
				'chatKnowledge/restoreCard': direct1,
				'chatKnowledge/deleteCard': direct1,
				'chatKnowledge/importCards': direct1,
				'chatKnowledge/saveSettings': direct1,
				'chatKnowledge/saveImaCredentials': direct1,
				'chatKnowledge/saveDsToken': direct1,
				'chatKnowledge/searchKnowledgeBases': direct1,
				'chatKnowledge/listImportLogs': direct0,
				'chatKnowledge/clearImportLogs': direct0,
				'chatKnowledge/setCardBucket': direct1,
			},
		}, z);
		const ZERO_ARG = new Set(['getStatus', 'listModels', 'clearDsToken', 'cancelRun', 'testConnections', 'runSummary', 'startDsLogin', 'getDsLogin', 'cancelDsLogin', 'resetMarks', 'listImportLogs', 'clearImportLogs']);

		// Remote 统一返回信封 {ok:true,value}|{ok:false,error}；解包（模块级，registerUi 与抽屉共用）
		const unwrapEnvelope = (r) => { if (r && r.ok === false) throw new Error(typeof r.error === 'string' ? r.error : (r.error?.message ?? 'remote error')); return r && r.ok === true ? r.value : r; };

		/** 毫秒 → 「8分16秒」样式（对齐 DSH 会话里的用时提示） */
		function fmtElapsed(ms) {
			const s = Math.max(0, Math.floor(ms / 1000));
			if (s < 60) return `${s}秒`;
			const m = Math.floor(s / 60);
			if (m < 60) return `${m}分${String(s % 60).padStart(2, '0')}秒`;
			return `${Math.floor(m / 60)}时${String(m % 60).padStart(2, '0')}分`;
		}

		// ────────────── 文案 ──────────────
		const NS = 'chatKnowledge';
		const PANEL_ID = 'knowledge';
	 const DICT = {
			zh: {
				panel: '知识汇总', title: '知识汇总',
				run: '开始总结', runningFetch: '拉取对话中…', runningAnalyze: 'AI 提炼中…', runningImport: '导入 ima 中…', cancel: '取消',
				settings: '设置', noCards: '还没有知识卡片。点击右上角【开始总结】，从 DeepSeek 对话里提炼。',
				layerAll: '全部层级', statusAll: '全部状态', domainAll: '全部领域',
				stCandidate: '候选', stImported: '已入库', stDismissed: '已弃用',
				selected: '已选', importSel: '导入选中', importing: '导入中…', dismiss: '弃用', restore: '恢复', del: '删除',
				batchDismiss: '批量弃用', batchDelete: '批量删除', selectAll: '全选',
				confirmDel: '确定删除选中的 {n} 张卡片？（仅删本地记录，已导入 ima 的笔记不受影响）',
				detailSources: '来源会话', detailImported: '已同步到 ima', close: '关闭',
				setAccount: '凭证', setKb: '知识库', setRun: '总结与模型',
				dsTitle: 'DeepSeek 登录凭证（auth-token）', dsHelp: '推荐点【浏览器登录】：自动打开浏览器，登录完成后凭证自动捕获。也可手动：浏览器登录 chat.deepseek.com → F12 → Application/应用 → Cookies → 复制 auth-token 的值粘贴到此处。',
				dsLogin: '浏览器登录', dsLoginCancel: '取消登录', dsLoginBusy: '登录捕获中',
				dsSave: '保存 token', dsSaved: '已配置', dsCleared: '已清除',
				imaTitle: 'ima OpenAPI 凭证', imaHelp: '在 ima.qq.com/agent-interface 生成 API Key 与 Client ID。凭证只存本机凭据库。',
				imaClient: 'Client ID', imaKey: 'API Key', imaSave: '保存凭证',
				kbName: '知识库名称', kbBind: '搜索并绑定', kbNone: '未绑定（首次导入时按名称自动解析）', kbBound: '已绑定',
				kbSearchAll: '全部可写知识库', importTitle: '导入 ima', importDone: '导入完成', dismissAll: '忽略',
				setLogs: '导入记录', logsHelp: '每批导入的明细（仅本机记录）。已入库卡片状态不受删除历史影响。', clearLogs: '清空记录', logsEmpty: '还没有导入记录', logsOk: '成功', logsFail: '失败',
				windowDays: '分析窗口（天，1-180）', auto: '每日自动总结', autoTime: '每日时间',
				elapsed: '用时', incremental: '增量汇总：只分析有新消息的会话（省 token）',
				resetMarks: '清空增量标记', confirmMarks: '清空后下次总结会重新分析窗口内全部会话，确定？', marksCleared: '已清空 {n} 条标记', marksCount: '增量标记',
				model: '提炼模型', modelAuto: '自动（默认 provider）',
				test: '测试连接', save: '保存', saved: '已保存', ok: '正常', fail: '失败',
				lastRun: '上次总结', never: '从未', ok2: '完成',
				newCount: '本次新增候选',
				bucketAll: '全部去向', bucketKnowledge: '知识库', bucketMaterial: '素材库',
				toKnowledge: '改为知识库', toMaterial: '改为素材库', batchBucket: '改判去向',
				matKbName: '素材库（可选）', matKbHelp: '绑定后：AI 提炼时给每张卡判定去向——可直接引用的具体素材进素材库，可长期复用的知识进知识库；卡片上可人工改判。不绑定则全部进知识库。', matKbNone: '未绑定（不分流，全部进知识库）',
			},
			en: {
				panel: 'Knowledge', title: 'Knowledge Hub',
				run: 'Summarize', runningFetch: 'Fetching chats…', runningAnalyze: 'Analyzing…', runningImport: 'Importing…', cancel: 'Cancel',
				settings: 'Settings', noCards: 'No cards yet. Click Summarize.',
				layerAll: 'All layers', statusAll: 'All status', domainAll: 'All domains',
				stCandidate: 'Candidate', stImported: 'Imported', stDismissed: 'Dismissed',
				selected: 'Selected', importSel: 'Import selected', importing: 'Importing…', dismiss: 'Dismiss', restore: 'Restore', del: 'Delete',
				batchDismiss: 'Dismiss selected', batchDelete: 'Delete selected', selectAll: 'Select all',
				confirmDel: 'Delete {n} selected cards? (local only; notes already in ima are untouched)',
				detailSources: 'Source chats', detailImported: 'Synced to ima', close: 'Close',
				setAccount: 'Credentials', setKb: 'Knowledge base', setRun: 'Run & model',
				dsTitle: 'DeepSeek auth-token', dsHelp: 'Recommended: click Browser login — a browser opens and the credential is captured automatically. Manual: log in to chat.deepseek.com → F12 → Application → Cookies → copy auth-token and paste here.',
				dsLogin: 'Browser login', dsLoginCancel: 'Cancel login', dsLoginBusy: 'Capturing login',
				dsSave: 'Save token', dsSaved: 'Configured', dsCleared: 'Cleared',
				imaTitle: 'ima OpenAPI credentials', imaHelp: 'Generate at ima.qq.com/agent-interface. Stored locally only.',
				imaClient: 'Client ID', imaKey: 'API Key', imaSave: 'Save credentials',
				kbName: 'KB name', kbBind: 'Search & bind', kbNone: 'Not bound (resolved by name on first import)', kbBound: 'Bound',
				kbSearchAll: 'All writable KBs', importTitle: 'Import to ima', importDone: 'Import finished', dismissAll: 'Dismiss',
				setLogs: 'Import log', logsHelp: 'Per-batch details (local only).', clearLogs: 'Clear log', logsEmpty: 'No imports yet', logsOk: 'ok', logsFail: 'failed',
				windowDays: 'Window (days, 1-180)', auto: 'Daily auto-summary', autoTime: 'Daily time',
				elapsed: 'elapsed', incremental: 'Incremental: only analyze chats with new messages (saves tokens)',
				resetMarks: 'Reset incremental marks', confirmMarks: 'Next run will re-analyze every chat in the window. Continue?', marksCleared: '{n} marks cleared', marksCount: 'Marks',
				model: 'Model', modelAuto: 'Auto (default provider)',
				test: 'Test', save: 'Save', saved: 'Saved', ok: 'OK', fail: 'Failed',
				lastRun: 'Last run', never: 'Never', ok2: 'done',
				newCount: 'new candidates',
				bucketAll: 'All buckets', bucketKnowledge: 'Knowledge', bucketMaterial: 'Material',
				toKnowledge: '→ Knowledge', toMaterial: '→ Material', batchBucket: 'Reassign bucket',
				matKbName: 'Material KB (optional)', matKbHelp: 'Once bound: the AI assigns each card a bucket at extraction — concrete material goes to the material KB, durable knowledge to the knowledge KB; you can reassign on cards. Unbound = everything to the knowledge KB.', matKbNone: 'Not bound (no split, everything to the knowledge KB)',
			},
		};

		const LAYERS = ['操作层', '策略层', '认知层'];

		// ────────────── 样式（注入一次；全部走 Theme 别名 token，明暗主题都清晰） ──────────────
		const CSS = `
.ck-page{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:14px}
.ck-top{display:flex;align-items:center;gap:10px;padding:14px 20px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ck-top h1{font-size:17px;margin:0;font-weight:600}
.ck-run-meta{font-size:12px;color:var(--dsw-alias-label-secondary);margin-left:6px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ck-btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 14px;font-size:13px;cursor:pointer}
/* 主按钮＝主题 label-primary 黑底白字（与 DSH 原生主按钮一致）；无 hover 变色（用户指定） */
.ck-btn-primary{background:var(--dsw-alias-label-primary,#1f1f1f);border-color:var(--dsw-alias-label-primary,#1f1f1f);color:var(--dsw-alias-bg-base,#fff)}
.ck-btn-primary:disabled{opacity:.45;cursor:default}
.ck-selectall{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer;user-select:none;padding:0 4px}
.ck-selectall input{accent-color:#4d6bfe;cursor:pointer}
.ck-btn:disabled{opacity:.5;cursor:default}
.ck-filters{display:flex;gap:8px;padding:10px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);align-items:center}
.ck-filters select{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;font-size:12px}
.ck-spacer{flex:1}
.ck-grid{flex:1;min-height:0;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px;padding:16px 20px;align-content:start}
.ck-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;cursor:pointer;transition:border-color .15s}
.ck-card:hover{border-color:var(--dsw-alias-border-l2)}
.ck-card.ck-selected{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.ck-card-head{display:flex;align-items:flex-start;gap:8px}
.ck-card-title{font-weight:600;font-size:14px;line-height:1.35;flex:1;color:var(--dsw-alias-label-primary)}
.ck-card input[type=checkbox]{margin-top:3px;accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.ck-badges{display:flex;flex-wrap:wrap;gap:6px}
.ck-badge{font-size:11px;padding:1px 8px;border-radius:99px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}
.ck-badge-layer{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3faf7e) 14%,transparent);color:var(--dsw-alias-state-success-primary,#3faf7e)}
.ck-badge-st-imported{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3faf7e) 14%,transparent);color:var(--dsw-alias-state-success-primary,#3faf7e)}
.ck-badge-st-dismissed{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.ck-badge-bucket{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d99a2b) 16%,transparent);color:var(--dsw-alias-state-warn-primary,#d99a2b)}
.ck-card-src{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ck-card-foot{display:flex;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ck-card-foot .ck-mini{cursor:pointer;border:none;background:none;color:var(--dsw-alias-brand-primary,#4d6bfe);padding:0}
.ck-card-foot .ck-mini:hover{text-decoration:underline}
.ck-empty{grid-column:1/-1;text-align:center;color:var(--dsw-alias-label-secondary);padding:60px 0}
.ck-mask{position:absolute;inset:0;background:rgba(0,0,0,.35);z-index:60}
.ck-drawer{position:absolute;top:0;right:0;bottom:0;width:min(560px,92%);background:var(--dsw-alias-bg-base);border-left:1px solid var(--dsw-alias-border-l2);z-index:61;display:flex;flex-direction:column;box-shadow:-12px 0 40px rgba(0,0,0,.35);animation:ck-slide .18s ease-out}
@keyframes ck-slide{from{transform:translateX(28px);opacity:.4}to{transform:none;opacity:1}}
.ck-drawer-head{display:flex;align-items:center;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);gap:10px}
.ck-drawer-head b{flex:1;font-size:15px}
.ck-drawer-body{flex:1;min-height:0;overflow:auto;padding:16px 18px}
.ck-md h1,.ck-md h2,.ck-md h3{margin:.8em 0 .4em;line-height:1.3}
.ck-md p{line-height:1.7;margin:.5em 0}
.ck-md ul,.ck-md ol{padding-left:1.4em;line-height:1.7}
.ck-md code{background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:1px 5px;font-size:.92em}
.ck-md pre{background:var(--dsw-alias-bg-layer-2);padding:10px 12px;border-radius:8px;overflow:auto}
.ck-md blockquote{border-left:3px solid var(--dsw-alias-brand-primary,#4d6bfe);margin:.6em 0;padding:.1em .9em;color:var(--dsw-alias-label-secondary)}
.ck-md hr{border:none;border-top:1px solid var(--dsw-alias-border-l1);margin:1em 0}
.ck-src{font-size:12px;color:var(--dsw-alias-label-secondary);margin-right:10px}
.ck-runbar{padding:8px 20px;font-size:12px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent);border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 35%,transparent);display:flex;align-items:center;gap:10px}
.ck-runbar-dot{width:8px;height:8px;border-radius:99px;background:var(--dsw-alias-brand-primary,#4d6bfe);animation:ck-pulse 1s infinite}
@keyframes ck-pulse{50%{opacity:.35}}
.ck-form{display:flex;flex-direction:column;gap:14px;max-width:460px}
.ck-field{display:flex;flex-direction:column;gap:6px;font-size:13px}
.ck-field input[type=text],.ck-field input[type=password],.ck-field input[type=number],.ck-field input[type=time],.ck-field select{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:7px 10px;font-size:13px}
.ck-field input:focus,.ck-field select:focus,.ck-filters select:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.ck-help{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.ck-tabs{display:flex;gap:4px;padding:10px 18px 0}
.ck-tab{padding:6px 14px;border-radius:8px 8px 0 0;cursor:pointer;font-size:13px;border:1px solid transparent;border-bottom:none;color:var(--dsw-alias-label-secondary)}
.ck-tab.on{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.ck-row{display:flex;gap:8px;align-items:center}
.ck-kblist{display:flex;flex-direction:column;gap:4px}
.ck-kbitem{padding:7px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;cursor:pointer;font-size:12px;background:var(--dsw-alias-bg-layer-1)}
.ck-kbitem:hover{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.ck-msg{font-size:12px;padding:6px 10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2)}
.ck-msg.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5534b) 12%,transparent);color:var(--dsw-alias-state-error-primary,#e5534b)}
.ck-checkrow{display:flex;align-items:center;gap:8px;font-size:13px}
.ck-toolbar{display:flex;gap:8px;align-items:center;padding:10px 20px;border-top:1px solid var(--dsw-alias-border-l1)}
`;

		// ────────────── 迷你 Markdown 渲染（受控输出，行级解析） ──────────────
		function inlineMd(text) {
			const nodes = [];
			const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
			let last = 0, m, key = 0;
			while ((m = pattern.exec(text)) !== null) {
				if (m.index > last) nodes.push(text.slice(last, m.index));
				const tok = m[0];
				if (tok.startsWith('`')) nodes.push(h('code', { key: key++ }, tok.slice(1, -1)));
				else if (tok.startsWith('**')) nodes.push(h('b', { key: key++ }, tok.slice(2, -2)));
				else { const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok); nodes.push(h('a', { key: key++, href: link[2], target: '_blank', rel: 'noreferrer' }, link[1])); }
				last = m.index + tok.length;
			}
			if (last < text.length) nodes.push(text.slice(last));
			return nodes;
		}
		function Markdown({ text }) {
			const lines = String(text ?? '').split('\n');
			const out = [];
			let list = null, code = null, key = 0;
			const flushList = () => { if (list) { out.push(h(list.tag, { key: key++ }, ...list.items)); list = null; } };
			const flushCode = () => { if (code) { out.push(h('pre', { key: key++ }, h('code', null, code.join('\n')))); code = null; } };
			for (const line of lines) {
				if (line.startsWith('```')) { if (code === null) { flushList(); code = []; } else flushCode(); continue; }
				if (code !== null) { code.push(line); continue; }
				const head = /^(#{1,4})\s+(.*)$/.exec(line);
				if (head) { flushList(); const tag = `h${head[1].length + 1 > 4 ? 4 : head[1].length}`; out.push(h(tag, { key: key++ }, ...inlineMd(head[2]))); continue; }
				if (/^---+\s*$/.test(line)) { flushList(); out.push(h('hr', { key: key++ })); continue; }
				const quote = /^>\s?(.*)$/.exec(line);
				if (quote) { flushList(); out.push(h('blockquote', { key: key++ }, ...inlineMd(quote[1]))); continue; }
				const ul = /^\s*[-*]\s+(.*)$/.exec(line);
				const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
				if (ul || ol) {
					const tag = ul ? 'ul' : 'ol';
					if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
					list.items.push(h('li', { key: `${key++}` }, ...inlineMd((ul ?? ol)[1])));
					continue;
				}
				flushList();
				if (!line.trim()) continue;
				out.push(h('p', { key: key++ }, ...inlineMd(line)));
			}
			flushList(); flushCode();
			return h('div', { className: 'ck-md' }, ...out);
		}

		function PanelIcon({ size = 20, active }) {
			return h('svg', {
				width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
				stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
				style: { opacity: active ? 1 : 0.65 },
			},
				h('path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }),
				h('path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }),
				h('path', { d: 'M12 6.5c1.6 0 2.8 1.1 2.8 2.6 0 1-.5 1.5-1 2.1-.4.5-.5.9-.5 1.5' }),
				h('circle', { cx: 12.05, cy: 15.6, r: .4, fill: 'currentColor' }));
		}

		// ────────────── 应用启动 ──────────────
		// 临时自诊断：把各阶段进度 POST 回 Host（/dsh-chat-knowledge/diag），
		// 用 knowledge_summary(action="diag") 读回。验证完成后删除 diag()。
		const diagBuild = 'C15';
		let diagSeq = 0;
		const diag = (stage, detail) => {
			try {
				diagSeq += 1;
				void fetch('/dsh-chat-knowledge/diag', {
					method: 'POST',
					headers: { 'content-type': 'text/plain' },
					body: `[${diagBuild}#${diagSeq}] ${stage}${detail ? ` :: ${String(detail).slice(0, 400)}` : ''}`,
					keepalive: true,
				}).catch(() => { /* 观察失败不影响主流程 */ });
			} catch { /* 观察失败不影响主流程 */ }
		};

		function apply(ctx) {
			diag('apply entered');
			try {
				ctx.effect(() => ctx.locale.register(NS, DICT), 'chat-knowledge: dictionaries');
				diag('locale registered');
			} catch (error) { diag('locale register FAILED', error?.stack ?? error?.message ?? String(error)); }
			ctx.effect(() => {
				let disposed = false;
				let uiHandle = null;
				let unmountRemote = null;
				let mount = null;
				try { mount = ctx.remote.$mount(TYPERT_REMOTE); } catch (error) { diag('$mount threw sync', error?.stack ?? error?.message ?? String(error)); return () => {}; }
				if (mount == null || typeof mount.then !== 'function') { diag('$mount returned non-promise', String(mount)); return () => {}; }
				mount.then((dispose) => {
					diag('$mount resolved');
					if (disposed) { void dispose(); return; }
					unmountRemote = dispose;
					try {
						uiHandle = ctx.inject(['remote.chatKnowledge', 'slots', 'locale', 'layout'], (c) => registerUi(c));
					} catch (error) { diag('inject threw', error?.stack ?? error?.message ?? String(error)); }
				}, (error) => {
					diag('$mount rejected', error?.stack ?? error?.message ?? String(error));
					try { ctx.logger?.warn?.('chat-knowledge: remote mount failed', error); } catch { /* 无 logger */ }
				});
				return async () => {
					disposed = true;
					try { await uiHandle?.dispose?.(); } catch { /* 已卸载 */ }
					try { await unmountRemote?.(); } catch { /* 已卸载 */ }
				};
			}, 'chat-knowledge: client mount');
		}

		function registerUi(ctx) {
			diag('registerUi entered');
			const remote = ctx.remote.chatKnowledge;
			diag('remote.chatKnowledge present', remote === undefined ? 'MISSING' : 'yes');
			const t = ctx.locale.bind(NS);
			// 每次装载都同步样式：曾因「只插不换」导致热插拔后页面里一直是旧 CSS
			let style = document.getElementById('ck-styles');
			if (!style) {
				style = document.createElement('style');
				style.id = 'ck-styles';
				document.head.appendChild(style);
			}
			if (style.textContent !== CSS) style.textContent = CSS;

			// ── 状态仓（useSyncExternalStore 订阅） ──
			const listeners = new Set();
			const state = {
				status: null, cards: [], detail: null, detailLoading: false,
				settingsOpen: false, error: '', busy: false,
				filter: { layer: '', domain: '', status: 'candidate', bucket: '' },
				selected: new Set(),
			};
			const emit = () => { rev += 1; listeners.forEach((f) => f()); };
			const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
			// useSyncExternalStore 以引用相等比较快照：必须每次变更返回新对象，否则永不重渲染
			let rev = 0;
			let cached = null, cachedRev = -1;
			const snapshot = () => { if (cachedRev !== rev) { cached = { ...state }; cachedRev = rev; } return cached; };
			const unwrap = (r) => { if (r && r.ok === false) throw new Error(r.error?.message ?? 'remote error'); return r && r.ok === true ? r.value : r; };
			const face = {
				t, subscribe, snapshot, state,
				async refresh() {
					// 状态与卡片各自兜底：listCards 失败不能连带 status 变 null（否则凭证显示"未配置"）
					try { state.status = unwrap(await remote.getStatus()); state.error = ''; }
					catch (error) { state.error = String(error?.message ?? error); diag('refresh(getStatus) FAILED', state.error); }
					try { state.cards = (unwrap(await remote.listCards({ limit: 300 })).cards) ?? []; }
					catch (error) { diag('refresh(listCards) FAILED', String(error?.message ?? error)); }
					emit();
				},
				async act(promise, then) {
					state.busy = true; emit();
					let res;
					try { res = unwrap(await promise); if (then) await then(res); } catch (error) { state.error = String(error?.message ?? error); }
					state.busy = false; emit();
				},
				setError(m) { state.error = m ?? ''; emit(); },
				/** 导入横幅：隐藏当前结果 / 重新显示（新导入开始时调用） */
				hideImport() { state.hideImp = state.status?.importRun?.runId ?? ''; emit(); },
				showImport() { state.hideImp = ''; emit(); },
				async openDetail(id) {
					state.detail = { id, card: null }; state.detailLoading = true; emit();
					try { state.detail = { id, card: unwrap(await remote.getCard({ id })).card }; } catch (error) { state.detail = null; state.error = String(error?.message ?? error); }
					state.detailLoading = false; emit();
				},
				closeDetail() { state.detail = null; emit(); },
				openSettings() { state.settingsOpen = true; emit(); void face.refresh(); },
				closeSettings() { state.settingsOpen = false; emit(); },
				setFilter(patch) { state.filter = { ...state.filter, ...patch }; emit(); },
				toggleSelect(id) { const s = new Set(state.selected); s.has(id) ? s.delete(id) : s.add(id); state.selected = s; emit(); },
				setSelectMany(ids, on) { const s = new Set(state.selected); for (const id of ids) { on ? s.add(id) : s.delete(id); } state.selected = s; emit(); },
				clearSelect() { state.selected = new Set(); emit(); },
				/** 批量弃用/删除：逐张调单卡端点（本地 KV 毫秒级），失败的保留在选中集里 */
				async batchOp(ids, op) {
					if (!ids.length || state.busy) return;
					state.busy = true; emit();
					const done = [];
					let failed = 0;
					for (const id of ids) {
						try { unwrap(await (op === 'dismiss' ? remote.dismissCard({ id }) : remote.deleteCard({ id }))); done.push(id); }
						catch { failed += 1; }
					}
					state.selected = new Set([...state.selected].filter((x) => !done.includes(x)));
					if (failed) state.error = `${failed} ${t('fail')}`;
					state.busy = false; emit();
					await face.refresh();
				},
				remote,
			};

			// 进入面板即刷新
			ctx.effect(() => ctx.layout.panelInfo.subscribe(() => {
				if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL_ID) void face.refresh();
			}), 'chat-knowledge: panel focus refresh');

			ctx.slots.inject('main', function* () {
				// inject 的返回对象被框架铺平成组件 props（scoped-slots.tsx:672），故包一层 { face }
				try {
					yield ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ face }) }, KnowledgePage);
					diag('main slot registered');
				} catch (error) { diag('main slot FAILED', error?.stack ?? error?.message ?? String(error)); }
			});
			try {
				ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
					name: 'sidebar.panellist', id: PANEL_ID, order: 20, locale: NS, label: () => t('panel'),
				}, PanelIcon));
				diag('panellist slot registered');
			} catch (error) { diag('panellist slot FAILED', error?.stack ?? error?.message ?? String(error)); }
		}

		function useStore(face) {
			return useSyncExternalStore(face.subscribe, face.snapshot);
		}

		// ────────────── 主页面 ──────────────
		function KnowledgePage({ face }) {
			const snap = useStore(face);
			const st = snap.status;
			const running = st?.running;
			useEffect(() => { void face.refresh(); }, []);
			useEffect(() => {
				if (!running) return undefined;
				const timer = setInterval(() => void face.refresh(), 2500);
				return () => clearInterval(timer);
			}, [running]);
			// 导入刚结束时补一次刷新，让卡片状态立刻变「已入库」（running 变 null 后没有轮询了）
			const prevRunning = useRef(null);
			useEffect(() => {
				if (prevRunning.current === 'import' && !running) void face.refresh();
				prevRunning.current = running;
			}, [running]);
			// 运行中每秒自走一次时钟，让进度条上的「用时」平滑跳动（不依赖 2.5s 轮询）
			const [nowTick, setNowTick] = useState(Date.now());
			useEffect(() => {
				if (!running) return undefined;
				const timer = setInterval(() => setNowTick(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [running]);
			const elapsed = running && st?.run?.startedAt ? ` · ${face.t('elapsed')} ${fmtElapsed(nowTick - st.run.startedAt)}` : '';

			// 「新增候选」绿条与「导入完成」结果条驻留 60 秒后自动收起（用户指定）
			const BANNER_TTL = 60_000;
			const summaryExp = st?.run && st.run.status === 'done' && st.run.stats?.found ? (st.run.finishedAt ?? 0) + BANNER_TTL : 0;
			const importExp = st?.importRun?.finishedAt ? st.importRun.finishedAt + BANNER_TTL : 0;
			const [nowX, setNowX] = useState(Date.now());
			useEffect(() => {
				const soonest = Math.min(...[summaryExp, importExp].filter((t0) => t0 > 0), Infinity);
				if (soonest === Infinity) return undefined;
				const timer = setTimeout(() => setNowX(Date.now()), Math.max(250, soonest - Date.now() + 60));
				return () => clearTimeout(timer);
			}, [summaryExp, importExp]);

			const domains = [...new Set(snap.cards.map((c) => c.domain).filter(Boolean))];
			const visible = snap.cards.filter((c) =>
				(!face.state.filter.layer || c.layer === face.state.filter.layer)
				&& (!face.state.filter.domain || c.domain === face.state.filter.domain)
				&& (!face.state.filter.bucket || (c.bucket ?? 'knowledge') === face.state.filter.bucket)
				&& (!face.state.filter.status || c.status === face.state.filter.status));
			const sel = face.state.selected;
			const selectedVisible = visible.filter((c) => sel.has(c.id));
			const candSel = selectedVisible.filter((c) => c.status === 'candidate');
			const allChecked = visible.length > 0 && selectedVisible.length === visible.length;
			const someChecked = selectedVisible.length > 0 && !allChecked;

			return h('div', { className: 'ck-page' },
				h('div', { className: 'ck-top' },
					h('h1', null, face.t('title')),
					st?.lastSuccessAt ? h('span', { className: 'ck-run-meta' }, `${face.t('lastRun')}: ${new Date(st.lastSuccessAt).toLocaleString()}`) : h('span', { className: 'ck-run-meta' }, `${face.t('lastRun')}: ${face.t('never')}`),
					h('button', { className: 'ck-btn', onClick: () => face.openSettings() }, `⚙ ${face.t('settings')}`),
					running === 'import'
						? h('button', { className: 'ck-btn', disabled: true }, face.t('runningImport'))
						: running
							? h('div', { className: 'ck-row' },
								h('button', { className: 'ck-btn', disabled: true }, running === 'fetch' || st?.run?.phase === 'fetch' ? face.t('runningFetch') : face.t('runningAnalyze')),
								h('button', { className: 'ck-btn', onClick: () => void face.act(face.remote.cancelRun(), () => face.refresh()) }, face.t('cancel')))
							: h('button', { className: 'ck-btn ck-btn-primary', onClick: () => void face.act(face.remote.runSummary(), () => face.refresh()) }, face.t('run')),
				),
				st?.run && st.run.status === 'running' ? h('div', { className: 'ck-runbar' },
					h('span', { className: 'ck-runbar-dot' }),
					h('span', null, st.run.message || face.t('runningAnalyze')),
					elapsed ? h('span', { className: 'ck-run-meta' }, elapsed.slice(3)) : null) : null,
				st?.run && st.run.status === 'error' ? h('div', { className: 'ck-runbar', style: { background: 'rgba(230,80,80,.12)', borderColor: 'rgba(230,80,80,.35)' } }, `⚠ ${st.run.message}`) : null,
				st?.run && st.run.status === 'done' && st.run.stats?.found && nowX < summaryExp ? h('div', { className: 'ck-runbar', style: { background: 'rgba(64,180,125,.12)', borderColor: 'rgba(64,180,125,.35)' } }, `✓ ${st.run.stats.found} ${face.t('newCount')}`) : null,
				st?.importRun && st.importRun.runId !== snap.hideImp && (!st.importRun.finishedAt || nowX < importExp || (st.importRun.failed > 0 || (st.importRun.message ?? '').includes('失败'))) ? (() => {
					const ir = st.importRun;
					const bad = ir.failed > 0 || (ir.finishedAt && ir.message && ir.message.includes('失败'));
					const fin = !!ir.finishedAt;
					return h('div', {
						className: 'ck-runbar',
						style: fin ? (bad ? { background: 'rgba(230,80,80,.12)', borderColor: 'rgba(230,80,80,.35)' } : { background: 'rgba(64,180,125,.12)', borderColor: 'rgba(64,180,125,.35)' }) : undefined,
					},
					fin ? null : h('span', { className: 'ck-runbar-dot' }),
					h('b', { style: { marginRight: 6 } }, `${face.t('importTitle')} ${ir.done}/${ir.total}`),
					h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
						fin ? ir.message : `${ir.message}${ir.errors.length ? `（最近错误：${ir.errors[ir.errors.length - 1]}）` : ''}`),
					fin ? h('button', { className: 'ck-mini', style: { cursor: 'pointer', border: 'none', background: 'none', color: 'inherit', opacity: .7, fontSize: 12, padding: '0 2px' }, onClick: () => face.hideImport() }, face.t('dismissAll')) : null);
				})() : null,
				snap.error ? h('div', { className: 'ck-runbar', style: { background: 'rgba(230,80,80,.12)', borderColor: 'rgba(230,80,80,.35)' } }, `⚠ ${snap.error}`) : null,
				h('div', { className: 'ck-filters' },
					h('label', { className: 'ck-selectall', title: face.t('selectAll') },
						h('input', {
							type: 'checkbox', checked: allChecked, ref: (el) => { if (el) el.indeterminate = someChecked; },
							onChange: (e) => face.setSelectMany(visible.map((c) => c.id), e.target.checked),
						}),
						h('span', null, face.t('selectAll'))),
					h('select', { value: face.state.filter.status, onChange: (e) => face.setFilter({ status: e.target.value }) },
						h('option', { value: '' }, face.t('statusAll')),
						h('option', { value: 'candidate' }, face.t('stCandidate')),
						h('option', { value: 'imported' }, face.t('stImported')),
						h('option', { value: 'dismissed' }, face.t('stDismissed'))),
					h('select', { value: face.state.filter.layer, onChange: (e) => face.setFilter({ layer: e.target.value }) },
						h('option', { value: '' }, face.t('layerAll')),
						...LAYERS.map((l) => h('option', { key: l, value: l }, l))),
					h('select', { value: face.state.filter.domain, onChange: (e) => face.setFilter({ domain: e.target.value }) },
						h('option', { value: '' }, face.t('domainAll')),
						...domains.map((d) => h('option', { key: d, value: d }, d))),
					h('select', { value: face.state.filter.bucket, onChange: (e) => face.setFilter({ bucket: e.target.value }) },
						h('option', { value: '' }, face.t('bucketAll')),
						h('option', { value: 'knowledge' }, face.t('bucketKnowledge')),
						h('option', { value: 'material' }, face.t('bucketMaterial'))),
				),
				h('div', { className: 'ck-grid' },
					visible.length === 0 ? h('div', { className: 'ck-empty' }, face.t('noCards')) : null,
					...visible.map((c) => h(Card, { key: c.id, face, card: c }))),
				selectedVisible.length > 0 ? h('div', { className: 'ck-toolbar' },
					h('span', { style: { fontSize: 12, opacity: .75 } }, `${face.t('selected')} ${selectedVisible.length}`),
					candSel.length > 0 ? h('button', {
						className: 'ck-btn ck-btn-primary',
						disabled: face.state.busy || running === 'import',
						onClick: () => void face.act(face.remote.importCards({ ids: [...candSel].map((c) => c.id) }), (res) => {
							if (res && res.started === false) { face.setError(res.message || face.t('fail')); return; }
							face.setError(''); face.showImport(); void face.refresh();
						}),
					}, running === 'import' ? face.t('importing') : face.t('importSel')) : null,
					candSel.length > 0 ? h('button', {
						className: 'ck-btn', disabled: face.state.busy,
						onClick: () => void face.batchOp([...candSel].map((c) => c.id), 'dismiss'),
					}, face.t('batchDismiss')) : null,
					candSel.some((c) => (c.bucket ?? 'knowledge') === 'knowledge') ? h('button', {
						className: 'ck-btn', disabled: face.state.busy,
						onClick: () => void face.act(face.remote.setCardBucket({ ids: [...candSel].map((c) => c.id), bucket: 'material' }), () => face.refresh()),
					}, face.t('toMaterial')) : null,
					candSel.some((c) => (c.bucket ?? 'knowledge') === 'material') ? h('button', {
						className: 'ck-btn', disabled: face.state.busy,
						onClick: () => void face.act(face.remote.setCardBucket({ ids: [...candSel].map((c) => c.id), bucket: 'knowledge' }), () => face.refresh()),
					}, face.t('toKnowledge')) : null,
					h('button', {
						className: 'ck-btn', disabled: face.state.busy,
						onClick: () => { if (window.confirm(face.t('confirmDel').replace('{n}', String(selectedVisible.length)))) void face.batchOp([...selectedVisible].map((c) => c.id), 'delete'); },
					}, face.t('batchDelete')),
					h('button', { className: 'ck-btn', onClick: () => face.clearSelect() }, '×'),
				) : null,
				snap.detail ? h(DetailDrawer, { face }) : null,
				snap.settingsOpen ? h(SettingsDrawer, { face }) : null,
			);
		}

		function Card({ face, card }) {
			const sel = face.state.selected.has(card.id);
			const date = new Date(card.date).toLocaleDateString();
			return h('div', {
				className: `ck-card${sel ? ' ck-selected' : ''}`,
				onClick: () => void face.openDetail(card.id),
			},
				h('div', { className: 'ck-card-head' },
					h('input', {
						type: 'checkbox', checked: sel, onClick: (e) => e.stopPropagation(),
						onChange: () => face.toggleSelect(card.id),
					}),
					h('div', { className: 'ck-card-title' }, card.title)),
				h('div', { className: 'ck-badges' },
					h('span', { className: 'ck-badge ck-badge-layer' }, card.layer),
					h('span', { className: 'ck-badge' }, card.domain),
					(card.bucket ?? 'knowledge') === 'material' ? h('span', { className: 'ck-badge ck-badge-bucket' }, face.t('bucketMaterial')) : null,
					card.status === 'imported' ? h('span', { className: 'ck-badge ck-badge-st-imported' }, face.t('stImported')) : null,
					card.status === 'dismissed' ? h('span', { className: 'ck-badge ck-badge-st-dismissed' }, face.t('stDismissed')) : null,
					...(card.tags ?? []).map((tag) => h('span', { key: tag, className: 'ck-badge ck-badge-st-dismissed' }, `#${tag}`))),
				h('div', { className: 'ck-card-src' }, `《${(card.sourceTitles ?? []).join('》《')}》· ${date}`),
				h('div', { className: 'ck-card-foot', onClick: (e) => e.stopPropagation() },
					card.status === 'candidate'
						? h('button', { className: 'ck-mini', onClick: () => void face.act(face.remote.dismissCard({ id: card.id }), () => face.refresh()) }, face.t('dismiss'))
						: null,
					card.status === 'dismissed'
						? h('button', { className: 'ck-mini', onClick: () => void face.act(face.remote.restoreCard({ id: card.id }), () => face.refresh()) }, face.t('restore'))
						: null,
					h('button', { className: 'ck-mini', onClick: () => void face.act(face.remote.deleteCard({ id: card.id }), () => face.refresh()) }, face.t('del'))));
		}

		// ────────────── 详情抽屉 ──────────────
		function DetailDrawer({ face }) {
			const snap = useStore(face);
			const card = snap.detail?.card;
			return h(React.Fragment, null,
				h('div', { className: 'ck-mask', onClick: () => face.closeDetail() }),
				h('div', { className: 'ck-drawer' },
					h('div', { className: 'ck-drawer-head' },
						h('b', null, card ? card.title : '…'),
						h('button', { className: 'ck-btn', onClick: () => face.closeDetail() }, face.t('close'))),
					h('div', { className: 'ck-drawer-body' },
						snap.detailLoading || !card ? h('div', { className: 'ck-empty' }, '…') : h(React.Fragment, null,
							h('div', { className: 'ck-badges', style: { marginBottom: 10 } },
								h('span', { className: 'ck-badge ck-badge-layer' }, card.layer),
								h('span', { className: 'ck-badge' }, card.domain),
								(card.bucket ?? 'knowledge') === 'material' ? h('span', { className: 'ck-badge ck-badge-bucket' }, face.t('bucketMaterial')) : null,
								...(card.tags ?? []).map((tag) => h('span', { key: tag, className: 'ck-badge ck-badge-st-dismissed' }, `#${tag}`))),
							(card.sources ?? []).length ? h('div', { style: { marginBottom: 10 } },
								h('span', { style: { fontSize: 12, opacity: .6 } }, `${face.t('detailSources')}: `),
								...(card.sources ?? []).map((s) => h('span', { key: s.messageId + s.sessionId, className: 'ck-src' }, `《${s.sessionTitle}》`))) : null,
							h(Markdown, { text: card.body }),
							card.status === 'imported' ? h('div', { className: 'ck-msg', style: { marginTop: 14 } }, `✓ ${face.t('detailImported')}`) : null,
							card.status === 'candidate' ? h('div', { style: { marginTop: 14, display: 'flex', gap: 8 } },
								h('button', {
									className: 'ck-btn ck-btn-primary',
									disabled: face.state.busy,
									onClick: () => void face.act(face.remote.importCards({ ids: [card.id] }), (res) => {
										if (res && res.started === false) { face.setError(res.message || face.t('fail')); return; }
										face.setError(''); face.showImport(); face.closeDetail(); void face.refresh();
									}),
								}, face.t('importSel')),
								h('button', {
									className: 'ck-btn', disabled: face.state.busy,
									onClick: () => void face.act(face.remote.setCardBucket({ ids: [card.id], bucket: (card.bucket ?? 'knowledge') === 'material' ? 'knowledge' : 'material' }), () => face.refresh()),
								}, (card.bucket ?? 'knowledge') === 'material' ? face.t('toKnowledge') : face.t('toMaterial'))) : null))));
		}

		// ────────────── 设置抽屉 ──────────────
		function SettingsDrawer({ face }) {
			const snap = useStore(face);
			const [tab, setTab] = useState('account');
			const st = snap.status ?? {};
			const s = st.settings ?? {};
			const [ds, setDs] = useState('');
			const [ima, setIma] = useState({ clientId: '', apiKey: '' });
			const [kb, setKb] = useState({ name: s.kbName ?? '', results: null, searching: false });
			const [matKb, setMatKb] = useState({ name: s.matKbName ?? '', results: null, searching: false });
			const [models, setModels] = useState(null);
			const [logs, setLogs] = useState(null);
			const [openLog, setOpenLog] = useState('');
			const [msg, setMsg] = useState(null);
			const [login, setLogin] = useState(null);
			const [loginKick, setLoginKick] = useState(0);
			useEffect(() => {
				let stop = false;
				let timer = 0;
				let sawActive = false;
				const tick = () => {
					void face.remote.getDsLogin().then((r) => {
						if (stop) return;
						const v = r?.value ?? r;
						setLogin(v && typeof v === 'object' ? v : null);
						if (v?.active) { sawActive = true; timer = setTimeout(tick, 2000); }
						else if (v?.stage === 'done') void face.refresh();
					}, () => { if (!stop) timer = setTimeout(tick, 5000); });
				};
				timer = setTimeout(tick, 0);
				return () => { stop = true; clearTimeout(timer); };
			}, [loginKick]);
			useEffect(() => {
				if (tab === 'run' && models === null) void face.remote.listModels().then((r) => setModels(unwrapList(r)), () => setModels([]));
				if (tab === 'logs') void face.remote.listImportLogs().then((r) => setLogs(unwrapEnvelope(r)?.items ?? []), () => setLogs([]));
			}, [tab]);
			function unwrapList(r) { const v = r && r.ok === false ? [] : (r && r.ok === true ? r.value : r); return v?.items ?? []; }
			const say = (m) => { setMsg(m); setTimeout(() => setMsg(null), 4000); };
			return h(React.Fragment, null,
				h('div', { className: 'ck-mask', onClick: () => face.closeSettings() }),
				h('div', { className: 'ck-drawer' },
					h('div', { className: 'ck-drawer-head' },
						h('b', null, face.t('settings')),
						h('button', { className: 'ck-btn', onClick: () => face.closeSettings() }, face.t('close'))),
					h('div', { className: 'ck-tabs' },
						['account', 'kb', 'run', 'logs'].map((key) => h('div', { key, className: `ck-tab${tab === key ? ' on' : ''}`, onClick: () => setTab(key) }, face.t(`set${key[0].toUpperCase()}${key.slice(1)}`)))),
					h('div', { className: 'ck-drawer-body' },
						msg ? h('div', { className: `ck-msg${msg.err ? ' err' : ''}`, style: { marginBottom: 12 } }, msg.text) : null,
						tab === 'account' ? h(React.Fragment, null,
							h('div', { className: 'ck-form' },
								h('div', { className: 'ck-field' },
									h('b', null, face.t('dsTitle')),
									h('div', { className: 'ck-help' }, face.t('dsHelp')),
									h('div', { className: 'ck-row' },
										h('input', { type: 'password', style: { flex: 1 }, placeholder: st.hasDsToken ? `✓ ${st.dsMask || face.t('dsSaved')}（${face.t('dsSaved')}）` : 'auth-token=…', value: ds, onChange: (e) => setDs(e.target.value) }),
										h('button', {
											className: 'ck-btn', disabled: !ds.trim(),
											onClick: () => void face.remote.saveDsToken({ token: ds.trim() }).then(() => { setDs(''); say({ text: face.t('saved') }); return face.refresh(); }, (e) => say({ text: String(e?.message ?? e), err: true })),
										}, face.t('dsSave')),
										st.hasDsToken ? h('button', { className: 'ck-btn', onClick: () => void face.remote.clearDsToken().then(() => { say({ text: face.t('dsCleared') }); return face.refresh(); }) }, '×') : null),
									st.hasDsToken ? null : h('div', { className: 'ck-help', style: { color: 'var(--dsw-alias-state-error-primary,#e5534b)' } }, '⚠ 未配置'),
									h('div', { className: 'ck-row' },
										login?.active
											? h(React.Fragment, null,
												h('span', { className: 'ck-help', style: { flex: 1 } }, `${face.t('dsLoginBusy')}：${login.message || login.stage}`),
												h('button', { className: 'ck-btn', onClick: () => void face.remote.cancelDsLogin().catch(() => { /* 已结束 */ }) }, face.t('dsLoginCancel')))
											: h(React.Fragment, null,
												h('button', {
													className: 'ck-btn ck-btn-primary',
													onClick: () => void face.remote.startDsLogin().then((r) => {
														let v; try { v = unwrapEnvelope(r); } catch (e) { say({ text: String(e?.message ?? e), err: true }); return; }
														if (v?.started) { setLogin({ active: true, stage: 'launch', message: v.message }); setLoginKick((k) => k + 1); }
														else say({ text: String(v?.message ?? face.t('fail')), err: true });
													}, (e) => say({ text: String(e?.message ?? e), err: true })),
												}, face.t('dsLogin')),
												login?.stage === 'done' ? h('span', { className: 'ck-help' }, `✓ ${login.message}`) : null,
												login?.stage === 'failed' ? h('span', { className: 'ck-help', style: { color: 'var(--dsw-alias-state-error-primary,#e5534b)' } }, `✗ ${login.error || login.message}`) : null))),
								h('div', { className: 'ck-field' },
									h('b', null, face.t('imaTitle')),
									h('div', { className: 'ck-help' }, face.t('imaHelp')),
									h('input', { type: 'text', placeholder: `${face.t('imaClient')}${st.hasIma ? ` ✓ ${st.imaClientMask ?? ''}` : ''}`, value: ima.clientId, onChange: (e) => setIma({ ...ima, clientId: e.target.value }) }),
									h('input', { type: 'password', placeholder: `${face.t('imaKey')}${st.hasIma ? ` ✓ ${st.imaMask ?? ''}` : ''}`, value: ima.apiKey, onChange: (e) => setIma({ ...ima, apiKey: e.target.value }) }),
									h('div', { className: 'ck-row' },
										h('button', {
											className: 'ck-btn', disabled: !ima.clientId.trim() || !ima.apiKey.trim(),
											onClick: () => void face.remote.saveImaCredentials({ clientId: ima.clientId.trim(), apiKey: ima.apiKey.trim() }).then(() => { setIma({ clientId: '', apiKey: '' }); say({ text: face.t('saved') }); return face.refresh(); }, (e) => say({ text: String(e?.message ?? e), err: true })),
										}, face.t('imaSave'))),
									h('button', {
										className: 'ck-btn',
										onClick: () => void face.remote.testConnections().then((r) => {
											const v = r?.value ?? r;
											say({ text: `DeepSeek: ${v.ds?.ok ? face.t('ok') : `${face.t('fail')} — ${v.ds?.message ?? ''}`} / ima: ${v.ima?.ok ? `${face.t('ok')}（${v.ima.message ?? ''}）` : `${face.t('fail')} — ${v.ima?.message ?? ''}`}`, err: !(v.ds?.ok && v.ima?.ok) });
										}, (e) => say({ text: String(e?.message ?? e), err: true })),
									}, face.t('test')))))
						: null,
						tab === 'kb' ? h('div', { className: 'ck-form' },
							h('div', { className: 'ck-field' },
								h('b', null, face.t('kbName')),
								h('div', { className: 'ck-help' }, s.kbId ? `${face.t('kbBound')}: ${s.kbName}` : face.t('kbNone')),
								h('div', { className: 'ck-row' },
									h('input', { type: 'text', style: { flex: 1 }, value: kb.name, placeholder: s.kbName || '', onChange: (e) => setKb({ ...kb, name: e.target.value }) }),
									h('button', {
										className: 'ck-btn', disabled: kb.searching,
										onClick: () => {
											setKb((k) => ({ ...k, searching: true }));
											void face.remote.searchKnowledgeBases({ name: kb.name.trim() }).then((r) => {
												const v = unwrapEnvelope(r);
												setKb((k) => ({ ...k, searching: false, results: v?.items ?? [], note: v?.message ?? '' }));
											}, (e) => { setKb((k) => ({ ...k, searching: false, results: [], note: String(e?.message ?? e) })); });
										},
									}, kb.name.trim() ? face.t('kbBind') : face.t('kbSearchAll'))),
								kb.results ? h('div', { className: 'ck-kblist' },
									kb.results.length === 0 ? h('div', { className: 'ck-help' }, kb.note || '—') : null,
									...kb.results.map((item) => h('div', {
										key: item.id, className: 'ck-kbitem',
										onClick: () => void face.act(face.remote.saveSettings({ patch: { kbId: item.id, kbName: item.name } }), async () => { setKb((k) => ({ ...k, results: null, name: '' })); say({ text: `${face.t('saved')} — ${item.name}` }); return face.refresh(); }),
									}, `${item.name}（${item.id}）`))) : null),
							h('div', { className: 'ck-field' },
								h('b', null, face.t('matKbName')),
								h('div', { className: 'ck-help' }, s.matKbId ? `${face.t('kbBound')}: ${s.matKbName}` : face.t('matKbNone')),
								h('div', { className: 'ck-help' }, face.t('matKbHelp')),
								h('div', { className: 'ck-row' },
									h('input', { type: 'text', style: { flex: 1 }, value: matKb.name, placeholder: s.matKbName || '', onChange: (e) => setMatKb({ ...matKb, name: e.target.value }) }),
									h('button', {
										className: 'ck-btn', disabled: matKb.searching,
										onClick: () => {
											setMatKb((k) => ({ ...k, searching: true }));
											void face.remote.searchKnowledgeBases({ name: matKb.name.trim() }).then((r) => {
												const v = unwrapEnvelope(r);
												setMatKb((k) => ({ ...k, searching: false, results: v?.items ?? [], note: v?.message ?? '' }));
											}, (e) => { setMatKb((k) => ({ ...k, searching: false, results: [], note: String(e?.message ?? e) })); });
										},
									}, matKb.name.trim() ? face.t('kbBind') : face.t('kbSearchAll'))),
								matKb.results ? h('div', { className: 'ck-kblist' },
									matKb.results.length === 0 ? h('div', { className: 'ck-help' }, matKb.note || '—') : null,
									...matKb.results.map((item) => h('div', {
										key: item.id, className: 'ck-kbitem',
										onClick: () => void face.act(face.remote.saveSettings({ patch: { matKbId: item.id, matKbName: item.name } }), async () => { setMatKb((k) => ({ ...k, results: null, name: '' })); say({ text: `${face.t('saved')} — ${item.name}` }); return face.refresh(); }),
									}, `${item.name}（${item.id}）`))) : null),
							h('div', { className: 'ck-row' },
								s.matKbId ? h('button', {
									className: 'ck-btn',
									onClick: () => void face.act(face.remote.saveSettings({ patch: { matKbId: '', matKbName: '' } }), async () => { say({ text: `${face.t('matKbName')} ×` }); return face.refresh(); }),
								}, `× ${face.t('matKbName')}`) : null))
						: null,
						tab === 'run' ? h('div', { className: 'ck-form' },
							h('div', { className: 'ck-field' },
								h('b', null, face.t('windowDays')),
								h('input', {
									type: 'number', min: 1, max: 180, value: s.windowDays ?? 7,
									onChange: (e) => void face.act(face.remote.saveSettings({ patch: { windowDays: Number(e.target.value) } }), () => face.refresh()),
								})),
							h('div', { className: 'ck-checkrow' },
								h('input', {
									type: 'checkbox', checked: s.incremental !== false,
									onChange: (e) => void face.act(face.remote.saveSettings({ patch: { incremental: e.target.checked } }), () => face.refresh()),
								}),
								h('span', null, face.t('incremental'))),
							h('div', { className: 'ck-row' },
								h('button', {
									className: 'ck-btn',
									onClick: () => {
										if (!window.confirm(face.t('confirmMarks'))) return;
										void face.remote.resetMarks().then((r) => {
											const v = r?.value ?? r;
											say({ text: face.t('marksCleared').replace('{n}', String(v?.cleared ?? 0)) });
											return face.refresh();
										}, (e) => say({ text: String(e?.message ?? e), err: true }));
									},
								}, face.t('resetMarks'))),
							h('div', { className: 'ck-checkrow' },
								h('input', {
									type: 'checkbox', checked: !!s.autoSummary,
									onChange: (e) => void face.act(face.remote.saveSettings({ patch: { autoSummary: e.target.checked } }), () => face.refresh()),
								}),
								h('span', null, face.t('auto')),
								h('input', {
									type: 'time', value: s.autoTime ?? '09:00',
									onChange: (e) => void face.act(face.remote.saveSettings({ patch: { autoTime: e.target.value } }), () => face.refresh()),
								})),
							h('div', { className: 'ck-field' },
								h('b', null, face.t('model')),
								h('select', {
									value: s.provider && s.model ? `${s.provider}|${s.model}` : '',
									onChange: (e) => {
										const [provider = '', model = ''] = String(e.target.value).split('|');
										void face.act(face.remote.saveSettings({ patch: { provider, model } }), () => face.refresh());
									},
								},
									h('option', { value: '' }, face.t('modelAuto')),
									...(models ?? []).map((m) => h('option', { key: `${m.provider}|${m.id}`, value: `${m.provider}|${m.id}` }, `${m.provider} / ${m.name}`)))),
							h('div', { className: 'ck-help' }, [
								st?.markCount ? `${face.t('marksCount')}: ${st.markCount}` : '',
								st.run && st.run.status !== 'running' ? `${face.t('lastRun')}: ${st.run.message || st.run.status}` : '',
							].filter(Boolean).join(' · ')))
						: null,
						tab === 'logs' ? h('div', { className: 'ck-form' },
							h('div', { className: 'ck-field' },
								h('div', { className: 'ck-row' },
									h('div', { className: 'ck-help', style: { flex: 1 } }, face.t('logsHelp')),
									h('button', { className: 'ck-btn', onClick: () => void face.act(face.remote.clearImportLogs(), () => { setLogs([]); say({ text: face.t('clearLogs') + ' ✓' }); }) }, face.t('clearLogs'))),
								logs === null ? h('div', { className: 'ck-empty' }, '…') : (logs.length === 0 ? h('div', { className: 'ck-empty' }, face.t('logsEmpty')) : null),
								...(logs ?? []).map((lg) => h('div', {
									key: lg.batchId, className: 'ck-kbitem', style: { marginBottom: 6, cursor: 'pointer' },
									onClick: () => setOpenLog(openLog === lg.batchId ? '' : lg.batchId),
								},
									h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline' } },
										h('b', { style: { color: lg.failCount > 0 || lg.message.includes('失败') ? 'var(--dsw-alias-state-error-primary,#e5534b)' : 'var(--dsw-alias-state-success-primary,#40b47d)' } }, `${lg.okCount} ${face.t('logsOk')}${lg.failCount ? ` / ${lg.failCount} ${face.t('logsFail')}` : ''}`),
										h('span', { style: { fontSize: 12, opacity: .7 } }, new Date(lg.at).toLocaleString()),
										h('span', { style: { fontSize: 12, opacity: .55, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, lg.kbName || lg.kbId)),
									openLog === lg.batchId ? h('div', { style: { marginTop: 6, fontSize: 12, lineHeight: 1.7 } },
										h('div', { style: { opacity: .75, marginBottom: 4 } }, lg.message || '—'),
										...(lg.items ?? []).map((it, i) => h('div', { key: `${lg.batchId}-${i}`, style: { display: 'flex', gap: 6 } },
											h('span', { style: { color: it.ok ? 'var(--dsw-alias-state-success-primary,#40b47d)' : 'var(--dsw-alias-state-error-primary,#e5534b)' } }, it.ok ? '✓' : '✗'),
											h('span', { style: { flex: 1, minWidth: 0 } }, it.title),
											it.ok ? (it.mediaId ? h('span', { style: { opacity: .5, fontSize: 11 } }, it.mediaId.slice(0, 14)) : null) : h('span', { style: { color: 'var(--dsw-alias-state-error-primary,#e5534b)', fontSize: 11, maxWidth: '55%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, it.error))))
									: null)))) : null)));
		}

		ping('factory returned');
		return { name: 'dsh-chat-knowledge', inject: ['remote', 'slots', 'locale', 'layout'], apply };
	},
});
