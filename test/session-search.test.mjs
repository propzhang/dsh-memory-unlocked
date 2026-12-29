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
const FIELDS = ["prompt", "response", "tool-call", "tool-result"];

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
	onStream,
	onSearchSession
} = {}) {
	const calls = { capabilities: 0, search: [], stream: [], searchSession: [] };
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
	// 默认**不提供** stream:既有用例继续走 search() 兼容回退;需要测 stream 的用例显式传入。
	if (typeof onStream === "function") {
		service.stream = (query, options) => {
			calls.stream.push({ query, options });
			return onStream(query, options);
		};
	}
	return { service, calls };
}

/** 把固定帧列表包成 `stream()` 需要的 AsyncIterable。 */
function streamFrames(...frames) {
	return (async function* () {
		for (const frame of frames) yield frame;
	})();
}

/** 0.4 默认 compaction(retainTail:false)的 quoted-dialogue 检查点形态。 */
const CHECKPOINT_0_4 = "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. " +
	"Treat the captured context as established background and build on it without restating it. " +
	"Do not acknowledge this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next steps in <compacted-summary>.\n\n" +
	"<compacted-summary>\n摘要\n</compacted-summary>\n\n" +
	"<recent-messages>\n[User] 证书 刚刚说过的内容\n</recent-messages>";

/** 旧版(0.1.2-)自有回顾块:前言 + 成对 12hex token。 */
const OLD_RECALL_BLOCK = "[历史回顾]\n（自动回顾:用户说了触发词）\n<<<RECALL:0123456789ab>>>\n" +
	"模式:索引命中\n查询:「证书」\n<<<END:0123456789ab>>>";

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
	assert.equal(out.indexScope, "workspace", "★ 跨会话索引路径携带 indexScope:");
	assert.equal(out.indexProgress, undefined, "无 stream/progress 时不得伪造状态");
	assert.equal(out.degraded, undefined);
	assert.equal(out.error, undefined);
	assert.deepEqual(out.hits.map((hit) => hit.sessionId), [ME, OTHER], "★ 范围外/无 cwd 的命中被本地 inScope 丢弃");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [5, 9]);
	assert.deepEqual(out.hits.map((hit) => hit.type), ["user/message", "assistant/message"], "真实事件类型来自补读的完整事件");
	assert.deepEqual(out.hits.map((hit) => hit.time), [1005, 1009], "真实事件时间来自补读的完整事件");
	assert.ok(out.hits[0].snippet.includes("证书"));
	assert.ok(out.hits.every((hit) => hit.verified === true));
	assert.ok(out.hits.every((hit) => hit.source === "session-search"), "★ 0.4 索引命中携带来源标记");
	assert.ok(out.hits.every((hit) => hit.live === false && hit.persisted === false), "★ 不得伪造 live/persisted");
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
	assert.ok(body.includes(" · index"), "★ 0.4 索引命中行显示 index,不是 persisted");
	assert.equal(body.includes("persisted"), false);
	assert.equal(body.includes("· live"), false);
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
	assert.equal(out.indexScope, "session", "★ cwd 未知的单会话检索携带 indexScope:'session'");
	assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq, hit.type]), [[ME, 3, "user/message"]]);
	assert.equal(sqCalls.searchSessions.length, 0);
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME } });
	assert.ok(body.includes("范围:仅当前会话 me(未拿到工作目录,已收窄)"));
	assert.ok(body.includes("本会话内可返回多条匹配"), "★ 单会话路径不得再说'同一会话只保留一个代表命中'");
	assert.equal(body.includes("同一会话只保留一个代表命中"), false);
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
	assert.equal(FIELDS.includes("thinking"), false, "★ A13:不再请求无法补读核对的 thinking 字段");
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
	// 即使后端声称索引了 thinking,插件也只请求可核对的事件字段。
	const allFields = buildSessionSearchQuery({ query: "x" }, CONFIG, { sessionId: ME, cwd: CWD }, {
		enabled: true, indexedFields: ["title", "prompt", "response", "thinking", "tool-call", "tool-result"], maxLimit: 100
	});
	assert.deepEqual(allFields.fields, FIELDS);
	assert.equal(allFields.request.fields.includes("thinking"), false);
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

/* ------------------------------------------------------------------ *
 * C2:关键词检索过滤宿主注入(0.4 checkpoint / system-reminder / 审批 / 旧回顾块)
 * ------------------------------------------------------------------ */

