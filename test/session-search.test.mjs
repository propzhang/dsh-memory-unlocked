/**
 * 0.4 迁移回归:`ctx.sessionSearch` 索引路径(优先) + 旧 `sq.searchSessions` 回退 + 扫描兜底。
 *
 * 新接口与旧接口的语义差异决定了这里要钉住的不变量:
 *   · 跨会话搜索是**会话级**命中(每会话一个代表 match),scope 按 cwd 精确匹配,
 *     过滤由调用方负责 ⇒ 本地 inScope 复筛 + origins 排除子代理 + fields 排除 title;
 *   · 命中仍必须补读完整事件后才能返回(redact/自命中/自有回顾过滤都不绕过);
 *   · 当前会话自己是子代理时必须用 searchSession 单独补回(当前会话永不排除);
 *   · cwd 未知时只查当前会话(searchSession),绝不发起跨会话/全局检索;
 *   · complete:false / hasMore / 取消 / 回退 都要如实反映,不得冒充完整结论。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SESSION_SEARCH_EVENT_FIELDS, buildSessionSearchQuery, searchCorpus } from "../lib/search.js";
import { normalizeConfig, renderHistoryBody } from "../lib/recall.js";
import { apply } from "../lib/index.js";
import { fakeCtx, fakeSessionQuery, sessionRecord, userMessage } from "./helpers.mjs";

const CONFIG = normalizeConfig();
const CWD = "C:\\work";
const ME = "me";
const OTHER = "other-same-cwd";
const OUT = "other-workspace";
const FIELDS = ["prompt", "response", "thinking", "tool-call", "tool-result"];

/** 0.4 `SessionSearchSessionHit` 形状(跨会话:每会话一个代表 match)。 */
function sessionHit(sessionId, seq, { cwd = CWD, createdAt = 100, field = "response", time = 1000 + seq, snippet = "片段" } = {}) {
	return {
		sessionId,
		...(cwd === null || cwd === undefined ? {} : { cwd }),
		createdAt,
		match: { field, seq, time, snippet, highlights: [] }
	};
}

/** 0.4 `SessionSearchMatch` 形状(单会话 searchSession 的 items)。 */
function matchItem(seq, { field = "response", time = 1000 + seq, snippet = "片段" } = {}) {
	return { field, seq, time, snippet, highlights: [] };
}

/** 假 `ctx.sessionSearch`;记录 capabilities/search/searchSession 调用。 */
function fakeSessionSearch({
	enabled = true,
	indexedFields = ["title", "prompt", "response", "thinking", "tool-call", "tool-result"],
	maxLimit = 100,
	onSearch,
	onSearchSession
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
			if (onSearchSession !== undefined) return onSearchSession(query, options);
			return { sessionId: query.sessionId, items: [], hasMore: false, complete: true };
		}
	};
	return { service, calls };
}

function doc(sessionId, seq, text, { type = "assistant/message", time = 1000 + seq } = {}) {
	return { sessionId, seq, type, time, surface: "current", text };
}

/** 假 sessionQuery:filterEvents 按 seq 精确返回已备好的完整事件。 */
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

/** 假 sessionQuery:旧 searchSessions 返回指定命中;filterEvents 按 seq 返回完整事件。 */
function legacySq(hits, docs) {
	const fake = fakeSessionQuery({
		async searchSessions(request) {
			fake.calls.searchSessions.push(request);
			return { items: hits };
		},
		async filterEvents(sessionId, filters) {
			fake.calls.filterEvents.push({ sessionId, filters });
			const seq = Array.isArray(filters) && filters[0]?.kind === "seq" ? filters[0].from : undefined;
			return docs.filter((d) => d.sessionId === sessionId && (seq === undefined || d.seq === seq));
		}
	});
	return fake;
}

