/**
 * ★ `expandAt` 的窗口一致性校验(P1-3)。
 *
 * 旧实现检查 `event.sessionId`,但真实 `SessionEvent` 顶层**没有** sessionId/surface
 * (只有 `seq`/`type`/`time`/`data`/`surfaceOp`),那条校验恒不生效。现在改为校验
 * 宿主返回的窗口自洽:header id、startSeq/endSeq、request.seq、events 的 seq 范围与目标存在性。
 * 任一失败返回 `SESSION_QUERY_SCOPE_MISMATCH`,且不把事件内容交出去。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";
import { normalizeConfig } from "../lib/recall.js";
import { expandAt } from "../lib/search.js";
import { fakeCtx, fakeSessionQuery } from "./helpers.mjs";

const ME = "sess-window";
const CWD = "C:\\work";
const CONFIG = normalizeConfig();
const MISMATCH_ERROR = "宿主返回的事件窗口与请求会话不一致,已拒绝读取内容";

/** 真实 SessionEvent 形状:无 sessionId/surface,带 surfaceOp,消息在 data 里。 */
const event = (seq, text = `事件${seq}`) => ({
	seq, type: "user/message", time: seq, surfaceOp: "append",
	data: { content: [{ type: "text", text }] }
});
const windowOf = ({ startSeq, endSeq, events, sessionId = ME }) => ({
	session: { id: sessionId }, inheritedEventCount: 0, startSeq, endSeq, target: null, events
});

test("★ 真实 SessionEvent 形状(无 sessionId/surface,带 surfaceOp)通过窗口校验并带出原文", async () => {
	const { sq } = fakeSessionQuery({
		async readEvent() {
			return windowOf({ startSeq: 2, endSeq: 6, events: [event(2, "二"), event(4, "四")] });
		}
	});
	const out = await expandAt(sq, { sessionId: ME, seq: 4, before: 999, after: 0 }, CONFIG);
	assert.equal(out.ok, true);
	assert.equal(out.targetSeq, 4);
	assert.equal(out.startSeq, 2);
	assert.equal(out.endSeq, 6);
	assert.equal(out.clamped.before, true, "before 超限如实标记");
	assert.deepEqual(out.events.map((entry) => entry.seq), [2, 4]);
	assert.deepEqual(out.events.map((entry) => entry.text), ["二", "四"]);
});

test("★ 生产路径(recall_expand):真实窗口通过并渲染目标标记", async () => {
	const fake = fakeSessionQuery({
		async readEvent() {
			return windowOf({ startSeq: 2, endSeq: 6, events: [event(2, "二"), event(4, "四")] });
		}
	});
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq });
	apply(ctx, {});
	const value = await tools.get("recall_expand").execute(
		{ seq: 4, before: 0, after: 0 },
		{ agent: { id: ME, session: { header: { id: ME, cwd: CWD } } } }
	);
	assert.equal(value.ok, true);
	assert.ok(value.published.text.includes("窗口 seq 2..6"));
	assert.ok(value.published.text.includes("目标 seq=4"));
	assert.ok(value.published.text.includes("←目标"));
	assert.ok(value.published.text.includes("四"));
});

const mismatchCases = [
	["header session.id 不匹配", (base) => ({ ...base, session: { id: "outside-window" } })],
	["request.seq 不在 [startSeq,endSeq]", () => windowOf({ startSeq: 2, endSeq: 3, events: [event(2), event(3)] })],
	["startSeq > endSeq", () => windowOf({ startSeq: 3, endSeq: 1, events: [event(1)] })],
	["startSeq 为负数", (base) => ({ ...base, startSeq: -1 })],
	["startSeq 非整数", () => windowOf({ startSeq: 1.5, endSeq: 3, events: [event(2)] })],
	["endSeq 非整数", (base) => ({ ...base, endSeq: 2.5 })],
	["startSeq 缺失", (base) => ({ ...base, startSeq: undefined })],
	["endSeq 为 NaN", (base) => ({ ...base, endSeq: Number.NaN })],
	["startSeq/endSeq 为字符串", (base) => ({ ...base, startSeq: "1", endSeq: "3" })],
	["events 为空", (base) => ({ ...base, events: [] })],
	["event.seq 超出窗口", () => windowOf({ startSeq: 1, endSeq: 2, events: [event(1), event(3)] })],
	["event.seq 非整数", () => windowOf({ startSeq: 1, endSeq: 3, events: [event(1), { ...event(2), seq: 2.5 }] })],
	["event.seq 缺失", () => windowOf({ startSeq: 1, endSeq: 3, events: [event(1), { type: "user/message", time: 2, surfaceOp: "append", data: {} }] })],
	["events 不含 request.seq", () => windowOf({ startSeq: 1, endSeq: 3, events: [event(2), event(3)] })]
];

for (const [label, build] of mismatchCases) {
	test(`expandAt 拒绝窗口不一致:${label}`, async () => {
		const base = windowOf({ startSeq: 1, endSeq: 3, events: [event(1, "一"), event(2, "二"), event(3, "三")] });
		const { sq } = fakeSessionQuery({ async readEvent() { return build(base); } });
		const out = await expandAt(sq, { sessionId: ME, seq: 1, before: 0, after: 0 }, CONFIG);
		assert.equal(out.ok, false, `${label} 必须拒绝`);
		assert.equal(out.code, "SESSION_QUERY_SCOPE_MISMATCH");
		assert.equal(out.error, MISMATCH_ERROR);
		assert.deepEqual(out.clamped, { before: false, after: false }, "失败也带回 clamped");
		assert.equal("events" in out, false, "★ 失败值不得带出事件内容");
		assert.equal(out.events, undefined);
	});
}