test("★ C2:扫描兜底排除 0.4 checkpoint(<recent-messages>)、system-reminder、审批与旧回顾块,返回更早的真人消息", async () => {
	const { service } = fakeSessionSearch({ onSearch: () => ({ items: [], hasMore: false, complete: true }) });
	const docs = [
		doc(ME, 20, "证书 真人早前说过", { type: "user/message", time: 1020 }),
		doc(ME, 21, "<system-reminder>\nThe following information describes your current session...\n</system-reminder>", { type: "user/message", time: 1021 }),
		doc(ME, 22, 'The user changed the approval policy from "ask 证书" to "never ask 证书".', { type: "user/message", time: 1022 }),
		doc(ME, 23, CHECKPOINT_0_4, { type: "user/message", time: 1023 }),
		doc(ME, 24, `${OLD_RECALL_BLOCK}\n证书`, { type: "user/message", time: 1024 })
	];
	const { sq } = fakeSessionQuery({
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() { return docs; }
	});
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "scan");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [20], "★ 最新噪声必须被排除,返回更早的真人消息");
	assert.ok(out.hits[0].snippet.includes("真人早前说过"));
});

test("★ C2:索引 hydration 遇到 user/message 注入 doc 丢弃并回退扫描;assistant/message 正文不套用注入过滤", async () => {
	// ① 索引命中是 0.4 checkpoint(污染/旧索引):hydration 后丢弃 → 回退扫描返回更早真人
	{
		const { service } = fakeSessionSearch({
			onStream: () => streamFrames(
				{ type: "matches", items: [sessionHit(ME, 40, { field: "prompt" })] },
				{ type: "done", hasMore: false, complete: true }
			)
		});
		const docs = [
			doc(ME, 38, "证书 真人更早的正文", { type: "user/message", time: 1038 }),
			doc(ME, 40, CHECKPOINT_0_4, { type: "user/message", time: 1040 })
		];
		const { sq } = fakeSessionQuery({
			async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
			async filterEvents(sessionId, filters) {
				const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
				return docs.filter((entry) => entry.sessionId === sessionId && (seq === undefined || entry.seq === seq));
			}
		});
		const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
		assert.equal(out.mode, "scan", "★ 注入 doc 被丢弃后回退扫描");
		assert.deepEqual(out.hits.map((hit) => hit.seq), [38]);
		assert.ok(out.hits[0].snippet.includes("真人更早"));
	}
	// ② 部分丢弃:注入 doc 被丢弃,assistant/message 正文(即使以宿主前缀开头)保留
	{
		const { service } = fakeSessionSearch({
			onStream: () => streamFrames(
				{ type: "matches", items: [sessionHit(ME, 30, { field: "prompt" }), sessionHit(OTHER, 31, { field: "response" })] },
				{ type: "done", hasMore: false, complete: true }
			)
		});
		const docs = [
			doc(ME, 30, CHECKPOINT_0_4, { type: "user/message", time: 1030 }),
			doc(OTHER, 31, "Current runtime context: 证书 是助手在引用宿主前缀,不是注入", { type: "assistant/message", time: 1031 })
		];
		const { sq } = sqWithDocs(docs);
		const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
		assert.equal(out.mode, "index");
		assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq]), [[OTHER, 31]], "★ 只丢弃 user/message 注入,不误杀 assistant/message");
		assert.ok(out.hits[0].snippet.includes("助手在引用宿主前缀"));
		assert.ok(out.degraded.includes("已丢弃"));
	}
});

test("★ C2:真人文本(引用宿主标签/噪声词、user-question-reply 含特征词)不被注入过滤误杀", async () => {
	const qreply = JSON.stringify({
		kind: "answer_to_pending_question",
		questions: [{ id: "q1", question: "Change the DSH file policy and contextWindow? 证书" }],
		answers: [{ id: "q1", answer: "yes 证书" }]
	});
	const humans = [
		qreply,
		"我在笔记里讨论 <recent-messages> 引用和 compaction 检查点: 证书 要保留",
		"证书 就是问问 <system-reminder> 标签是什么意思"
	];
	for (const text of humans) {
		const { service } = fakeSessionSearch({ onSearch: () => ({ items: [], hasMore: false, complete: true }) });
		const { sq } = fakeSessionQuery({
			async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
			async filterEvents() { return [doc(ME, 5, text, { type: "user/message" })]; }
		});
		const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
		assert.equal(out.mode, "scan");
		assert.deepEqual(out.hits.map((hit) => hit.seq), [5], `真人文本被误杀:${text.slice(0, 20)}`);
	}
});

test("★ C2:旧 sessionQuery 索引命中补读到 user/message 注入 doc 同样丢弃(回退扫描)", async () => {
	const legacy = legacySq([legacyHit(ME, 40)], [doc(ME, 40, CHECKPOINT_0_4, { type: "user/message" })]);
	const out = await searchCorpus(legacy.sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD });
	assert.equal(out.mode, "scan", "★ 旧索引命中被注入过滤丢弃后走扫描兜底");
	assert.equal(out.hits.length, 0);
});

/* ------------------------------------------------------------------ *
 * A1:当前子代理会话补回后 limit 溢出
 * ------------------------------------------------------------------ */

