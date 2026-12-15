/**
 * ★ 自命中闭环(P0-4 / P1-2):本插件自己的回顾块、工具调用与 PTC run_code 调用
 * 不得被下一次检索当成"历史命中"。
 *
 * 覆盖:
 *   · `isOwnRecallDoc`(user/message 旧块 + recall_history/expand 的 tool/result 输出);
 *   · 扫描路径:旧 user/message 块(UUID/rpcId/CRLF)、编造词只在 own tool/result 里;
 *   · 索引路径:items snippet 乐观预筛(块首)与 **hydration 后完整 doc.text 复判**(snippet 在块中部);
 *   · 人类以 `[历史回顾]` 开头但无 token 必须保留;最新命中是旧块时返回更早的人类命中;
 *   · PTC `run_code` 外层调用含 recall_* 自命中;普通提及不误杀。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";
import { HISTORY_PREAMBLE } from "../lib/publish.js";
import { isOwnInjectedMessage, normalizeConfig } from "../lib/recall.js";
import { isOwnRecallDoc, isSelfToolCallDoc, searchCorpus } from "../lib/search.js";
import { fakeCtx, fakeSessionQuery, sessionRecord } from "./helpers.mjs";

const ME = "sess-self-hit";
const CWD = "C:\\work";
const AGENT = { id: ME, session: { header: { id: ME, cwd: CWD } } };
const CONFIG = normalizeConfig();
const TOKEN = "0123456789ab";
const INVENTED = "zzz-nonexistent-term-qqq";

/** 旧/新回顾块文本:前言 + 12 位 token(可带 CRLF 与自动回顾标题)。 */
function ownBlock(token = TOKEN, { crlf = true, body = "模式:索引命中\n查询:「证书」\n命中 1 条" } = {}) {
	const nl = crlf ? "\r\n" : "\n";
	return HISTORY_PREAMBLE + nl + "（自动回顾:用户说了触发词）" + nl +
		`<<<RECALL:${token}>>>` + nl + body + nl + `<<<END:${token}>>>`;
}

/** recall_history 的 tool/result 输出(真实形状:前言 + token + 查询行)。 */
function recallToolResultText(query) {
	return HISTORY_PREAMBLE + "\n" + `<<<RECALL:${TOKEN}>>>\n模式:索引无果 → 扫描兜底\n查询:「${query}」\n命中 0 条\n<<<END:${TOKEN}>>>`;
}

function ownToolResultDoc(query, seq = 50) {
	return {
		sessionId: ME, seq, type: "tool/result", time: 100 + seq, surface: "current",
		text: recallToolResultText(query)
	};
}

/** 索引命中条目(真实 SessionSearchHit 形状)。 */
function indexHit(seq, type, snippet, extra = {}) {
	return {
		header: { id: ME, cwd: CWD, createdAt: 1, isSeeded: false },
		live: true,
		persisted: false,
		bestMatch: { sessionId: ME, seq, type, time: 100 + seq, surface: "current", snippet },
		...extra
	};
}

function setup(query, overrides) {
	const fake = fakeSessionQuery(overrides);
	const { ctx, tools } = fakeCtx({ sessionQuery: fake.sq });
	apply(ctx, {});
	return { ...fake, tools };
}

/* ------------------------------------------------------------------ *
 * ① isOwnRecallDoc 判定矩阵
 * ------------------------------------------------------------------ */

