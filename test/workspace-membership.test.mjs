/**
 * C1:DSH 0.4 工作区成员范围。
 *
 * 0.4 的 workspace v3 按会话账本归属(`workspaceRegistry.resolveBySession(sessionId).sessionIds`)
 * 而不是 `header.cwd`:工作区可跨多个目录,多个工作区也可共享同一 cwd。本文件钉住:
 *   ① `resolveScope` 成员解析(含当前会话、去重、失败/空成员回退 cwd);
 *   ② 两种索引请求的成员形状(旧索引 id 过滤器 / 0.4 global+includeSessionIds,无 paths);
 *   ③ 索引与扫描都按成员集过滤,同 cwd 非成员不得泄漏;
 *   ④ `recall_expand` 守卫:成员/同工作区子代理(parent 为成员)允许,同 cwd 非成员拒绝且不读;
 *   ⑤ `workspaceOtherSessions` 在成员模式下不依赖 cwd,仍排除同 cwd 非成员;
 *   ⑥ 无 registry 时保持旧 cwd 行为。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EXPAND_DESCRIPTION, HISTORY_DESCRIPTION, apply } from "../lib/index.js";
import {
	buildSearchRequest,
	normalizeConfig,
	resolveScope,
	scopeText
} from "../lib/recall.js";
import {
	SESSION_SEARCH_EVENT_FIELDS,
	buildSessionSearchQuery,
	searchCorpus
} from "../lib/search.js";
import { fakeCtx, fakeSessionQuery, sessionRecord, userMessage } from "./helpers.mjs";

const CONFIG = normalizeConfig();
const CWD = "C:\\work\\project";
const OTHER_CWD = "D:\\work\\other";
const ME = "sess-me";
/** 同一工作区的另一个成员,创建目录与当前会话不同。 */
const MEMBER = "sess-member-other-cwd";
/** 与当前会话共享 cwd,但属于另一个工作区(非成员)。 */
const SAME_CWD_OTHER = "sess-same-cwd-other-workspace";
/** 既不同 cwd 也不是成员。 */
const STRANGER = "sess-stranger";
/** 非当前会话的子代理成员(成员模式仍应排除)。 */
const SUB_MEMBER = "sess-subagent-member";
/** 非成员子代理,但创建目录与当前 cwd 相同。 */
const SUB_SAME_CWD = "sess-subagent-same-cwd";
/** 非成员子代理,不同 cwd,但 parentSession 是工作区成员。 */
const SUB_PARENT_MEMBER = "sess-subagent-parent-member";

const AGENT = { id: ME, session: { header: { id: ME, cwd: CWD } } };
const AGENT_NO_CWD = { id: ME, session: { header: { id: ME } } };
const AGENT_SUB = { id: ME, session: { header: { id: ME, cwd: CWD, origin: "subagent" } } };

/** 假 `workspaceRegistry`:记录 `resolveBySession` 调用,可指定抛错。 */
function fakeRegistry(workspacesBySession, { throws = false } = {}) {
	const calls = { resolveBySession: [] };
	return {
		calls,
		resolveBySession(sessionId) {
			calls.resolveBySession.push(sessionId);
			if (throws) throw new Error("registry boom");
			return workspacesBySession instanceof Map
				? workspacesBySession.get(sessionId)
				: workspacesBySession[sessionId];
		}
	};
}

/** 0.4 `SessionSearchSessionHit` 形状。 */
function sessionHit(sessionId, seq, { cwd = CWD, field = "response", snippet = "摘要" } = {}) {
	return {
		sessionId,
		...(cwd === null || cwd === undefined ? {} : { cwd }),
		createdAt: 100,
		match: { field, seq, time: 1000 + seq, snippet, highlights: [] }
	};
}

/** 假 `ctx.sessionSearch`(记录 capabilities/search/searchSession 调用)。 */
function fakeSessionSearch({
	enabled = true,
	indexedFields = ["title", "prompt", "response", "thinking", "tool-call", "tool-result"],
	maxLimit = 100,
	onSearch
} = {}) {
	const calls = { capabilities: 0, search: [], searchSession: [] };
	const service = {
		capabilities() {
			calls.capabilities += 1;
			return { enabled, indexedFields, maxLimit };
		},
		async search(query, options) {
			calls.search.push({ query, options });
			if (onSearch === undefined) return { items: [], hasMore: false, complete: true };
			return onSearch(query, options);
		},
		async searchSession(query, options) {
			calls.searchSession.push({ query, options });
			return { sessionId: query.sessionId, items: [], hasMore: false, complete: true };
		}
	};
	return { service, calls };
}

function doc(sessionId, seq, text = "证书 完整正文") {
	return { sessionId, seq, type: "assistant/message", time: 1000 + seq, surface: "current", text };
}

/** 假 sessionQuery:filterEvents 按 seq 精确返回准备的事件(索引 hydration 用)。 */
function sqWithDocs(docs, overrides = {}) {
	const fake = fakeSessionQuery({
		async filterEvents(sessionId, filters) {
			fake.calls.filterEvents.push({ sessionId, filters });
			const seq = Array.isArray(filters) && filters[0]?.kind === "seq" ? filters[0].from : undefined;
			return docs.filter((d) => d.sessionId === sessionId && (seq === undefined || d.seq === seq));
		},
		...overrides
	});
	return fake;
}

/** 旧索引命中形状(`searchSessions` 的 items)。 */
function legacyHit(sessionId, seq, { cwd = CWD, type = "assistant/message", snippet = "摘要" } = {}) {
	return {
		header: { id: sessionId, cwd, createdAt: 100 },
		live: true,
		persisted: false,
		bestMatch: { sessionId, seq, type, time: 1000 + seq, surface: "current", snippet }
	};
}