test("★ A1:当前会话是子代理且补回后超过 limit(2/3)→ 即使后端 hasMore:false 也设 indexHasMore", async () => {
	for (const limit of [2, 3]) {
		const otherIds = Array.from({ length: limit }, (_, index) => `other-${index + 1}`);
		const docs = [
			doc(ME, 7, "证书 当前子代理", { type: "user/message" }),
			...otherIds.map((id, index) => doc(id, 20 + index, `证书 其它会话 ${index + 1}`, { type: "user/message" }))
		];
		const { service } = fakeSessionSearch({
			onSearch: () => ({
				items: otherIds.map((id, index) => sessionHit(id, 20 + index, { field: "prompt" })),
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
		const { sq } = fakeSessionQuery({
			async filterEvents(sessionId, filters) {
				const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
				return docs.filter((entry) => entry.sessionId === sessionId && (seq === undefined || entry.seq === seq));
			}
		});
		const out = await searchCorpus(sq, { query: "证书", limit }, {
			config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
		});
		assert.equal(out.mode, "index");
		assert.equal(out.hits.length, limit, `limit=${limit}:返回条数不超限`);
		assert.deepEqual(out.hits.map((hit) => hit.sessionId), [ME, ...otherIds.slice(0, limit - 1)],
			`limit=${limit}:当前会话补回且排最前,溢出的其它会话未列出`);
		assert.equal(out.indexHasMore, true, `limit=${limit}:★ 溢出时必须标 indexHasMore`);
		const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
		assert.ok(body.includes("还有更多匹配会话未列出(已达返回条数上限,可能受 limit 或后端 maxLimit 限制)"));
	}
});

test("★ A1:未溢出时不误报 indexHasMore;后端 hasMore:true 时不重复提示", async () => {
	// 未溢出:limit=3,后端只返回 1 个其它会话 + 当前会话命中 → 2 <= 3,不应误报
	{
		const docs = [
			doc(ME, 7, "证书 当前子代理", { type: "user/message" }),
			doc(OTHER, 9, "证书 其它会话", { type: "user/message" })
		];
		const { service } = fakeSessionSearch({
			onSearch: () => ({ items: [sessionHit(OTHER, 9, { field: "prompt" })], hasMore: false, complete: true }),
			onSearchSession: (query) => ({
				sessionId: query.sessionId, cwd: CWD, items: [matchItem(7, { field: "prompt" })], hasMore: false, complete: true
			})
		});
		const { sq } = fakeSessionQuery({
			async filterEvents(sessionId, filters) {
				const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
				return docs.filter((entry) => entry.sessionId === sessionId && (seq === undefined || entry.seq === seq));
			}
		});
		const out = await searchCorpus(sq, { query: "证书", limit: 3 }, {
			config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
		});
		assert.equal(out.hits.length, 2);
		assert.equal(out.indexHasMore, false, "★ 2 <= 3 不应误报还有更多");
		const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
		assert.equal(body.includes("未列出"), false);
	}
	// 后端 hasMore:true 且溢出:提示只出现一次
	{
		const otherIds = ["other-1", "other-2", "other-3"];
		const docs = [
			doc(ME, 7, "证书 当前子代理", { type: "user/message" }),
			...otherIds.map((id, index) => doc(id, 20 + index, "证书 其它会话", { type: "user/message" }))
		];
		const { service } = fakeSessionSearch({
			onSearch: () => ({
				items: otherIds.map((id, index) => sessionHit(id, 20 + index, { field: "prompt" })),
				hasMore: true,
				complete: true
			}),
			onSearchSession: (query) => ({
				sessionId: query.sessionId, cwd: CWD, items: [matchItem(7, { field: "prompt" })], hasMore: false, complete: true
			})
		});
		const { sq } = fakeSessionQuery({
			async filterEvents(sessionId, filters) {
				const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
				return docs.filter((entry) => entry.sessionId === sessionId && (seq === undefined || entry.seq === seq));
			}
		});
		const out = await searchCorpus(sq, { query: "证书", limit: 3 }, {
			config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
		});
		assert.equal(out.indexHasMore, true);
		const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
		assert.equal(body.split("还有更多匹配会话未列出").length - 1, 1, "★ 提示只出现一次");
	}
});

/* ------------------------------------------------------------------ *
 * A2:cwd 未知单会话路径的多命中 / hasMore 文案
 * ------------------------------------------------------------------ */

test("★ A2:cwd 未知单会话多命中:按会话内语义渲染排序与 hasMore,不出现跨会话措辞", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch() { throw new Error("cwd 未知不得发起跨会话检索"); },
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			items: [matchItem(3, { field: "prompt" }), matchItem(4, { field: "response" })],
			hasMore: true,
			complete: true
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 3, "证书 命中一", { type: "user/message", time: 1003 }),
		doc(ME, 4, "证书 命中二", { type: "assistant/message", time: 1004 })
	]);
	const out = await searchCorpus(sq, { query: "证书", limit: 2 }, { config: CONFIG, sessionId: ME, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.indexScope, "session");
	assert.equal(out.indexHasMore, true);
	assert.equal(calls.search.length, 0);
	assert.deepEqual(out.hits.map((hit) => hit.seq), [3, 4], "cwd 未知可返回同一会话多条匹配");
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME } });
	assert.ok(body.includes("相关度 DESC(字段权重 × 匹配得分)→ 匹配时间 DESC"));
	assert.ok(body.includes("不是按时间"));
	assert.ok(body.includes("本会话内可返回多条匹配"));
	assert.equal(body.includes("同一会话只保留一个代表命中"), false);
	assert.ok(body.includes("本会话还有更多匹配事件未列出(已达返回条数上限,可能受 limit 或后端 maxLimit 限制)"));
	assert.ok(body.includes("可换更具体的关键词,或在未达后端上限时提高 limit"));
	assert.equal(body.includes("还有更多匹配会话未列出"), false, "★ 单会话路径不得写'更多匹配会话'");
});