test("★ 0.4 索引路径:优先走 ctx.sessionSearch,请求范围/字段正确,命中补读后才返回", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [
				sessionHit(ME, 5, { field: "prompt", snippet: "摘要" }),
				sessionHit(OTHER, 9, { field: "response", snippet: "摘要2" }),
				sessionHit(OUT, 1, { cwd: "D:\\elsewhere", snippet: "范围外" }),
				sessionHit("no-cwd", 2, { cwd: null, snippet: "无cwd" })
			],
			hasMore: false,
			complete: true
		})
	});
	const docs = [
		doc(ME, 5, "证书 历史命中 当前会话", { type: "user/message" }),
		doc(OTHER, 9, "证书 历史命中 同工作区", { type: "assistant/message" })
	];
	const { sq, calls: sqCalls } = sqWithDocs(docs);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-search");
	assert.equal(out.degraded, undefined);
	assert.equal(out.error, undefined);
	assert.deepEqual(out.hits.map((hit) => hit.sessionId), [ME, OTHER], "★ 范围外/无 cwd 的命中被本地 inScope 丢弃");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [5, 9]);
	assert.deepEqual(out.hits.map((hit) => hit.type), ["user/message", "assistant/message"], "真实事件类型来自补读的完整事件");
	assert.deepEqual(out.hits.map((hit) => hit.time), [1005, 1009], "真实事件时间来自补读的完整事件");
	assert.ok(out.hits[0].snippet.includes("证书"));
	assert.ok(out.hits.every((hit) => hit.verified === true));
	assert.equal(out.inspected, 2, "索引路径的 inspected 按会话去重");
	assert.equal(calls.search.length, 1);
	const { query, options } = calls.search[0];
	assert.equal(query.query, "证书");
	assert.equal(query.limit, 5);
	assert.deepEqual(query.fields, FIELDS);
	assert.deepEqual(query.scope, { kind: "workspace", paths: [CWD] });
	assert.deepEqual(query.origins, [null, "side", "rewind"], "★ 索引层排除 subagent,保留 side/rewind");
	assert.equal("includeSessionIds" in query, false);
	assert.deepEqual(options, { signal: undefined, preferContentExcerpt: true });
	assert.equal(sqCalls.searchSessions.length, 0, "★ 新路径可用时不得再打旧索引");
	assert.equal(sqCalls.listSessions, 0, "索引命中就不该扫描");
	assert.equal(sqCalls.filterEvents.length, 2, "★ 每个命中都要补读完整事件");
	assert.equal(JSON.stringify(out).includes(OUT), false, "范围外会话 id 不得进入返回结构");
	assert.equal(JSON.stringify(out).includes("no-cwd"), false);
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	assert.ok(body.includes("模式:索引命中"));
	assert.ok(body.includes("索引命中涉及 2 个会话"));
	assert.ok(body.includes("相关度 DESC"));
	assert.ok(body.includes("不是按时间"));
	assert.equal(body.includes("match_count"), false, "新索引的排序规则不得再说成 match_count");
});