test("★ isOwnRecallDoc:user/tool/assistant/tool-call 的自有回顾块(块首或内嵌完整块)", () => {
	const oldUser = ownBlock();
	const oldTool = recallToolResultText("证书");
	assert.equal(isOwnInjectedMessage(oldUser), true);
	assert.equal(isOwnInjectedMessage(oldTool), true);
	assert.equal(isOwnRecallDoc("user/message", oldUser), true, "旧 user/message 回顾块");
	assert.equal(isOwnRecallDoc("tool/result", oldTool), true, "recall_history 的 tool/result 输出");
	assert.equal(isOwnRecallDoc("tool/result", oldUser), true);
	assert.equal(isOwnRecallDoc("user/message", oldTool), true);
	// 内嵌完整旧块(PTC 外层输出/工具输出/助手复述/写文件内容)同样排除
	assert.equal(isOwnRecallDoc("assistant/message", "我在总结:\n" + oldUser), true, "assistant 内嵌完整块");
	assert.equal(isOwnRecallDoc("tool/call", "write\n" + JSON.stringify({ content: oldUser })), true, "tool/call 内嵌完整块");
	assert.equal(isOwnRecallDoc("tool/result", "searching\n" + oldUser + "\nmore"), true, "tool/result 内嵌完整块(块前有正文)");
	assert.equal(isOwnRecallDoc("user/message", "我在总结:\n" + oldUser), true, "user/message 内嵌完整块");
	// 类型限制:system 等不在此列
	assert.equal(isOwnRecallDoc("system/message", oldUser), false);
	// 人类 [历史回顾] 无 token、只有半个 token、失败 notice 均不误排
	assert.equal(isOwnRecallDoc("user/message", "[历史回顾] 我自己的笔记,没有 token"), false);
	assert.equal(isOwnRecallDoc("user/message", "我在总结:" + HISTORY_PREAMBLE + "\n<<<RECALL:" + TOKEN + ">>>\n没有 END"), false,
		"只有 [历史回顾]+半个 token、没有成对 END 的引用不误排");
	assert.equal(isOwnRecallDoc("assistant/message", "讨论 [历史回顾] 和 <<<RECALL:" + TOKEN + ">>> 标签的含义"), false);
	assert.equal(isOwnRecallDoc("tool/result", "[SESSION_QUERY_SCOPE_MISMATCH]\n宿主返回的事件窗口与请求会话不一致,已拒绝读取内容"), false);
	assert.equal(isOwnRecallDoc("tool/result", "[SESSION_QUERY_EVENT_NOT_FOUND] no event at seq 99"), false);
	assert.equal(isOwnRecallDoc("user/message", "普通人类消息"), false);
	// 组合判定的必要性:tool/call 的自调用由 isSelfToolCallDoc 负责;tool/result 的自有块由 isOwnRecallDoc 负责
	assert.equal(isSelfToolCallDoc("tool/result", oldTool), false, "isSelfToolCallDoc 不覆盖 tool/result");
	assert.equal(isOwnRecallDoc("tool/call", 'recall_history {"query":"x"}'), false, "不含旧块文本的 tool/call");
});

/* ------------------------------------------------------------------ *
 * ② 扫描路径
 * ------------------------------------------------------------------ */

test("★★ 扫描路径:编造词只出现在上一次 recall_history 的 tool/result 里 ⇒ 0 命中", async () => {
	const own = ownToolResultDoc(INVENTED, 50);
	assert.equal(isOwnInjectedMessage(own.text), true);
	const { tools, calls } = setup(INVENTED, {
		async searchSessions() { return { items: [] }; }, // 强制扫描兜底
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			const text = Array.isArray(filters) && filters[0]?.kind === "text" ? filters[0].text : "";
			return text === INVENTED ? [{ ...own, sessionId }] : [];
		}
	});
	const value = await tools.get("recall_history").execute({ query: INVENTED }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan");
	assert.ok(value.published.text.includes("没有命中的片段"),
		`★★ 编造词不得因自己的 tool/result 而"被找到":\n${value.published.text}`);
	assert.equal(value.published.text.includes("命中 1 条"), false);
	assert.equal(value.published.text.includes("seq=50"), false, "own tool/result 的命中位置不得出现");
});