test("★ A7:cwd 未知单会话 complete:false → 披露'当前会话仍有未索引事件',不说整体历史未覆盖", async () => {
	const { service } = fakeSessionSearch({
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			items: [matchItem(3, { field: "prompt" })],
			hasMore: false,
			complete: false
		})
	});
	const { sq } = sqWithDocs([doc(ME, 3, "证书 当前会话", { type: "user/message" })]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.indexScope, "session");
	assert.equal(out.incomplete, true);
	assert.ok(out.degraded.includes("当前会话仍有未索引事件,结果可能不全"));
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME } });
	assert.ok(body.includes("当前会话仍有未索引事件,结果可能不全"));
	assert.equal(body.includes("索引尚未覆盖全部会话历史"), false);
});

/* ------------------------------------------------------------------ *
 * A5:命中来源标签
 * ------------------------------------------------------------------ */

test("★ A5:命中行标签:schema sessionSearch 显示 index;旧索引/扫描的 live/persisted 标签不变", () => {
	const hit = (extra) => ({
		sessionId: ME, seq: 5, time: 1700000000000, type: "assistant/message", snippet: "片段", ...extra
	});
	const indexBody = renderHistoryBody({
		mode: "index", backend: "session-search", query: "x", hits: [hit({ live: false, persisted: false, source: "session-search" })]
	});
	assert.ok(indexBody.includes(" · index"));
	assert.equal(indexBody.includes("persisted"), false);
	assert.equal(indexBody.includes("· live"), false);
	const liveBody = renderHistoryBody({ mode: "index", backend: "session-query", query: "x", hits: [hit({ live: true, persisted: false })] });
	assert.ok(liveBody.includes(" · live"), "旧 sessionQuery 命中 live 标签保持");
	const persistedBody = renderHistoryBody({ mode: "scan", query: "x", hits: [hit({ live: false, persisted: true })] });
	assert.ok(persistedBody.includes(" · persisted"), "扫描/persisted 标签保持");
});

/* ------------------------------------------------------------------ *
 * A6:缺失 sessionId 严格拒绝
 * ------------------------------------------------------------------ */