test("★ 等价性:同一批事件经 sessionSearch 路径与旧 searchSessions 路径返回相同命中", async () => {
	const docs = [
		doc(ME, 5, "证书 alpha", { type: "user/message" }),
		doc(OTHER, 9, "证书 beta", { type: "assistant/message", time: 2000 })
	];
	const legacy = legacySq(
		[legacyHit(ME, 5, { type: "user/message" }), legacyHit(OTHER, 9, { type: "assistant/message" })],
		docs
	);
	const legacyOut = await searchCorpus(legacy.sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD });
	const { service } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(ME, 5, { field: "prompt" }), sessionHit(OTHER, 9, { field: "response" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = sqWithDocs(docs);
	const migrated = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(legacyOut.mode, "index");
	assert.equal(migrated.mode, "index");
	assert.equal(legacyOut.backend, "session-query");
	assert.equal(migrated.backend, "session-search");
	const pick = (hits) => hits.map(({ sessionId, seq, type, time, snippet, verified }) => ({ sessionId, seq, type, time, snippet, verified }));
	assert.deepEqual(pick(migrated.hits), pick(legacyOut.hits),
		"★ sessionId/seq/type/time/脱敏片段与旧路径逐项一致");
	assert.equal(migrated.inspected, legacyOut.inspected);
	const legacyBody = renderHistoryBody({ ...legacyOut, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	const migratedBody = renderHistoryBody({ ...migrated, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	assert.ok(legacyBody.includes("match_count"));
	assert.ok(migratedBody.includes("相关度 DESC"));
});

test("回退:sessionSearch 未启用时走旧 sq.searchSessions(不报错、不扫描)", async () => {
	const { service, calls } = fakeSessionSearch({ enabled: false });
	const { sq, calls: sqCalls } = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-query");
	assert.equal(out.degraded, undefined);
	assert.equal(calls.search.length, 0, "未启用时不得调用 sessionSearch.search");
	assert.equal(calls.searchSession.length, 0);
	assert.equal(sqCalls.searchSessions.length, 1, "旧索引路径接手");
	assert.equal(sqCalls.listSessions, 0);
});

test("回退:sessionSearch 抛错(如 SESSION_SEARCH_INDEX_FAILED)→ 旧索引仍可用则成功,不标降级扫描", async () => {
	const error = Object.assign(new Error("session search index failed"), { code: "SESSION_SEARCH_INDEX_FAILED" });
	const { service } = fakeSessionSearch({ onSearch() { throw error; } });
	const { sq, calls: sqCalls } = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-query");
	assert.equal(out.error, undefined, "旧索引成功时不得残留'官方服务报错'");
	assert.equal(out.degraded, "sessionSearch 索引不可用,已回退旧 sessionQuery 索引");
	assert.equal(out.hits.length, 1);
	assert.equal(sqCalls.searchSessions.length, 1);
	assert.equal(sqCalls.listSessions, 0);
});

test("回退:sessionSearch 与旧索引都失败 → 扫描兜底并保留主错误码", async () => {
	const newError = Object.assign(new Error("session search index failed"), { code: "SESSION_SEARCH_INDEX_FAILED" });
	const legacyError = Object.assign(new Error("search disabled"), { code: "SESSION_QUERY_SEARCH_DISABLED" });
	const { service } = fakeSessionSearch({ onSearch() { throw newError; } });
	const { sq } = fakeSessionQuery({
		async searchSessions() { throw legacyError; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents(sessionId) { return [doc(sessionId, 7, "扫描兜底命中", { type: "user/message" })]; }
	});
	const out = await searchCorpus(sq, { query: "x", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "scan");
	assert.ok(out.degraded.includes("索引检索失败"));
	assert.ok(out.error.includes("SESSION_SEARCH_INDEX_FAILED"), "主索引错误码必须原样带出");
	assert.equal(out.hits.length, 1);
	assert.equal(out.hits[0].seq, 7);
});

test("回退:后端只索引 title / capabilities 抛错 ⇒ 新路径不可用,走旧索引(不请求 title-only 命中)", async () => {
	const titleOnly = fakeSessionSearch({
		indexedFields: ["title"],
		onSearch() { throw new Error("不得以 title-only 字段发起检索"); }
	});
	const legacy1 = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out1 = await searchCorpus(legacy1.sq, { query: "证书" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: titleOnly.service });
	assert.equal(out1.mode, "index");
	assert.equal(out1.backend, "session-query");
	assert.equal(titleOnly.calls.search.length, 0, "没有可索引的事件字段时不得请求(否则 title 命中没有 seq)");
	assert.equal(legacy1.calls.searchSessions.length, 1);

	const brokenCaps = {
		capabilities() { throw new Error("capabilities broke"); },
		async search() { throw new Error("不得调用"); },
		async searchSession() { throw new Error("不得调用"); }
	};
	const legacy2 = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out2 = await searchCorpus(legacy2.sq, { query: "证书" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: brokenCaps });
	assert.equal(out2.mode, "index");
	assert.equal(out2.backend, "session-query");
	assert.equal(legacy2.calls.searchSessions.length, 1);
});

test("★ cwd 未知:只走单会话 searchSession(更窄),绝不调用跨会话 search", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch() { throw new Error("cwd 未知时不得发起跨会话/全局检索"); },
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			items: [matchItem(3, { field: "prompt" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq, calls: sqCalls } = sqWithDocs([doc(ME, 3, "证书 当前会话", { type: "user/message" })]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, sessionSearch: service });
	assert.equal(calls.search.length, 0, "★ 没有 cwd 时不得调用跨会话 search");
	assert.equal(calls.searchSession.length, 1);
	assert.equal(calls.searchSession[0].query.sessionId, ME);
	assert.deepEqual(calls.searchSession[0].query.fields, FIELDS);
	assert.equal(calls.searchSession[0].query.limit, 5);
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-search");
	assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq, hit.type]), [[ME, 3, "user/message"]]);
	assert.equal(sqCalls.searchSessions.length, 0);
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME } });
	assert.ok(body.includes("范围:仅当前会话 me(未拿到工作目录,已收窄)"));
});

test("★ 单会话 searchSession 返回别的会话 id → 不采用,回退扫描且不泄露该 id", async () => {
	const { service } = fakeSessionSearch({
		onSearchSession: () => ({
			sessionId: OTHER,
			cwd: CWD,
			items: [matchItem(4)],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = fakeSessionQuery({ async listSessions() { return []; } });
	const out = await searchCorpus(sq, { query: "x" }, { config: CONFIG, sessionId: ME, sessionSearch: service });
	assert.equal(out.mode, "scan");
	assert.equal(out.hits.length, 0);
	assert.equal(JSON.stringify(out).includes(OTHER), false, "敌意/错位后端返回的会话 id 不得出现");
});

test("★ 当前会话自己是子代理:索引查询排除子代理的同时用 searchSession 补回当前会话", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(OTHER, 9, { field: "response" }), sessionHit(ME, 5, { field: "prompt" })],
			hasMore: false,
			complete: true
		}),
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			cwd: CWD,
			items: [matchItem(7, { field: "prompt" })],
			hasMore: false,
			complete: true
		})
	});
	const docs = [
		doc(ME, 7, "子代理会话历史", { type: "user/message" }),
		doc(OTHER, 9, "普通会话历史", { type: "assistant/message" })
	];
	const { sq } = sqWithDocs(docs);
	const out = await searchCorpus(sq, { query: "历史", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
	});
	assert.equal(calls.search.length, 1);
	assert.deepEqual(calls.search[0].query.origins, [null, "side", "rewind"]);
	assert.equal(calls.searchSession.length, 1);
	assert.equal(calls.searchSession[0].query.sessionId, ME);
	assert.equal(calls.searchSession[0].query.limit, 1, "当前会话只补最佳一条");
	assert.equal(out.mode, "index");
	assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq]), [[ME, 7], [OTHER, 9]],
		"★ 当前会话补回且排最前;跨会话结果里的 ME 不重复");
	assert.equal(out.inspected, 2);
});