/* ------------------------------------------------------------------ *
 * ① resolveScope / scopeText / 请求构造
 * ------------------------------------------------------------------ */

test("resolveScope:0.4 registry 成员去重并强制含当前会话;无 registry/抛错/空成员回退 cwd", () => {
	const registry = fakeRegistry({
		[ME]: { id: "ws-1", sessionIds: [ME, MEMBER, MEMBER, "", "bad\0id", 42, null, undefined] }
	});
	const scope = resolveScope(AGENT, registry);
	assert.equal(scope.sessionId, ME);
	assert.equal(scope.cwd, CWD);
	assert.equal(scope.isSubagent, false);
	assert.deepEqual(scope.workspaceSessionIds, [ME, MEMBER], "成员去重并过滤空/NUL/非字符串");
	assert.deepEqual(registry.calls.resolveBySession, [ME], "只按当前会话 id 查询");

	// 成员未含当前会话 ⇒ 强制补上(当前会话永不排除)
	const noCurrent = resolveScope(AGENT, fakeRegistry({ [ME]: { sessionIds: [MEMBER] } }));
	assert.deepEqual(noCurrent.workspaceSessionIds, [MEMBER, ME]);

	// 回退矩阵:registry 缺失/非函数/抛错/未归属/空成员/全无效成员
	const fallbacks = [
		undefined,
		null,
		{},
		{ resolveBySession: "not-a-function" },
		fakeRegistry({}, { throws: true }),
		fakeRegistry({}),
		fakeRegistry({ [ME]: {} }),
		fakeRegistry({ [ME]: { sessionIds: [] } }),
		fakeRegistry({ [ME]: { sessionIds: ["", "a\0b", 7] } }),
		fakeRegistry({ [ME]: { sessionIds: "not-an-array" } })
	];
	for (const reg of fallbacks) {
		const s = resolveScope(AGENT, reg);
		assert.equal(s.sessionId, ME);
		assert.equal(s.cwd, CWD, "回退时仍保留 cwd");
		assert.equal("workspaceSessionIds" in s, false, "回退时不得出现 workspaceSessionIds 字段");
	}

	// 拿不到 sessionId ⇒ 不调用 registry;fail closed 交给调用点
	const noIdReg = fakeRegistry({ [ME]: { sessionIds: [ME] } });
	const noId = resolveScope({ id: "", session: { header: { cwd: CWD } } }, noIdReg);
	assert.equal(noId.sessionId, undefined);
	assert.equal("workspaceSessionIds" in noId, false);
	assert.equal(noIdReg.calls.resolveBySession.length, 0);
});

test("scopeText:成员模式显示工作区成员数;cwd 缺失保留成员范围;无成员保持旧文案", () => {
	assert.equal(scopeText({ sessionId: ME, cwd: CWD }), `当前工作区 ${CWD}`);
	assert.equal(
		scopeText({ sessionId: ME, cwd: CWD, workspaceSessionIds: [ME, MEMBER] }),
		`当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`
	);
	assert.equal(
		scopeText({ sessionId: ME, workspaceSessionIds: [ME, MEMBER] }),
		"当前工作区（0.4 工作区成员 2 个会话）"
	);
	assert.equal(
		scopeText({ sessionId: ME, cwd: CWD, workspaceSessionIds: [] }),
		`当前工作区 ${CWD}`,
		"空成员回退 cwd 文案"
	);
	assert.equal(
		scopeText({ sessionId: ME, cwd: CWD, workspaceSessionIds: ["", "a\0b"] }),
		`当前工作区 ${CWD}`,
		"全无效成员回退 cwd 文案"
	);
	assert.equal(
		scopeText({ sessionId: ME }),
		`仅当前会话 ${ME}(未拿到工作目录,已收窄)`
	);
});

test("buildSearchRequest:scope.sessionIds 有效非空走 id 成员过滤器;回退 cwd/id;args 范围字段被忽略", () => {
	const req = buildSearchRequest({ query: " 证书 ", limit: 3 }, CONFIG, {
		sessionId: ME, cwd: CWD, sessionIds: [ME, MEMBER]
	});
	assert.equal(req.query, "证书");
	assert.equal(req.limit, 3);
	assert.deepEqual(req.sessionFilters, [{ kind: "id", values: [ME, MEMBER] }], "成员模式只按 id");

	// 去重 + 过滤无效项
	const cleaned = buildSearchRequest({ query: "x" }, CONFIG, {
		sessionId: ME, cwd: CWD, sessionIds: [MEMBER, "", MEMBER, "bad\0id", 5, ME]
	});
	assert.deepEqual(cleaned.sessionFilters, [{ kind: "id", values: [MEMBER, ME] }]);

	// 空/全无效 ⇒ 保持 cwd 回退
	assert.deepEqual(
		buildSearchRequest({ query: "x" }, CONFIG, { sessionId: ME, cwd: CWD, sessionIds: [] }).sessionFilters,
		[{ kind: "cwd", values: [CWD] }]
	);
	assert.deepEqual(
		buildSearchRequest({ query: "x" }, CONFIG, { sessionId: ME, cwd: CWD, sessionIds: ["", "a\0b"] }).sessionFilters,
		[{ kind: "cwd", values: [CWD] }]
	);
	// 无 cwd 且无成员 ⇒ 当前会话
	assert.deepEqual(
		buildSearchRequest({ query: "x" }, CONFIG, { sessionId: ME, sessionIds: [] }).sessionFilters,
		[{ kind: "id", values: [ME] }]
	);

	// ★ args 里的 range 字段仍然完全被忽略
	const hostile = buildSearchRequest(
		{ query: "x", scope: "all", sessionIds: ["evil"], workspaceSessionIds: ["evil"], limit: 2 },
		normalizeConfig({ scope: "cwd", includeSubagents: true, workspaceSessionIds: ["evil"] }),
		{ sessionId: ME, cwd: CWD, sessionIds: [ME, MEMBER] }
	);
	assert.deepEqual(hostile.sessionFilters, [{ kind: "id", values: [ME, MEMBER] }]);
	assert.equal(JSON.stringify(hostile).includes("evil"), false);
	assert.equal(hostile.limit, 2);
});