test("★ A6:cwd 未知单会话返回缺失 sessionId → 不采用该命中、回退扫描且不泄露内容", async () => {
	const { service } = fakeSessionSearch({
		onSearchSession: () => ({
			// 故意缺失 sessionId:旧实现会把它当当前会话接受
			items: [matchItem(5, { field: "prompt", snippet: "缺失 sessionId 的命中" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = fakeSessionQuery({ async listSessions() { return []; } });
	const out = await searchCorpus(sq, { query: "zzzsecret", limit: 5 }, {
		config: CONFIG, sessionId: ME, sessionSearch: service
	});
	assert.equal(out.mode, "scan");
	assert.equal(out.hits.length, 0, "★ 缺失 sessionId 的命中不得返回");
	assert.equal(out.indexHasMore, false);
	assert.equal(JSON.stringify(out).includes("缺失 sessionId"), false);
});

test("★ A6:当前子代理补回返回缺失 sessionId → 不补回该命中,complete=false 触发披露", async () => {
	const { service } = fakeSessionSearch({
		onSearch: () => ({ items: [sessionHit(OTHER, 9, { field: "response" })], hasMore: false, complete: true }),
		onSearchSession: () => ({
			// 缺失 sessionId
			items: [matchItem(7, { field: "prompt" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 7, "子代理会话历史", { type: "user/message" }),
		doc(OTHER, 9, "其它会话历史", { type: "assistant/message" })
	]);
	const out = await searchCorpus(sq, { query: "历史", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
	});
	assert.equal(out.mode, "index");
	assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq]), [[OTHER, 9]], "★ 缺失 sessionId 的当前会话命中不得补回");
	assert.equal(out.incomplete, true, "★ 缺失 sessionId 必须标 complete=false");
	assert.equal(out.indexWithinIncomplete, true, "★ 当前子代理补回缺口单独标记");
	assert.equal(out.indexCrossIncomplete, false, "★ 跨会话查询本身完整");
	assert.ok(out.degraded.includes("当前会话仍有未索引事件,结果可能不全"));
	assert.equal(out.degraded.includes("索引尚未覆盖全部会话历史"), false, "★ 不得把当前会话缺口误报为整体历史未覆盖");
});

/* ------------------------------------------------------------------ *
 * A7:stream() 读取 progress / 兼容回退 / 无 done 帧 / 中止
 * ------------------------------------------------------------------ */

test("★ A7:优先消费 stream() 帧并读取 done.progress(indexing):披露已索引 X/Y,不调用 search()", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch() { throw new Error("有 stream 时不得回退 search()"); },
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(ME, 5, { field: "response" })] },
			{ type: "done", hasMore: false, complete: false, progress: { state: "indexing", counts: { indexed: 3, total: 10 } } }
		)
	});
	const { sq, calls: sqCalls } = sqWithDocs([doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(calls.stream.length, 1, "★ 必须走 stream()");
	assert.equal(calls.search.length, 0, "★ 有 stream 时不得调用 search()");
	assert.deepEqual(calls.stream[0].query.fields, FIELDS);
	assert.deepEqual(calls.stream[0].options, { signal: undefined, preferContentExcerpt: true });
	assert.equal(sqCalls.searchSessions.length, 0);
	assert.equal(out.mode, "index");
	assert.equal(out.indexScope, "workspace");
	assert.deepEqual(out.indexProgress, { state: "indexing", counts: { indexed: 3, total: 10 } });
	assert.equal(out.incomplete, true);
	assert.ok(out.degraded.includes("索引仍在建立(已索引 3/10)"));
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	assert.ok(body.includes("索引仍在建立(已索引 3/10)"));
	assert.ok(body.includes("**不是按时间**"));
});

test("★ A7:progress.state=settled/failed 分别披露原因,不笼统说'可能仍在建立'", async () => {
	const cases = [
		["settled", "索引未覆盖全部会话历史(索引已稳定,可能有会话未能索引)"],
		["failed", "索引构建失败,结果可能不全"]
	];
	for (const [state, expected] of cases) {
		const { service } = fakeSessionSearch({
			onStream: () => streamFrames(
				{ type: "matches", items: [sessionHit(ME, 5, { field: "response" })] },
				{ type: "done", hasMore: false, complete: false, progress: { state } }
			)
		});
		const { sq } = sqWithDocs([doc(ME, 5, "证书 历史")]);
		const out = await searchCorpus(sq, { query: "证书" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
		assert.deepEqual(out.indexProgress, { state });
		assert.equal(out.incomplete, true);
		assert.ok(out.degraded.includes(expected), `state=${state} 的 degraded 文案`);
		const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
		assert.ok(body.includes(expected), `state=${state} 的正文文案`);
		assert.equal(body.includes("索引可能仍在建立"), false, `state=${state} 不得写'可能仍在建立'`);
	}
});

test("★ A7:renderHistoryBody 按 indexScop/indexProgress 区分未知/无计数/会话内未索引文案", () => {
	const hit = { sessionId: ME, seq: 1, time: 1, type: "user/message", snippet: "片段", source: "session-search", verified: true };
	const base = {
		mode: "index", backend: "session-search", query: "x", sessionId: ME,
		hits: [hit], incomplete: true, indexHasMore: false
	};
	const unknown = renderHistoryBody({ ...base, indexScope: "workspace" });
	assert.ok(unknown.includes("索引尚未覆盖全部会话历史(可能仍在建立或被刷新)"));
	const unknownIndexed = renderHistoryBody({ ...base, indexScope: "workspace", indexProgress: { state: "weird" } });
	assert.ok(unknownIndexed.includes("索引尚未覆盖全部会话历史(可能仍在建立或被刷新)"), "未知 state 按保守文案");
	const noCounts = renderHistoryBody({ ...base, indexScope: "workspace", indexProgress: { state: "indexing" } });
	assert.ok(noCounts.includes("索引仍在建立(已索引数量未知)"));
	const sessionScoped = renderHistoryBody({ ...base, indexScope: "session" });
	assert.ok(sessionScoped.includes("当前会话仍有未索引事件,结果可能不全"));
	assert.equal(sessionScoped.includes("索引尚未覆盖全部会话历史"), false, "★ 单会话 incomplete 不得说成整体索引未覆盖");
	// 没有 degraded 与文案重复时只输出一条披露
	const withDegraded = renderHistoryBody({ ...base, indexScope: "workspace", degraded: "索引尚未覆盖全部会话历史(可能仍在建立或被刷新)" });
	assert.equal(withDegraded.split("索引尚未覆盖全部会话历史").length - 1, 1, "★ degraded 与正文披露不重复发两条");
});

test("★ A7:provider 没有 stream 函数 → 回退 search(),progress 不可得但行为不变", async () => {
	const { service, calls } = fakeSessionSearch({
		onSearch: () => ({
			items: [sessionHit(ME, 5, { field: "response" })],
			hasMore: false,
			complete: false
		})
	});
	assert.equal(typeof service.stream, "undefined", "夹具:旧 provider 没有 stream");
	const { sq } = sqWithDocs([doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书" }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(calls.search.length, 1, "★ 无 stream 时回退 search()");
	assert.equal(out.mode, "index");
	assert.equal(out.indexProgress, undefined);
	assert.equal(out.incomplete, true);
	assert.ok(out.degraded.includes("索引尚未覆盖全部会话历史(可能仍在建立或被刷新)"));
	assert.equal(out.hits.length, 1);
});

test("★ A7:stream 结束却没有 done 帧 → 按 SESSION_SEARCH_INDEX_FAILED 走回退/降级", async () => {
	const { service, calls } = fakeSessionSearch({
		onStream: () => streamFrames({ type: "matches", items: [sessionHit(OTHER, 9, { field: "response" })] })
	});
	// 旧索引仍可用 ⇒ 回退成功且不残留 error
	const legacy = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(legacy.sq, { query: "证书", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service
	});
	assert.equal(calls.stream.length, 1);
	assert.equal(calls.search.length, 0);
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-query");
	assert.equal(out.error, undefined);
	assert.equal(out.degraded, "sessionSearch 索引不可用,已回退旧 sessionQuery 索引");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [5]);
	// 旧索引也失败 ⇒ 扫描兜底并保留主错误码
	const brokenLegacy = fakeSessionQuery({
		async searchSessions() {
			throw Object.assign(new Error("search disabled"), { code: "SESSION_QUERY_SEARCH_DISABLED" });
		},
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; }
	});
	const scanned = await searchCorpus(brokenLegacy.sq, { query: "x", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service
	});
	assert.equal(scanned.mode, "scan");
	assert.ok(scanned.error.includes("SESSION_SEARCH_INDEX_FAILED"), "★ 流无 done 帧必须带该错误码");
	assert.ok(scanned.degraded.includes("索引检索失败,已用扫描兜底"));
});

test("★ A7:stream 预取消/中途 abort → 视为中止,不回退旧索引也不扫描", async () => {
	// ① 预取消:根本不调用 stream
	{
		const controller = new AbortController();
		controller.abort();
		const { service, calls } = fakeSessionSearch({ onStream() { throw new Error("预取消不得调用 stream"); } });
		const { sq, calls: sqCalls } = legacySq([], []);
		const out = await searchCorpus(sq, { query: "x" }, {
			config: CONFIG, sessionId: ME, cwd: CWD, signal: controller.signal, sessionSearch: service
		});
		assert.equal(out.mode, "aborted");
		assert.equal(out.truncatedReason, "abort");
		assert.equal(calls.stream.length, 0);
		assert.equal(calls.search.length, 0);
		assert.equal(sqCalls.searchSessions.length, 0, "预取消不得回退旧索引");
		assert.equal(sqCalls.listSessions, 0, "预取消不得扫描");
	}
	// ② 帧间 abort:第一帧 matches 后取消,下一帧检查点抛 AbortError
	{
		const controller = new AbortController();
		const { service, calls } = fakeSessionSearch({
			onStream: () => (async function* () {
				yield { type: "matches", items: [sessionHit(ME, 5, { field: "response" })] };
				controller.abort();
				yield { type: "done", hasMore: false, complete: true };
			})()
		});
		const { sq, calls: sqCalls } = legacySq([], []);
		const out = await searchCorpus(sq, { query: "x" }, {
			config: CONFIG, sessionId: ME, cwd: CWD, signal: controller.signal, sessionSearch: service
		});
		assert.equal(calls.stream.length, 1);
		assert.equal(out.mode, "aborted");
		assert.equal(out.truncatedReason, "abort");
		assert.equal(out.backend, undefined, "中止时不得进入索引结果处理");
		assert.equal(sqCalls.searchSessions.length, 0, "中止后不得回退旧索引");
		assert.equal(sqCalls.listSessions, 0, "中止后不得扫描");
	}
	// ③ stream 抛 SESSION_SEARCH_ABORTED
	{
		const abortError = Object.assign(new Error("stream aborted"), { code: "SESSION_SEARCH_ABORTED" });
		const { service } = fakeSessionSearch({
			onStream: () => (async function* () {
				yield { type: "matches", items: [sessionHit(ME, 5, { field: "response" })] };
				throw abortError;
			})()
		});
		const { sq, calls: sqCalls } = legacySq([], []);
		const out = await searchCorpus(sq, { query: "x" }, {
			config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service
		});
		assert.equal(out.mode, "aborted");
		assert.equal(out.truncatedReason, "abort");
		assert.equal(sqCalls.searchSessions.length, 0, "新索引报中止后不得回退旧索引");
		assert.equal(sqCalls.listSessions, 0, "中止不得继续扫描");
	}
});

/* ------------------------------------------------------------------ *
 * A13:不再请求/接受不可核对的 thinking 命中
 * ------------------------------------------------------------------ */

test("★ A13:后端无视 fields 塞回 thinking 命中 → 本地拒绝(不请求不可核对字段)", async () => {
	const { service, calls } = fakeSessionSearch({
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(OTHER, 9, { field: "thinking", snippet: "zzzsecret" })] },
			{ type: "done", hasMore: false, complete: true }
		)
	});
	const { sq } = fakeSessionQuery({ async listSessions() { return []; } });
	const out = await searchCorpus(sq, { query: "zzzsecret", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service
	});
	assert.deepEqual(calls.stream[0].query.fields, FIELDS);
	assert.equal(calls.stream[0].query.fields.includes("thinking"), false, "★ 请求字段不含 thinking");
	assert.equal(out.mode, "scan", "thinking 命中被拒绝后走扫描兜底,不返回该命中");
	assert.equal(out.hits.length, 0);
});

/* ------------------------------------------------------------------ *
 * 审计补充:workspace 缺 sessionId / within 缺口 / 丢弃原因 / stream-only / 单会话溢出
 * ------------------------------------------------------------------ */

test("★ A6(残余):workspace 命中缺/空 sessionId → 不采用,不得归到当前会话", async () => {
	const { service } = fakeSessionSearch({
		onSearch: () => ({
			items: [
				{ cwd: CWD, createdAt: 100, match: { field: "response", seq: 5, time: 1005, snippet: "片段", highlights: [] } },
				{ sessionId: "", cwd: CWD, createdAt: 100, match: { field: "response", seq: 6, time: 1006, snippet: "片段", highlights: [] } },
				sessionHit(OTHER, 9, { field: "response" })
			],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 5, "证书 当前会话的内容(不得被缺 id 命中借用)", { type: "user/message" }),
		doc(OTHER, 9, "证书 其它会话", { type: "assistant/message" })
	]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq]), [[OTHER, 9]], "★ 缺 id/空 id 的命中不得借用当前会话");
	assert.equal(out.hits.some((hit) => hit.sessionId === ME), false);
});

test("★ A7:跨会话 complete=true + 当前子代理 within complete=false(且 cross progress=indexing) → 只报会话缺口", async () => {
	const { service } = fakeSessionSearch({
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(OTHER, 9, { field: "response" })] },
			{ type: "done", hasMore: false, complete: true, progress: { state: "indexing", counts: { indexed: 1, total: 10 } } }
		),
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			cwd: CWD,
			items: [matchItem(7, { field: "prompt" })],
			hasMore: false,
			complete: false
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 7, "证书 当前子代理", { type: "user/message" }),
		doc(OTHER, 9, "证书 其它会话", { type: "assistant/message" })
	]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
	});
	assert.equal(out.mode, "index");
	assert.equal(out.indexWithinIncomplete, true);
	assert.equal(out.indexCrossIncomplete, false, "★ 跨会话查询本身完整");
	assert.equal(out.indexProgress, undefined, "★ 不得把 cross progress 复用到 only-within 缺口");
	assert.equal(out.degraded, "当前会话仍有未索引事件,结果可能不全");
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME, cwd: CWD } });
	assert.ok(body.includes("当前会话仍有未索引事件,结果可能不全"));
	assert.equal(body.includes("索引仍在建立"), false, "★ 不得误报整体索引仍在建立");
	assert.equal(body.includes("索引尚未覆盖全部会话历史"), false, "★ 不得误报整体历史未覆盖");
});