test("★ complete:false 与 hasMore:true 如实披露,不冒充完整结论", async () => {
	const { service } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(ME, 5, { field: "response" })],
			hasMore: true,
			complete: false
		})
	});
	const { sq } = sqWithDocs([doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书", limit: 1 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.incomplete, true);
	assert.equal(out.indexHasMore, true);
	assert.ok(out.degraded.includes("索引尚未覆盖全部会话历史"));
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	assert.ok(body.includes("索引尚未覆盖全部会话历史"));
	assert.ok(body.includes("还有更多匹配会话未列出"));
});

test("★ 取消:预取消不调用 sessionSearch;SESSION_SEARCH_ABORTED 视为中止而非降级", async () => {
	const controller = new AbortController();
	controller.abort();
	const { service, calls } = fakeSessionSearch({ onSearch() { throw new Error("预取消不得调用 search"); } });
	const { sq, calls: sqCalls } = legacySq([], []);
	const out = await searchCorpus(sq, { query: "x" }, {
		config: CONFIG, sessionId: ME, cwd: CWD, signal: controller.signal, sessionSearch: service
	});
	assert.equal(out.mode, "aborted");
	assert.equal(out.truncatedReason, "abort");
	assert.equal(calls.search.length, 0);
	assert.equal(calls.searchSession.length, 0);
	assert.equal(sqCalls.searchSessions.length, 0, "预取消不得回退旧索引");
	assert.equal(sqCalls.listSessions, 0, "预取消不得扫描");

	const abortError = Object.assign(new Error("search aborted"), { code: "SESSION_SEARCH_ABORTED" });
	const second = fakeSessionSearch({ onSearch() { throw abortError; } });
	const { sq: sq2, calls: sqCalls2 } = legacySq([], []);
	const out2 = await searchCorpus(sq2, { query: "x" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: second.service });
	assert.equal(out2.mode, "aborted");
	assert.equal(out2.truncatedReason, "abort");
	assert.equal(sqCalls2.searchSessions.length, 0, "新索引报中止后不得再回退旧索引");
	assert.equal(sqCalls2.listSessions, 0, "中止不得继续扫描");
});