test("buildSessionSearchQuery:成员模式 → global + includeSessionIds + origins，无 paths;回退保持 workspace paths", () => {
	const caps = {
		enabled: true,
		indexedFields: ["title", "prompt", "response", "thinking", "tool-call", "tool-result"],
		maxLimit: 3
	};
	const built = buildSessionSearchQuery(
		{
			query: "  证书  ", limit: 10,
			scope: { kind: "workspace", paths: ["C:\\evil"] },
			sessionIds: ["evil"], workspaceSessionIds: ["evil"]
		},
		CONFIG,
		{ sessionId: ME, cwd: CWD, workspaceSessionIds: [ME, MEMBER] },
		caps
	);
	assert.equal(built.kind, "workspace");
	assert.equal(built.query, "证书");
	assert.equal(built.limit, 3, "成员模式也受 maxLimit 夹取");
	assert.deepEqual(built.fields, SESSION_SEARCH_EVENT_FIELDS);
	assert.deepEqual(built.request, {
		query: "证书",
		limit: 3,
		fields: [...SESSION_SEARCH_EVENT_FIELDS],
		scope: { kind: "global" },
		includeSessionIds: [ME, MEMBER],
		origins: [null, "side", "rewind"]
	});
	assert.equal("paths" in built.request, false, "★ 不得再带 paths");
	assert.equal(JSON.stringify(built.request).includes("paths"), false);
	assert.equal(JSON.stringify(built.request).includes("evil"), false, "★ args 里的范围字段不得进入请求");

	// 回退:无成员(即使 cwd 存在)仍按 workspace paths
	const fallback = buildSessionSearchQuery(
		{ query: "x" },
		CONFIG,
		{ sessionId: ME, cwd: CWD, workspaceSessionIds: [] },
		{ enabled: true, indexedFields: ["prompt", "response"], maxLimit: 100 }
	);
	assert.equal(fallback.kind, "workspace");
	assert.deepEqual(fallback.request.scope, { kind: "workspace", paths: [CWD] });
	assert.equal("includeSessionIds" in fallback.request, false);
	assert.deepEqual(fallback.fields, ["prompt", "response"]);

	// 无成员且 cwd 未知 ⇒ 单会话
	const noCwd = buildSessionSearchQuery({ query: "x" }, CONFIG, { sessionId: ME }, caps);
	assert.equal(noCwd.kind, "session");
	assert.deepEqual(Object.keys(noCwd.request).sort(), ["fields", "limit", "query", "sessionId"]);
	assert.equal(noCwd.request.sessionId, ME);

	// 成员模式 cwd 缺失也走 global 成员查询,不退化成单会话
	const memberNoCwd = buildSessionSearchQuery({ query: "x", limit: 2 }, CONFIG, {
		sessionId: ME, workspaceSessionIds: [ME, MEMBER]
	}, caps);
	assert.equal(memberNoCwd.kind, "workspace");
	assert.deepEqual(memberNoCwd.request.scope, { kind: "global" });
	assert.deepEqual(memberNoCwd.request.includeSessionIds, [ME, MEMBER]);
	assert.equal(memberNoCwd.limit, 2);
});

/* ------------------------------------------------------------------ *
 * ② 索引路径
 * ------------------------------------------------------------------ */

test("★ 0.4 索引路径:成员跨 cwd 包含;同 cwd 非成员与范围外命中被本地丢弃;请求含 includeSessionIds/global、无 paths", async () => {
	const documents = [
		doc(ME, 1),
		doc(MEMBER, 2),
		doc(SAME_CWD_OTHER, 3),
		doc(STRANGER, 4)
	];
	const { sq, calls: sqCalls } = sqWithDocs(documents);
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [
				sessionHit(ME, 1, { cwd: CWD }),
				sessionHit(MEMBER, 2, { cwd: OTHER_CWD }),
				sessionHit(SAME_CWD_OTHER, 3, { cwd: CWD }), // 同 cwd、非成员:敌意/越界返回,必须本地丢
				sessionHit(STRANGER, 4, { cwd: OTHER_CWD })
			],
			hasMore: false,
			complete: true
		})
	});
	const scope = resolveScope(AGENT, fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } }));
	assert.deepEqual(scope.workspaceSessionIds, [ME, MEMBER]);
	const result = await searchCorpus(sq, { query: "证书", limit: 5 }, {
		config: CONFIG,
		sessionId: scope.sessionId,
		cwd: scope.cwd,
		workspaceSessionIds: scope.workspaceSessionIds,
		currentIsSubagent: scope.isSubagent,
		sessionSearch: service
	});
	assert.equal(result.mode, "index");
	assert.equal(result.backend, "session-search");
	assert.deepEqual(result.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
	assert.equal(JSON.stringify(result).includes(SAME_CWD_OTHER), false, "★ 同 cwd 非成员不得泄漏");
	assert.equal(JSON.stringify(result).includes(STRANGER), false);
	assert.equal(calls.search.length, 1);
	const request = calls.search[0].query;
	assert.deepEqual(request.scope, { kind: "global" });
	assert.deepEqual(request.includeSessionIds, [ME, MEMBER]);
	assert.deepEqual(request.origins, [null, "side", "rewind"]);
	assert.equal("paths" in request, false);
	assert.equal(JSON.stringify(request).includes("paths"), false);
	// 补读也只针对范围内命中
	const hydrated = sqCalls.filterEvents.map((call) => call.sessionId);
	assert.ok(hydrated.includes(ME));
	assert.ok(hydrated.includes(MEMBER), "成员跨 cwd 也要补读");
	assert.equal(hydrated.includes(SAME_CWD_OTHER), false);
	assert.equal(hydrated.includes(STRANGER), false);
});