test("★★ 扫描路径:旧 user/message 回顾块(UUID/rpcId/CRLF)排除;人类以 [历史回顾] 开头但无 token 保留", async () => {
	const oldText = ownBlock(TOKEN, { body: "模式:索引命中\n查询:「证书」\n命中 1 条" });
	const { tools } = setup("证书", {
		async searchSessions() { return { items: [] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() {
			// 旧块排后(seq 更新):不能取"最后一条命中"
			return [
				{ sessionId: ME, seq: 10, type: "user/message", time: 10, surface: "current", text: "[历史回顾] 我自己的笔记:证书这件事" },
				{ sessionId: ME, seq: 20, type: "user/message", time: 20, surface: "current", text: oldText }
			];
		}
	});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan");
	const text = value.published.text;
	assert.ok(text.includes("命中 1 条"), `应只剩人类那条:\n${text}`);
	assert.ok(text.includes("seq=10"), "人类 [历史回顾] 开头的真话必须保留");
	assert.equal(text.includes("seq=20"), false, "旧回顾块不得作为命中(即使 seq 更新)");
});

test("★ 扫描路径:最新一条是旧回顾块、更早有人类命中 ⇒ 返回人类命中", async () => {
	const { tools } = setup("证书", {
		async searchSessions() { return { items: [] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() {
			return [
				{ sessionId: ME, seq: 10, type: "user/message", time: 10, surface: "current", text: "真实历史:证书放在抽屉里" },
				{ sessionId: ME, seq: 20, type: "user/message", time: 20, surface: "current", text: ownBlock(TOKEN, { body: "模式:索引命中\n查询:「证书」" }) }
			];
		}
	});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	const text = value.published.text;
	assert.ok(text.includes("真实历史"), "更早的人类命中必须被返回");
	assert.ok(text.includes("seq=10"));
	assert.equal(text.includes("seq=20"), false, "旧块不得挤掉更早的人类命中");
});

/* ------------------------------------------------------------------ *
 * ③ 索引路径
 * ------------------------------------------------------------------ */

test("★★ 索引路径:snippet 以 [历史回顾]+token 开头时在 items 预筛排除(旧 user 块与 tool/result 都不补读)", async () => {
	const oldUserSnippet = ownBlock(TOKEN, { body: "查询:「证书」 命中 1 条" }).slice(0, 220);
	const oldToolSnippet = recallToolResultText("证书").slice(0, 220);
	assert.equal(isOwnRecallDoc("user/message", oldUserSnippet), true, "夹具:snippet 确实以旧块开头");
	assert.equal(isOwnRecallDoc("tool/result", oldToolSnippet), true);
	const { tools, calls } = setup("证书", {
		async searchSessions() {
			return { items: [
				indexHit(30, "user/message", oldUserSnippet),
				indexHit(60, "tool/result", oldToolSnippet),
				indexHit(10, "user/message", "证书 真实历史记录")
			] };
		},
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			const seq = filters[0]?.from ?? 1;
			return [{
				sessionId, seq, type: "user/message", time: seq, surface: "current",
				text: seq === 10 ? "证书 真实历史记录"
					: seq === 30 ? ownBlock(TOKEN, { body: "查询:「证书」 命中 1 条" })
						: recallToolResultText("证书")
			}];
		}
	});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "index");
	assert.ok(value.published.text.includes("seq=10"));
	assert.equal(value.published.text.includes("seq=30"), false, "旧 user 块不得命中");
	assert.equal(value.published.text.includes("seq=60"), false, "own tool/result 不得命中");
	const hydrated = calls.filterEvents.map((call) => call.filters[0]?.from);
	assert.deepEqual(hydrated, [10], "★ 块首 snippet 预筛已排除,不得补读 seq=30/60");
});

test("★★ 索引路径:旧 user/message 块 snippet 在块中部(不含 [历史回顾]/token)⇒ hydration 后完整文本复判排除,人类命中保留", async () => {
	const oldFull = ownBlock(TOKEN, { body: "模式:索引命中\n查询:「证书」\n命中 1 条" });
	const oldSnippet = "查询:「证书」 命中 1 条"; // 块中部:预筛抓不到,必须靠 hydration 完整 doc.text
	assert.equal(isOwnRecallDoc("user/message", oldSnippet), false, "snippet 本身不以块首开头 ⇒ 乐观预筛通过");
	const { tools, calls } = setup("证书", {
		async searchSessions() {
			return { items: [
				indexHit(20, "user/message", oldSnippet),
				indexHit(10, "user/message", "证书 真实历史记录")
			] };
		},
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			const seq = filters[0]?.from;
			return [{
				sessionId, seq, type: "user/message", time: seq, surface: "current",
				text: seq === 20 ? oldFull : "证书 真实历史记录"
			}];
		}
	});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "index");
	assert.ok(value.published.text.includes("seq=10"), "人类命中保留");
	assert.ok(value.published.text.includes("真实历史记录"));
	assert.equal(value.published.text.includes("seq=20"), false, "★ 旧块必须在 hydration 后用完整文本排除");
	assert.equal(value.published.text.includes("摘要已省略"), false, "旧块不得以摘要省略形式漏回");
	assert.equal(calls.listSessions, 0, "索引仍有命中,不应扫描兜底");
	assert.deepEqual(calls.filterEvents.map((call) => call.filters[0]?.from).sort((a, b) => a - b), [10, 20],
		"两条都补读后,seq=20 在 hydration 被判定为自有块");
});