test("★ 新索引路径同样过自命中/自有回顾过滤:命中被丢弃后回退扫描", async () => {
	const { service } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(ME, 7, { field: "tool-call" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq, calls } = fakeSessionQuery({
		async filterEvents(sessionId, filters) {
			const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
			if (seq === 7) {
				// 本插件自己那次调用留下的 tool/call:含查询词,必须整条丢弃
				return [doc(sessionId, 7, "recall_history\n{\"query\":\"zzz-nonexistent\"}", { type: "tool/call" })];
			}
			return [];
		},
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; }
	});
	const out = await searchCorpus(sq, { query: "zzz-nonexistent" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "scan");
	assert.equal(out.hits.length, 0, "★ 编造词不得因命中自己的工具调用而显得被找到");
	assert.ok(out.degraded.includes("索引没有可用命中"));
	assert.equal(out.candidates, 1, "丢弃后必须走扫描兜底(候选取自 listSessions)");
	assert.equal(out.inspected, 1);
});

test("buildSessionSearchQuery:按 capabilities 夹 limit、只取已索引的事件字段、无 cwd 时不发跨会话查询", () => {
	assert.deepEqual([...SESSION_SEARCH_EVENT_FIELDS], FIELDS);
	const caps = { enabled: true, indexedFields: ["title", "prompt", "response"], maxLimit: 3 };
	const built = buildSessionSearchQuery({ query: "  证书  ", limit: 10 }, CONFIG, { sessionId: ME, cwd: CWD }, caps);
	assert.equal(built.kind, "workspace");
	assert.equal(built.query, "证书");
	assert.equal(built.limit, 3, "不得超过 capabilities().maxLimit");
	assert.deepEqual(built.fields, ["prompt", "response"], "按固定顺序只取已索引的非 title 字段");
	assert.deepEqual(built.request.scope, { kind: "workspace", paths: [CWD] });
	assert.equal(built.request.limit, 3);
	assert.deepEqual(built.request.origins, [null, "side", "rewind"]);
	const noCwd = buildSessionSearchQuery({ query: "x", limit: 2 }, CONFIG, { sessionId: ME }, caps);
	assert.equal(noCwd.kind, "session");
	assert.deepEqual(Object.keys(noCwd.request).sort(), ["fields", "limit", "query", "sessionId"]);
	assert.equal(noCwd.request.sessionId, ME);
	const noEvents = buildSessionSearchQuery({ query: "x" }, CONFIG, { sessionId: ME, cwd: CWD }, { enabled: true, indexedFields: ["title"], maxLimit: 3 });
	assert.deepEqual(noEvents.fields, []);
});

test("★ 接线:apply 把 ctx.sessionSearch 透传到 recall_history 与 agent/pre-step,正文显示新索引规则", async () => {
	const { sq } = sqWithDocs([doc(ME, 5, "证书 历史命中", { type: "assistant/message" })]);
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(ME, 5, { field: "response" })],
			hasMore: false,
			complete: true
		})
	});
	const agent = { id: ME, session: { header: { id: ME, cwd: CWD, createdAt: 1, isSeeded: false } } };
	const { ctx, tools, listeners } = fakeCtx({ sessionQuery: sq, sessionSearch: service });
	apply(ctx, {});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "index");
	assert.ok(value.published.text.includes("模式:索引命中"));
	assert.ok(value.published.text.includes("相关度 DESC"));
	assert.equal(value.published.text.includes("降级"), false, "新索引命中不应降级");
	assert.equal(calls.search.length, 1);
	assert.deepEqual(calls.search[0].query.scope, { kind: "workspace", paths: [CWD] });
	assert.deepEqual(calls.search[0].query.fields, FIELDS);
	// 自动触发路径同样走 sessionSearch
	const beforeAuto = calls.search.length;
	const trigger = userMessage("大记忆恢复术 证书");
	const decision = { kind: "enter", messages: [trigger] };
	const out = await listeners.get("agent/pre-step")({ agent, turn: 1, step: 1, messages: decision.messages }, async () => decision);
	assert.equal(out.messages.length, 2, "触发词命中必须注入回顾");
	assert.ok(calls.search.length > beforeAuto, "pre-step 自动回顾也应走 ctx.sessionSearch");
	assert.ok(out.messages[1].content[0].text.includes("相关度 DESC"));
	assert.equal(out.messages[1].content[0].text.includes("降级"), false, "自动回顾同样不应降级");
});
