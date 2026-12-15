/**
 * 取消/中止语义回归(P1-1 + 实施后审计 M1):
 * 宿主的 agent.cancel(cause) 会以 AgentCancelCause 普通对象(或 Error/字符串)
 * 作为 signal.reason 抛出,不是只有 AbortError。所有工具路径都必须:
 *   · 报 SESSION_QUERY_CANCELLED(不是 OUT_OF_SCOPE / FAILED / UNKNOWN);
 *   · 不继续读取;
 *   · 不把 signal.reason/error.message 等调用方数据带进发布文本。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";
import { fakeCtx, fakeSessionQuery, sessionRecord } from "./helpers.mjs";

const ME = "sess-cancel";
const OTHER = "sess-cancel-other";
const CWD = "C:\\work";
const AGENT = { id: ME, session: { header: { id: ME, cwd: CWD } } };
const CANCELLED = "本次回顾已被取消";

function run(tool, args, signal, overrides = {}) {
	const fake = fakeSessionQuery(overrides);
	const fixture = fakeCtx({ sessionQuery: fake.sq });
	apply(fixture.ctx, {});
	return { value: fixture.tools.get(tool).execute(args, { agent: AGENT, signal }), calls: fake.calls };
}

function assertCancelled(value, marker) {
	assert.equal(value.ok, false);
	assert.equal(value.error.code, "SESSION_QUERY_CANCELLED", `应报取消,实际 ${value.error.code}`);
	assert.ok(value.published.text.includes(CANCELLED), "取消固定文案");
	if (marker) {
		assert.equal(JSON.stringify(value).includes(marker), false, `取消原因/错误消息不得回显:${marker}`);
	}
	assert.equal(JSON.stringify(value).includes("[object Object]"), false, "不得发布 [object Object]");
}

test("★ filterSessions 以 AgentCancelCause 取消:recall_expand 报 CANCELLED 且不回显对象", async () => {
	const controller = new AbortController();
	const cause = { kind: "user" };
	const { value, calls } = run("recall_expand", { sessionId: OTHER, seq: 1 }, controller.signal, {
		async filterSessions() {
			controller.abort(cause);
			throw cause;
		}
	});
	const resolved = await value;
	assertCancelled(resolved, undefined);
	assert.equal(calls.readEvent.length, 0, "取消后不得读取目标会话");
});

test("★ filterSessions 以 Error/字符串 reason 取消:不回显 reason 文本", async () => {
	for (const marker of ["MARKER-SECRET-FILTER-ERR", "MARKER-SECRET-FILTER-STR"]) {
		const controller = new AbortController();
		const cause = marker.endsWith("-ERR") ? new Error(marker) : marker;
		const { value, calls } = run("recall_expand", { sessionId: OTHER, seq: 1 }, controller.signal, {
			async filterSessions() {
				controller.abort(cause);
				throw cause;
			}
		});
		const resolved = await value;
		assertCancelled(resolved, marker);
		assert.equal(calls.readEvent.length, 0);
	}
});

test("★ filterSessions 先取消再返回空/匹配列表(race):不得误报 OUT_OF_SCOPE", async () => {
	for (const list of [[], [sessionRecord(OTHER, { cwd: CWD })]]) {
		const controller = new AbortController();
		const { value, calls } = run("recall_expand", { sessionId: OTHER, seq: 1 }, controller.signal, {
			async filterSessions() {
				controller.abort({ kind: "hook", reason: "MARKER-SECRET-HOOK" });
				return list;
			}
		});
		const resolved = await value;
		assertCancelled(resolved, "MARKER-SECRET-HOOK");
		assert.equal(calls.readEvent.length, 0, "取消竞态下也不得继续读取");
	}
});

test("★ readEvent 取消(AgentCancelCause / 字符串 / SESSION_QUERY_ABORTED):统一报 CANCELLED 且不回显", async () => {
	const cases = [
		["agent-cause", { kind: "user" }, "MARKER-SECRET-READ-CAUSE"],
		["error-reason", new Error("MARKER-SECRET-READ-ERR"), "MARKER-SECRET-READ-ERR"],
		["string-reason", "MARKER-SECRET-READ-STR", "MARKER-SECRET-READ-STR"],
		["session-query-aborted", Object.assign(new Error("MARKER-SECRET-READ-SQ"), { name: "SessionQueryError", code: "SESSION_QUERY_ABORTED" }), "MARKER-SECRET-READ-SQ"]
	];
	for (const [label, cause, marker] of cases) {
		const controller = new AbortController();
		let readCalls = 0;
		const { value } = run("recall_expand", { sessionId: ME, seq: 1 }, controller.signal, {
			async readEvent() {
				readCalls += 1;
				controller.abort(cause);
				throw cause;
			}
		});
		const resolved = await value;
		assertCancelled(resolved, marker);
		assert.equal(readCalls, 1, `${label}: readEvent 确实被调用了一次`);
	}
});

test("★ recall_history 预取消:compacted 路径报 CANCELLED 且不读取、不回显 reason", async () => {
	const controller = new AbortController();
	controller.abort(new Error("MARKER-SECRET-PRE"));
	let reads = 0;
	const { value, calls } = run("recall_history", {}, controller.signal, {
		async filterEvents() { reads += 1; return []; }
	});
	const resolved = await value;
	assertCancelled(resolved, "MARKER-SECRET-PRE");
	assert.equal(reads, 0, "预取消不得读取历史");
	assert.equal(calls.searchSessions.length, 0, "预取消不得搜索索引");
});

test("★ recall_history 预取消(query 路径):保持部分结果语义(ok:true aborted),不回显 reason", async () => {
	const controller = new AbortController();
	controller.abort(new Error("MARKER-SECRET-PRE-QUERY"));
	const { value } = run("recall_history", { query: "x" }, controller.signal, {
		async searchSessions() { return { items: [] }; }
	});
	const resolved = await value;
	assert.equal(resolved.ok, true, "已有部分结果的查询路径保持 ok:true + 未完成标注");
	assert.equal(resolved.mode, "aborted");
	assert.equal(JSON.stringify(resolved).includes("MARKER-SECRET-PRE-QUERY"), false);
});

test("★ compacted 读取中取消:sessionSurfaceDocuments 不吞 abort,报 CANCELLED", async () => {
	const controller = new AbortController();
	let reads = 0;
	const { value } = run("recall_history", {}, controller.signal, {
		async filterEvents() {
			reads += 1;
			controller.abort({ kind: "parent" });
			throw new Error("MARKER-SECRET-COMPACTED");
		}
	});
	const resolved = await value;
	assertCancelled(resolved, "MARKER-SECRET-COMPACTED");
	assert.ok(reads >= 1);
});