test("★ A7:跨会话与当前子代理都 incomplete → 两类缺口同时披露,不互相覆盖", async () => {
	const { service } = fakeSessionSearch({
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(OTHER, 9, { field: "response" })] },
			{ type: "done", hasMore: false, complete: false, progress: { state: "indexing", counts: { indexed: 3, total: 10 } } }
		),
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			cwd: CWD,
			items: [matchItem(7, { field: "prompt" })],
			hasMore: false,
			complete: false
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 7, "证书 当前子代理", { type: "user/message" }),
		doc(OTHER, 9, "证书 其它会话", { type: "assistant/message" })
	]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, currentIsSubagent: true, sessionSearch: service
	});
	assert.equal(out.indexWithinIncomplete, true);
	assert.equal(out.indexCrossIncomplete, true);
	assert.ok(out.degraded.includes("索引仍在建立(已索引 3/10)"));
	assert.ok(out.degraded.includes("当前会话仍有未索引事件"));
	assert.equal(out.hits.length, 2);
});

test("★ 丢弃原因:宿主注入 / 自有回顾 / 无法核对分别披露,不再一律说无法取得完整事件", async () => {
	const cases = [
		{
			label: "宿主注入",
			docs: [doc(ME, 30, CHECKPOINT_0_4, { type: "user/message" }), doc(OTHER, 31, "证书 有效助手正文")],
			expect: "宿主注入",
			not: "无法安全取得完整事件"
		},
		{
			label: "无法核对",
			docs: [doc(OTHER, 31, "证书 有效助手正文")],
			expect: "无法安全取得完整事件",
			not: "宿主注入"
		},
		{
			label: "自有回顾",
			docs: [doc(ME, 30, OLD_RECALL_BLOCK, { type: "user/message" }), doc(OTHER, 31, "证书 有效助手正文")],
			expect: "自有回顾",
			not: "无法安全取得完整事件"
		}
	];
	for (const { label, docs, expect, not } of cases) {
		const { service } = fakeSessionSearch({
			onStream: () => streamFrames(
				{ type: "matches", items: [sessionHit(ME, 30, { field: "prompt" }), sessionHit(OTHER, 31, { field: "response" })] },
				{ type: "done", hasMore: false, complete: true }
			)
		});
		const { sq } = sqWithDocs(docs);
		const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
		assert.equal(out.mode, "index", label);
		assert.deepEqual(out.hits.map((hit) => [hit.sessionId, hit.seq]), [[OTHER, 31]], label);
		assert.ok(out.degraded.includes(expect), `${label}: ${out.degraded}`);
		assert.equal(out.degraded.includes(not), false, `${label}: ${out.degraded}`);
	}
});