test("★ 旧索引路径(sessionQuery.searchSessions):成员请求用 id 过滤器;同 cwd 非成员命中被本地丢弃", async () => {
	const documents = [
		doc(ME, 1),
		doc(MEMBER, 2),
		doc(SAME_CWD_OTHER, 3),
		doc(STRANGER, 4)
	];
	const fake = sqWithDocs(documents);
	fake.sq.searchSessions = async (request) => {
		fake.calls.searchSessions.push(request);
		return {
			items: [
				legacyHit(ME, 1, { cwd: CWD }),
				legacyHit(MEMBER, 2, { cwd: OTHER_CWD }),
				legacyHit(SAME_CWD_OTHER, 3, { cwd: CWD }),
				legacyHit(STRANGER, 4, { cwd: OTHER_CWD })
			]
		};
	};
	const scope = resolveScope(AGENT, fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } }));
	const result = await searchCorpus(fake.sq, { query: "证书", limit: 5 }, {
		config: CONFIG,
		sessionId: scope.sessionId,
		cwd: scope.cwd,
		workspaceSessionIds: scope.workspaceSessionIds
	});
	assert.equal(result.mode, "index");
	assert.equal(result.backend, "session-query");
	assert.deepEqual(fake.calls.searchSessions[0].sessionFilters, [{ kind: "id", values: [ME, MEMBER] }],
		"★ 成员模式旧索引请求只带成员 id 过滤器");
	assert.deepEqual(result.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
	assert.equal(JSON.stringify(result).includes(SAME_CWD_OTHER), false);
	assert.equal(JSON.stringify(result).includes(STRANGER), false);
});

/* ------------------------------------------------------------------ *
 * ③ 扫描路径
 * ------------------------------------------------------------------ */

test("★ 扫描路径:成员跨 cwd 被扫到;同 cwd 非成员不扫;非当前子代理成员不扫;当前会话保留", async () => {
	const records = [
		sessionRecord(ME, { cwd: CWD }),
		sessionRecord(MEMBER, { cwd: OTHER_CWD }),
		sessionRecord(SAME_CWD_OTHER, { cwd: CWD }),
		sessionRecord(SUB_MEMBER, { cwd: OTHER_CWD, origin: "subagent" }),
		sessionRecord(STRANGER, { cwd: OTHER_CWD })
	];
	const fake = fakeSessionQuery({
		async searchSessions(request) { fake.calls.searchSessions.push(request); return { items: [] }; },
		async listSessions() { fake.calls.listSessions += 1; return records; },
		async filterEvents(sessionId) {
			fake.calls.filterEvents.push({ sessionId });
			return [{ sessionId, seq: 1, type: "user/message", time: 1000, text: `证书 在 ${sessionId}` }];
		}
	});
	const scope = resolveScope(AGENT, fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER, SUB_MEMBER] } }));
	const result = await searchCorpus(fake.sq, { query: "证书", limit: 5 }, {
		config: CONFIG,
		sessionId: scope.sessionId,
		cwd: scope.cwd,
		workspaceSessionIds: scope.workspaceSessionIds
	});
	assert.equal(result.mode, "scan");
	const scanned = fake.calls.filterEvents.map((call) => call.sessionId);
	assert.ok(scanned.includes(ME), "当前会话保留");
	assert.ok(scanned.includes(MEMBER), "成员跨 cwd 也要扫到");
	assert.equal(scanned.includes(SAME_CWD_OTHER), false, "★ 同 cwd 非成员不扫");
	assert.equal(scanned.includes(STRANGER), false);
	assert.equal(scanned.includes(SUB_MEMBER), false, "★ 非当前子代理成员不扫");
	assert.equal(result.candidates, 2);
	assert.deepEqual(result.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
	assert.deepEqual(fake.calls.searchSessions[0].sessionFilters, [{ kind: "id", values: [ME, MEMBER, SUB_MEMBER] }],
		"扫描回退前的旧索引请求也按成员 id 过滤");
});

test("★ 扫描路径:当前会话本身是子代理时仍保留;非当前子代理成员仍排除", async () => {
	const records = [
		sessionRecord(ME, { cwd: CWD, origin: "subagent" }),
		sessionRecord(MEMBER, { cwd: OTHER_CWD }),
		sessionRecord(SUB_MEMBER, { cwd: OTHER_CWD, origin: "subagent" })
	];
	const fake = fakeSessionQuery({
		async searchSessions(request) { fake.calls.searchSessions.push(request); return { items: [] }; },
		async listSessions() { fake.calls.listSessions += 1; return records; },
		async filterEvents(sessionId) {
			fake.calls.filterEvents.push({ sessionId });
			return [{ sessionId, seq: 1, type: "user/message", time: 1000, text: `证书 ${sessionId}` }];
		}
	});
	const scope = resolveScope(AGENT_SUB, fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER, SUB_MEMBER] } }));
	assert.equal(scope.isSubagent, true);
	const result = await searchCorpus(fake.sq, { query: "证书", limit: 5 }, {
		config: CONFIG,
		sessionId: scope.sessionId,
		cwd: scope.cwd,
		workspaceSessionIds: scope.workspaceSessionIds,
		currentIsSubagent: scope.isSubagent
	});
	const scanned = fake.calls.filterEvents.map((call) => call.sessionId);
	assert.ok(scanned.includes(ME), "★ 当前会话即使是子代理也保留");
	assert.ok(scanned.includes(MEMBER));
	assert.equal(scanned.includes(SUB_MEMBER), false);
	assert.deepEqual(result.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
});