test("★★ 索引路径:编造词只在 own tool/result 的**块中部**出现 ⇒ hydration 排除、不以 OMITTED_SNIPPET 漏回;扫描兜底 0 命中", async () => {
	const own = ownToolResultDoc(INVENTED, 50);
	const midSnippet = `查询:「${INVENTED}」 命中 0 条`;
	assert.equal(isOwnRecallDoc("tool/result", midSnippet), false, "块中部 snippet 乐观预筛放行");
	const { tools, calls } = setup(INVENTED, {
		async searchSessions() { return { items: [indexHit(50, "tool/result", midSnippet)] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			// 无论是索引 hydration(seq)还是扫描兜底(text),返回的都是同一条 own tool/result 完整文档
			return [{ ...own, sessionId }];
		}
	});
	const value = await tools.get("recall_history").execute({ query: INVENTED }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan", "索引命中被 hydration 排除后回退扫描");
	const text = value.published.text;
	assert.ok(text.includes("没有命中的片段"), `★ 编造词 0 命中:\n${text}`);
	assert.equal(text.includes("命中 1 条"), false);
	assert.equal(text.includes("seq=50"), false);
	assert.equal(text.includes("摘要已省略"), false, "★ 不得以 OMITTED_SNIPPET 形式漏回");
	// 证明两条路径都走到了:先按 seq 补读完整 doc,再回退扫描按 text 读
	assert.ok(calls.filterEvents.some((call) => call.filters[0]?.kind === "seq" && call.filters[0]?.from === 50),
		"★ hydration 必须补读完整 doc.text 复判");
	assert.ok(calls.filterEvents.some((call) => call.filters[0]?.kind === "text" && call.filters[0]?.text === INVENTED),
		"★ 回退扫描路径同样排除 own tool/result");
});

test("★ 索引路径:人类以 [历史回顾] 开头但无 token ⇒ 保留(不误排)", async () => {
	const human = "[历史回顾] 我自己的笔记:证书这件事";
	const { tools } = setup("证书", {
		async searchSessions() { return { items: [indexHit(10, "user/message", "我自己的笔记:证书这件事")] }; },
		async filterEvents(sessionId) {
			return [{ sessionId, seq: 10, type: "user/message", time: 10, surface: "current", text: human }];
		}
	});
	const value = await tools.get("recall_history").execute({ query: "证书" }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "index");
	assert.ok(value.published.text.includes("seq=10"));
	assert.ok(value.published.text.includes("我自己的笔记"));
});

/* ------------------------------------------------------------------ *
 * ④ PTC run_code 自命中
 * ------------------------------------------------------------------ */

test("★★ PTC run_code 自命中:外层调用含 recall_* 形态判为自己;普通提及不误杀", () => {
	const runText = (code) => `run_code\n${JSON.stringify({ code, description: "lookup" })}`;
	const callForms = [
		runText('const r = await tools.recall_history({query:"x"});'),
		runText('const r = await recall_history({query:"x"});'),
		runText("const r = await tools.recall_expand({seq:1});"),
		runText("const r = await recall_expand({seq:1});"),
		runText('const r = await tools["recall_history"]({query:"x"});'),
		runText("const r = await tools['recall_expand']({seq:1});"),
		runText('const r = await tools.recall_history?.({query:"x"});'),
		runText('const f = tools.recall_history; const r = await f({query:"x"});')
	];
	for (const text of callForms) {
		assert.equal(isSelfToolCallDoc("tool/call", text), true, `PTC tool/call 应判为自己:${text}`);
		assert.equal(isSelfToolCallDoc("assistant/message", `我来查一下\n${text}`), true, "PTC assistant/message(含 run_code 行)判为自己");
	}
	// 反例:别的工具调用、run_code 不含 recall_* 调用、正文只提词不独占行/无调用形态
	assert.equal(isSelfToolCallDoc("tool/call", 'read\n{"file_path":"x"}'), false);
	assert.equal(isSelfToolCallDoc("tool/call", runText('const r = await read({file_path:"x"});')), false, "run_code 调别的工具不误杀");
	assert.equal(isSelfToolCallDoc("assistant/message", `我来查一下\n${runText("console.log(1);")}`), false);
	assert.equal(isSelfToolCallDoc("assistant/message", "正文里提到 recall_history 这个词,但不在独立行"), false);
	assert.equal(isSelfToolCallDoc("assistant/message", "普通段落里提到 tools.recall_history 的文档说明"), false,
		"没有 run_code 行/调用形态不误杀");
	assert.equal(isSelfToolCallDoc("assistant/message", "run_code 是个词;我只讨论 recall_history 的用法"), false);
	// ★ 真实误杀护栏:其它工具/报告正文同时出现 run_code 与 recall_history(...) 不得整条排除
	assert.equal(isSelfToolCallDoc("tool/call", 'write\n{"content":"Use run_code with tools.recall_history({query})"}'), false,
		"write 工具内容提到 run_code + recall_history 不误杀");
	assert.equal(isSelfToolCallDoc("tool/call", 'apply_patch\n{"patch":"run_code; tools.recall_history({query})"}'), false,
		"apply_patch 工具内容提到 run_code + recall_history 不误杀");
	assert.equal(isSelfToolCallDoc("assistant/message", "# 独立审计报告\n正文同时提到 run_code 与 tools.recall_history({query}) 的用法"), false,
		"助手正文提到 run_code 与 recall_history(...)(无独立 run_code 工具块)不误杀");
	assert.equal(isSelfToolCallDoc("assistant/message", "报告\nrun_code 只是行内词,后面是 tools.recall_history({query})"), false,
		"run_code 不是独立工具块行时不误杀");
	// 现有护栏保留(独立行 / 工具名开头)
	assert.equal(isSelfToolCallDoc("tool/call", 'recall_history {"query":"x"}'), true);
	assert.equal(isSelfToolCallDoc("tool/call", 'recall_expand {"seq":1}'), true);
	assert.equal(isSelfToolCallDoc("user/message", 'recall_history {"query":"x"}'), false, "用户消息不在此列");
});

test("★★ PTC 端到端:run_code 外层调用含编造词 ⇒ 0 命中;普通正文提及 recall_history 仍可命中", async () => {
	const runAssistant = "我来查一下这段历史\n" + `run_code\n${JSON.stringify({ code: `const r = await tools.recall_history({query:"${INVENTED}"});` })}`;
	const first = setup(INVENTED, {
		async searchSessions() { return { items: [] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() {
			return [{ sessionId: ME, seq: 70, type: "assistant/message", time: 70, surface: "current", text: runAssistant }];
		}
	});
	const value = await first.tools.get("recall_history").execute({ query: INVENTED }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan");
	assert.ok(value.published.text.includes("没有命中的片段"),
		`★★ PTC run_code 外层调用不得被当历史命中:\n${value.published.text}`);
	assert.equal(value.published.text.includes("seq=70"), false);

	// 普通助手消息提到工具名(非调用形态)仍是正经历史,不得误杀
	const mention = "我在想 recall_history 和 recall_expand 的文档说明应该怎么改";
	const second = setup("recall_history", {
		async searchSessions() { return { items: [] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() {
			return [{ sessionId: ME, seq: 71, type: "assistant/message", time: 71, surface: "current", text: mention }];
		}
	});
	const kept = await second.tools.get("recall_history").execute({ query: "recall_history" }, { agent: AGENT });
	assert.equal(kept.ok, true);
	assert.ok(kept.published.text.includes("命中 1 条"), `普通提及不得误杀:\n${kept.published.text}`);
	assert.ok(kept.published.text.includes("seq=71"));
});

test("★★ 内嵌完整旧块(PTC 外层 tool/result、助手复述、工具输出)⇒ 扫描 0 命中", async () => {
	const embeddedBlock = ownBlock(TOKEN, { body: `查询:「${INVENTED}」 命中 0 条` });
	const docs = [
		{ sessionId: ME, seq: 80, type: "tool/result", time: 180, surface: "current", text: "searching...\n" + embeddedBlock + "\nend" },
		{ sessionId: ME, seq: 81, type: "assistant/message", time: 181, surface: "current", text: "我复述一下上次结果:\n" + embeddedBlock },
		{ sessionId: ME, seq: 82, type: "tool/call", time: 182, surface: "current", text: "write\n" + JSON.stringify({ content: "old output:\n" + embeddedBlock }) }
	];
	for (const doc of docs) assert.equal(isOwnRecallDoc(doc.type, doc.text), true, `${doc.type} 内嵌完整块应排除`);
	let reads = 0;
	const { tools } = setup(INVENTED, {
		async searchSessions() { return { items: [] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents() { reads += 1; return docs; }
	});
	const value = await tools.get("recall_history").execute({ query: INVENTED }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan");
	const text = value.published.text;
	assert.ok(text.includes("没有命中的片段"), `内嵌旧块不得命中编造词:\n${text}`);
	assert.equal(text.includes("命中 1 条"), false);
	for (const seq of [80, 81, 82]) assert.equal(text.includes(`seq=${seq}`), false, `内嵌旧块 seq=${seq} 不得漏回`);
	assert.ok(reads > 0, "扫描路径确实读取并过滤了内嵌旧块文档");
});

test("★★ hydration 失败(无法核对完整文本)⇒ 丢弃该索引命中并回退扫描,不以省略摘要漏回 own 块", async () => {
	const own = ownToolResultDoc(INVENTED, 50);
	const midSnippet = `查询:「${INVENTED}」 命中 0 条`;
	const { tools, calls } = setup(INVENTED, {
		async searchSessions() { return { items: [indexHit(50, "tool/result", midSnippet)] }; },
		async listSessions() { return [sessionRecord(ME, { cwd: CWD })]; },
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			if (Array.isArray(filters) && filters[0]?.kind === "seq") throw new Error("synthetic hydration failure");
			return [{ ...own, sessionId }];
		}
	});
	const value = await tools.get("recall_history").execute({ query: INVENTED }, { agent: AGENT });
	assert.equal(value.ok, true);
	assert.equal(value.mode, "scan", "无法核对的索引命中丢弃后回退扫描");
	const text = value.published.text;
	assert.ok(text.includes("没有命中的片段"), `★ 编造词 0 命中:\n${text}`);
	assert.equal(text.includes("命中 1 条"), false);
	assert.equal(text.includes("seq=50"), false);
	assert.equal(text.includes("摘要已省略"), false, "不再以 OMITTED_SNIPPET 保留无法判定的定位");
	assert.ok(calls.filterEvents.some((call) => call.filters[0]?.kind === "seq"), "确实尝试过 hydration");
});