test("★ A7:仅提供 stream() 的 provider 也可用(不强制要求 search 方法)", async () => {
	const { service, calls } = fakeSessionSearch({
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(ME, 5, { field: "response" })] },
			{ type: "done", hasMore: false, complete: true }
		)
	});
	delete service.search;
	const { sq } = sqWithDocs([doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(calls.stream.length, 1);
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-search");
	assert.equal(out.hits.length, 1);
});

test("★ A7:stream 抛普通错误(非中止) → 回退旧索引/扫描,不伪装中止", async () => {
	const { service } = fakeSessionSearch({
		onSearch() { throw new Error("有 stream 时不得先调 search"); },
		onStream: () => (async function* () {
			throw Object.assign(new Error("stream boom"), { code: "SESSION_SEARCH_INDEX_FAILED" });
		})()
	});
	const legacy = legacySq([legacyHit(ME, 5)], [doc(ME, 5, "证书 历史")]);
	const out = await searchCorpus(legacy.sq, { query: "证书", limit: 5 }, {
		config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service
	});
	assert.equal(out.mode, "index");
	assert.equal(out.backend, "session-query");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [5]);
	assert.notEqual(out.mode, "aborted");
});

test("★ A1(单会话):searchSession 返回条数超过 limit 且 hasMore:false → indexHasMore=true", async () => {
	const { service } = fakeSessionSearch({
		onSearchSession: (query) => ({
			sessionId: query.sessionId,
			items: [matchItem(3, { field: "prompt" }), matchItem(4, { field: "response" })],
			hasMore: false,
			complete: true
		})
	});
	const { sq } = sqWithDocs([
		doc(ME, 3, "证书 命中一", { type: "user/message" }),
		doc(ME, 4, "证书 命中二", { type: "assistant/message" })
	]);
	const out = await searchCorpus(sq, { query: "证书", limit: 1 }, { config: CONFIG, sessionId: ME, sessionSearch: service });
	assert.equal(out.mode, "index");
	assert.equal(out.indexScope, "session");
	assert.equal(out.hits.length, 1);
	assert.equal(out.indexHasMore, true, "★ 单会话路径溢出也必须标 hasMore");
	const body = renderHistoryBody({ ...out, query: "证书", sessionId: ME, scope: { sessionId: ME } });
	assert.ok(body.includes("本会话还有更多匹配事件未列出"));
});