/* ------------------------------------------------------------------ *
 * ④ 接线:recall_history / recall_expand / 命令 / 自动触发
 * ------------------------------------------------------------------ */

test("★ 接线:recall_history 成员模式 —— 请求 global+includeSessionIds、正文范围行含成员数、成员跨 cwd 命中", async () => {
	const documents = [doc(ME, 1), doc(MEMBER, 2), doc(SAME_CWD_OTHER, 3), doc(STRANGER, 4)];
	const { sq } = sqWithDocs(documents);
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [
				sessionHit(ME, 1, { cwd: CWD }),
				sessionHit(MEMBER, 2, { cwd: OTHER_CWD }),
				sessionHit(SAME_CWD_OTHER, 3, { cwd: CWD }),
				sessionHit(STRANGER, 4, { cwd: OTHER_CWD })
			],
			hasMore: false,
			complete: true
		})
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: sq, sessionSearch: service, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "index");
	assert.ok(value.published.text.includes(`范围:当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`), value.published.text);
	assert.ok(value.published.text.includes(MEMBER));
	assert.equal(value.published.text.includes(SAME_CWD_OTHER), false);
	assert.equal(value.published.text.includes(STRANGER), false);
	assert.equal(calls.search.length, 1);
	assert.deepEqual(calls.search[0].query.scope, { kind: "global" });
	assert.deepEqual(calls.search[0].query.includeSessionIds, [ME, MEMBER]);
	assert.equal("paths" in calls.search[0].query, false);
	assert.deepEqual(registry.calls.resolveBySession, [ME]);
});