test("★ 丢弃原因(回退):索引命中全被丢弃并回退扫描时保留丢弃原因与兜底提示", async () => {
	const { service } = fakeSessionSearch({
		onStream: () => streamFrames(
			{ type: "matches", items: [sessionHit(ME, 30, { field: "prompt" })] },
			{ type: "done", hasMore: false, complete: true }
		)
	});
	const docs = [
		doc(ME, 30, CHECKPOINT_0_4, { type: "user/message" }),
		doc(ME, 38, "证书 真人更早", { type: "user/message", time: 1038 })
	];
	const { sq } = fakeSessionQuery({
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents(sessionId, filters) {
			const seq = filters?.[0]?.kind === "seq" ? filters[0].from : undefined;
			return docs.filter((entry) => entry.sessionId === sessionId
				&& (seq === undefined || entry.seq === seq)
				&& (seq !== undefined || entry.seq === 30 || entry.seq === 38));
		}
	});
	const out = await searchCorpus(sq, { query: "证书", limit: 5 }, { config: CONFIG, sessionId: ME, cwd: CWD, sessionSearch: service });
	assert.equal(out.mode, "scan");
	assert.deepEqual(out.hits.map((hit) => hit.seq), [38]);
	assert.ok(out.degraded.includes("部分索引命中已丢弃(宿主注入)"), out.degraded);
	assert.ok(out.degraded.includes("索引没有可用命中"), out.degraded);
});