test("★ 接线:recall_expand 成员(不同 cwd)允许,正文范围行含成员模式", async () => {
	const fake = fakeSessionQuery({
		async filterSessions(filters) {
			fake.calls.filterSessions.push(filters);
			return [sessionRecord(MEMBER, { cwd: OTHER_CWD })];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_expand").execute({ sessionId: MEMBER, seq: 3 }, { agent: AGENT });
	assert.equal(value.ok, true, JSON.stringify(value));
	assert.equal(fake.calls.readEvent.length, 1);
	assert.equal(fake.calls.readEvent[0].sessionId, MEMBER);
	assert.deepEqual(fake.calls.filterSessions[0], [{ kind: "id", values: [MEMBER] }]);
	assert.ok(value.published.text.includes(`范围:当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`), value.published.text);
	assert.ok(value.published.text.includes("seq=3"));
});

test("★★ 接线:recall_expand 同 cwd 非成员(共享 cwd 的其它 workspace)拒绝且不读", async () => {
	const fake = fakeSessionQuery({
		async filterSessions(filters) {
			fake.calls.filterSessions.push(filters);
			// 敌意/真实共享 cwd:记录确实有相同 cwd,但它不在成员集内
			return [sessionRecord(SAME_CWD_OTHER, { cwd: CWD })];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_expand").execute({ sessionId: SAME_CWD_OTHER, seq: 1 }, { agent: AGENT });
	assert.equal(value.ok, false);
	assert.equal(value.error.code, "SESSION_OUT_OF_SCOPE");
	assert.equal(JSON.stringify(value).includes(SAME_CWD_OTHER), false, "★ 不得回显请求的会话 id");
	assert.equal(fake.calls.filterSessions.length, 1, "仍按 id 取记录并本地复筛");
	assert.deepEqual(fake.calls.filterSessions[0], [{ kind: "id", values: [SAME_CWD_OTHER] }]);
	assert.equal(fake.calls.readEvent.length, 0, "★ 拒绝发生在任何读取之前");
	assert.equal(fake.calls.readSurface.length, 0);
	assert.equal(fake.calls.filterEvents.length, 0);
});

test("★ 接线:recall_expand 同 cwd 子代理(非成员)允许", async () => {
	const fake = fakeSessionQuery({
		async filterSessions(filters) {
			fake.calls.filterSessions.push(filters);
			return [sessionRecord(SUB_SAME_CWD, { cwd: CWD, origin: "subagent" })];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_expand").execute({ sessionId: SUB_SAME_CWD, seq: 2 }, { agent: AGENT });
	assert.equal(value.ok, true, JSON.stringify(value));
	assert.equal(fake.calls.readEvent.length, 1);
	assert.equal(fake.calls.readEvent[0].sessionId, SUB_SAME_CWD);
});

test("★ 接线:recall_expand parentSession 为成员的子代理(不同 cwd)允许", async () => {
	const fake = fakeSessionQuery({
		async filterSessions(filters) {
			fake.calls.filterSessions.push(filters);
			return [sessionRecord(SUB_PARENT_MEMBER, { cwd: OTHER_CWD, origin: "subagent", parentSession: MEMBER })];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_expand").execute({ sessionId: SUB_PARENT_MEMBER, seq: 2 }, { agent: AGENT });
	assert.equal(value.ok, true, JSON.stringify(value));
	assert.equal(fake.calls.readEvent.length, 1);
	assert.equal(fake.calls.readEvent[0].sessionId, SUB_PARENT_MEMBER);
});

test("★ 接线:成员模式 cwd 缺失仍按成员集判定;同 cwd 非成员拒绝且不读", async () => {
	// 成员允许(即使 agent 没有 cwd、成员自己 cwd 也不同)
	const fakeOk = fakeSessionQuery({
		async filterSessions() { return [sessionRecord(MEMBER, { cwd: OTHER_CWD })]; }
	});
	const okSetup = fakeCtx({
		sessionQuery: fakeOk.sq,
		workspaceRegistry: fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } })
	});
	apply(okSetup.ctx, {});
	const okValue = await okSetup.tools.get("recall_expand").execute({ sessionId: MEMBER, seq: 1 }, { agent: AGENT_NO_CWD });
	assert.equal(okValue.ok, true, JSON.stringify(okValue));
	assert.equal(fakeOk.calls.readEvent.length, 1);
	assert.ok(okValue.published.text.includes("范围:当前工作区（0.4 工作区成员 2 个会话）"));

	// 非成员即使同 cwd、且 filterSessions 返回了它,也必须拒绝
	const fakeDeny = fakeSessionQuery({
		async filterSessions() { return [sessionRecord(SAME_CWD_OTHER, { cwd: CWD })]; }
	});
	const denySetup = fakeCtx({
		sessionQuery: fakeDeny.sq,
		workspaceRegistry: fakeRegistry({ [ME]: { sessionIds: [ME] } })
	});
	apply(denySetup.ctx, {});
	const denied = await denySetup.tools.get("recall_expand").execute({ sessionId: SAME_CWD_OTHER, seq: 1 }, { agent: AGENT_NO_CWD });
	assert.equal(denied.ok, false);
	assert.equal(denied.error.code, "SESSION_OUT_OF_SCOPE");
	assert.equal(fakeDeny.calls.readEvent.length, 0);
});

test("★ 接线:无 registry 时旧 cwd 行为回归(请求 cwd 过滤器/范围行无成员文案/同 cwd 展开)", async () => {
	const fake = fakeSessionQuery({
		async searchSessions(request) { fake.calls.searchSessions.push(request); return { items: [] }; },
		async listSessions() {
			return [sessionRecord(ME, { cwd: CWD }), sessionRecord(MEMBER, { cwd: CWD })];
		},
		async filterEvents(sessionId) {
			return [{ sessionId, seq: 1, type: "user/message", time: 1, text: `证书 ${sessionId}` }];
		},
		async filterSessions() { return [sessionRecord(MEMBER, { cwd: CWD })]; }
	});
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq });
	apply(ctx, {});
	const hist = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(hist.ok, true);
	assert.equal(hist.mode, "scan");
	assert.deepEqual(fake.calls.searchSessions[0].sessionFilters, [{ kind: "cwd", values: [CWD] }]);
	assert.ok(hist.published.text.includes(`范围:当前工作区 ${CWD}`), hist.published.text);
	assert.equal(hist.published.text.includes("工作区成员"), false);
	const exp = await tools.get("recall_expand").execute({ sessionId: MEMBER, seq: 2 }, { agent: AGENT });
	assert.equal(exp.ok, true, JSON.stringify(exp));
	assert.equal(fake.calls.readEvent.length, 1);
});

test("★ 接线:/recall 命令与自动触发共用成员范围", async () => {
	const { sq } = sqWithDocs([doc(ME, 1), doc(MEMBER, 2)]);
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(MEMBER, 2, { cwd: OTHER_CWD })],
			hasMore: false,
			complete: true
		})
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, commands, listeners } = fakeCtx({
		sessionQuery: sq,
		sessionSearch: service,
		workspaceRegistry: registry
	});
	apply(ctx, {});

	const viaCommand = await commands[0].handler({ rawInput: "证书", agent: AGENT });
	assert.equal(viaCommand.kind, "success", viaCommand.text);
	assert.ok(viaCommand.text.includes(`范围:当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`), viaCommand.text);
	assert.deepEqual(calls.search[0].query.includeSessionIds, [ME, MEMBER]);
	assert.deepEqual(calls.search[0].query.scope, { kind: "global" });

	const before = calls.search.length;
	const trigger = userMessage("大记忆恢复术 证书");
	const decision = { kind: "enter", messages: [trigger] };
	const out = await listeners.get("agent/pre-step")({
		agent: AGENT, turn: 1, step: 1, messages: decision.messages
	}, async () => decision);
	assert.equal(out.messages.length, 2, "触发词命中必须注入回顾");
	assert.ok(out.messages[1].content[0].text.includes("工作区成员 2 个会话"), out.messages[1].content[0].text);
	assert.equal(calls.search.length, before + 1);
	assert.deepEqual(calls.search[before].query.includeSessionIds, [ME, MEMBER]);
	assert.deepEqual(calls.search[before].query.scope, { kind: "global" });
});

/* ------------------------------------------------------------------ *
 * ⑤ workspaceOtherSessions(无关键词/零 shadowed)
 * ------------------------------------------------------------------ */

test("★ 无关键词且零 shadowed:workspaceOtherSessions 成员模式包含其它成员、排除同 cwd 非成员与子代理", async () => {
	const records = [
		sessionRecord(ME, { cwd: CWD }),
		sessionRecord(MEMBER, { cwd: OTHER_CWD }),
		sessionRecord(SAME_CWD_OTHER, { cwd: CWD }),
		sessionRecord(SUB_MEMBER, { cwd: OTHER_CWD, origin: "subagent" }),
		sessionRecord(STRANGER, { cwd: OTHER_CWD })
	];
	const fake = fakeSessionQuery({
		async listSessions() { fake.calls.listSessions += 1; return records; },
		async filterEvents(sessionId) {
			fake.calls.filterEvents.push({ sessionId });
			return [{ sessionId, seq: 1, type: "user/message", time: 1, surface: "current", text: "当前可见" }];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER, SUB_MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_history").execute({}, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "compacted");
	const text = value.published.text;
	assert.ok(text.includes(`范围:当前工作区 ${CWD}（0.4 工作区成员 3 个会话）`), text);
	assert.ok(text.includes("本工作区里另有 1 个会话"), text);
	assert.ok(text.includes(`session=${MEMBER}`), text);
	assert.equal(text.includes(SAME_CWD_OTHER), false, "★ 同 cwd 非成员不得列进其它会话");
	assert.equal(text.includes(SUB_MEMBER), false, "★ 非当前子代理不得列进其它会话");
	assert.equal(text.includes(STRANGER), false);
});

test("★ 成员模式 cwd 缺失:无关键词仍列出成员会话(workspaceOtherSessions 不依赖 cwd)", async () => {
	const fake = fakeSessionQuery({
		async listSessions() {
			fake.calls.listSessions += 1;
			return [sessionRecord(ME, { cwd: CWD }), sessionRecord(MEMBER, { cwd: OTHER_CWD })];
		},
		async filterEvents(sessionId) {
			fake.calls.filterEvents.push({ sessionId });
			return [{ sessionId, seq: 1, type: "user/message", time: 1, surface: "current", text: "当前可见" }];
		}
	});
	const registry = fakeRegistry({ [ME]: { sessionIds: [ME, MEMBER] } });
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq, workspaceRegistry: registry });
	apply(ctx, {});
	const value = await tools.get("recall_history").execute({}, { agent: AGENT_NO_CWD });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "compacted");
	assert.ok(value.published.text.includes("范围:当前工作区（0.4 工作区成员 2 个会话）"), value.published.text);
	assert.ok(value.published.text.includes("本工作区里另有 1 个会话"), value.published.text);
	assert.ok(value.published.text.includes(`session=${MEMBER}`), value.published.text);
});

/* ------------------------------------------------------------------ *
 * ⑥ 工具描述范围表述(≤500 字符)
 * ------------------------------------------------------------------ */

test("工具描述:范围表述同步为 0.4 工作区成员/创建目录回退/收窄当前会话,且 ≤500 字符", () => {
	assert.ok(HISTORY_DESCRIPTION.length <= 500, `HISTORY_DESCRIPTION ${HISTORY_DESCRIPTION.length} > 500`);
	assert.ok(EXPAND_DESCRIPTION.length <= 500, `EXPAND_DESCRIPTION ${EXPAND_DESCRIPTION.length} > 500`);
	assert.ok(HISTORY_DESCRIPTION.includes("按工作区成员"));
	assert.ok(HISTORY_DESCRIPTION.includes("未归属时按创建目录"));
	assert.ok(HISTORY_DESCRIPTION.includes("收窄为只读当前会话"));
	assert.ok(EXPAND_DESCRIPTION.includes("按工作区成员"));
	assert.ok(EXPAND_DESCRIPTION.includes("未归属时按创建目录"));
	assert.ok(EXPAND_DESCRIPTION.includes("当前工作区"));
});

/* ------------------------------------------------------------------ *
 * ⑦ 审计补充:Workspace.getSessionHeaders 过滤非当前子代理成员
 * ------------------------------------------------------------------ */

/** 带 headers 的 0.4 Workspace 假对象(账本含子代理成员)。 */
function workspaceWithHeaders({ headersThrows = false } = {}) {
	return {
		id: "ws-1",
		sessionIds: [ME, MEMBER, SUB_MEMBER, "sess-legacy-subagent"],
		getSessionHeaders() {
			if (headersThrows) throw new Error("headers boom");
			return [
				{ id: ME, cwd: CWD },
				{ id: MEMBER, cwd: OTHER_CWD },
				{ id: SUB_MEMBER, cwd: OTHER_CWD, origin: "subagent" },
				// 旧形态:origin 缺失 + delegationDepth>0,isSubagentHeader 认它是子代理
				{ id: "sess-legacy-subagent", cwd: CWD, delegationDepth: 1 }
			];
		}
	};
}

test("★ resolveScope:用 getSessionHeaders 排除非当前子代理成员;当前子代理保留;headers 异常回退原始成员", () => {
	const scope = resolveScope(AGENT, fakeRegistry({ [ME]: workspaceWithHeaders() }));
	assert.deepEqual(scope.workspaceSessionIds, [ME, MEMBER], "★ 可识别子代理成员不在范围/请求内");
	assert.equal(
		scopeText(scope, ME),
		`当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`,
		"★ 范围行计数只算可检索成员"
	);

	const currentSub = resolveScope(AGENT_SUB, fakeRegistry({
		[ME]: {
			sessionIds: [ME, MEMBER, SUB_MEMBER],
			getSessionHeaders: () => [
				{ id: ME, cwd: CWD, origin: "subagent" },
				{ id: MEMBER, cwd: OTHER_CWD },
				{ id: SUB_MEMBER, cwd: OTHER_CWD, origin: "subagent" }
			]
		}
	}));
	assert.deepEqual(currentSub.workspaceSessionIds, [ME, MEMBER], "★ 当前会话自己是子代理时仍保留");
	assert.equal(currentSub.isSubagent, true);

	const headersBroken = resolveScope(AGENT, fakeRegistry({ [ME]: workspaceWithHeaders({ headersThrows: true }) }));
	assert.deepEqual(headersBroken.workspaceSessionIds, [ME, MEMBER, SUB_MEMBER, "sess-legacy-subagent"],
		"headers 抛错时退回账本原始成员,不丢成员也不崩");
});

test("★ 成员含子代理:索引请求/本地复筛/扫描/旧索引一致排除非当前子代理(含旧 delegationDepth 形态)", async () => {
	const registry = fakeRegistry({ [ME]: workspaceWithHeaders() });
	const scope = resolveScope(AGENT, registry);
	assert.deepEqual(scope.workspaceSessionIds, [ME, MEMBER]);
	const docs = [
		doc(ME, 1), doc(MEMBER, 2), doc(SUB_MEMBER, 3), doc("sess-legacy-subagent", 4), doc(SAME_CWD_OTHER, 5)
	];

	// 0.4 索引(敌意 provider 把被排除的子代理成员也塞回来,本地按成员集拒绝)
	{
		const { service, calls } = fakeSessionSearch({
			onSearch: () => ({
				items: [
					sessionHit(ME, 1), sessionHit(MEMBER, 2, { cwd: OTHER_CWD }),
					sessionHit(SUB_MEMBER, 3, { cwd: OTHER_CWD }), sessionHit("sess-legacy-subagent", 4, { cwd: CWD }),
					sessionHit(SAME_CWD_OTHER, 5, { cwd: CWD })
				],
				hasMore: false,
				complete: true
			})
		});
		const { sq } = sqWithDocs(docs);
		const out = await searchCorpus(sq, { query: "证书", limit: 5 }, {
			config: CONFIG, sessionId: scope.sessionId, cwd: scope.cwd,
			workspaceSessionIds: scope.workspaceSessionIds, sessionSearch: service
		});
		assert.equal(out.mode, "index");
		assert.deepEqual(calls.search[0].query.includeSessionIds, [ME, MEMBER], "★ includeSessionIds 不含非当前子代理/非成员");
		assert.deepEqual(out.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
		for (const forbidden of [SUB_MEMBER, "sess-legacy-subagent", SAME_CWD_OTHER]) {
			assert.equal(JSON.stringify(out).includes(forbidden), false, `不得泄漏 ${forbidden}`);
		}
	}

	// 扫描 + 旧索引回退:同判据
	{
		const records = [
			sessionRecord(ME, { cwd: CWD }),
			sessionRecord(MEMBER, { cwd: OTHER_CWD }),
			sessionRecord(SUB_MEMBER, { cwd: OTHER_CWD, origin: "subagent" }),
			sessionRecord("sess-legacy-subagent", { cwd: CWD, origin: "subagent" }),
			sessionRecord(SAME_CWD_OTHER, { cwd: CWD })
		];
		const fake = fakeSessionQuery({
			async searchSessions(request) { fake.calls.searchSessions.push(request); return { items: [] }; },
			async listSessions() { fake.calls.listSessions += 1; return records; },
			async filterEvents(sessionId) {
				fake.calls.filterEvents.push({ sessionId });
				return [{ sessionId, seq: 1, type: "user/message", time: 1, surface: "current", text: "证书 正文" }];
			}
		});
		const out = await searchCorpus(fake.sq, { query: "证书", limit: 5 }, {
			config: CONFIG, sessionId: scope.sessionId, cwd: scope.cwd, workspaceSessionIds: scope.workspaceSessionIds
		});
		assert.equal(out.mode, "scan");
		assert.deepEqual(fake.calls.searchSessions[0].sessionFilters, [{ kind: "id", values: [ME, MEMBER] }]);
		assert.deepEqual(fake.calls.filterEvents.map((call) => call.sessionId).sort(), [ME, MEMBER].sort());
		assert.deepEqual(out.hits.map((hit) => hit.sessionId).sort(), [ME, MEMBER].sort());
		assert.equal(out.candidates, 2);
	}
});

test("★ 直接调用 buildSearchRequest/buildSessionSearchQuery/scopeText 传成员列表也会补当前会话", () => {
	const req = buildSearchRequest({ query: "x" }, CONFIG, { sessionId: ME, cwd: CWD, sessionIds: [MEMBER] });
	assert.deepEqual(req.sessionFilters, [{ kind: "id", values: [MEMBER, ME] }]);
	const built = buildSessionSearchQuery({ query: "x" }, CONFIG, {
		sessionId: ME, cwd: CWD, workspaceSessionIds: [MEMBER]
	}, { enabled: true, indexedFields: ["prompt", "response"], maxLimit: 100 });
	assert.equal(built.kind, "workspace");
	assert.deepEqual(built.request.includeSessionIds, [MEMBER, ME]);
	assert.deepEqual(built.request.scope, { kind: "global" });
	assert.equal(scopeText({ sessionId: ME, cwd: CWD, workspaceSessionIds: [MEMBER] }),
		`当前工作区 ${CWD}（0.4 工作区成员 2 个会话）`);
});

test("★ registry.resolveBySession 读取抛错 → resolveScope 安全回退 cwd,不变成员模式", () => {
	const registry = {};
	Object.defineProperty(registry, "resolveBySession", {
		get() { throw new Error("property getter boom"); }
	});
	const scope = resolveScope(AGENT, registry);
	assert.equal(scope.sessionId, ME);
	assert.equal(scope.cwd, CWD);
	assert.equal("workspaceSessionIds" in scope, false);
	assert.equal(scopeText(scope, ME), `当前工作区 ${CWD}`);
});
