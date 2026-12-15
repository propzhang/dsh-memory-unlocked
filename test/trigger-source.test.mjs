/**
 * ★ 自动回顾触发来源(P0-2):只认人类提交的消息。
 *
 * DSH 0.3.0 的 `payload.messages` 是 `inbox.claim()` 的**完整批次**,除人类输入外
 * 还含 agent-message / goal / schedule / user-approval / subagent-settled 等宿主消息;
 * 旧 0.2.x 子代理初始任务书又是 `source:{kind:"user"}` 且无 rpcId。
 * 这里用合成 fixture 覆盖 source 矩阵、混合批次下标、旧子代理启发式与畸形输入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_CONFIG,
	INJECTED_ID_PREFIX,
	buildInjectedMessage,
	findTrigger,
	isHumanAuthoredMessage
} from "../lib/recall.js";
import { publish } from "../lib/publish.js";
import { noSourceMessage, sourcedMessage, userMessage } from "./helpers.mjs";

const TRIGGER = "大记忆恢复术 证书";

test("★ isHumanAuthoredMessage:严格 fail-closed(仅 plain object + role=user + source.kind=user)", () => {
	const valid = [
		userMessage("x"),
		{ role: "user", content: [{ type: "text", text: "x" }], source: { kind: "user" } },
		{ role: "user", content: [], source: { kind: "user", rpcId: "r1", clientTimeZone: "Asia/Shanghai" } },
		{ role: "user", content: [], source: { kind: "user" }, id: "h1", extra: true }
	];
	for (const message of valid) {
		assert.equal(isHumanAuthoredMessage(message), true, `应判为人类:${JSON.stringify(message)}`);
	}
	const invalid = [
		["裸字符串", TRIGGER],
		["null", null],
		["undefined", undefined],
		["数字", 42],
		["数组消息", [{ role: "user", source: { kind: "user" } }]],
		["空对象", {}],
		["缺 role", { content: [], source: { kind: "user" } }],
		["assistant role", { role: "assistant", content: [], source: { kind: "user" } }],
		["tool role", { role: "tool", content: [], source: { kind: "user" } }],
		["role 大写 USER", { role: "USER", content: [], source: { kind: "user" } }],
		["缺 source", { role: "user", content: [] }],
		["source null", { role: "user", content: [], source: null }],
		["source 字符串", { role: "user", content: [], source: "user" }],
		["source 数组", { role: "user", content: [], source: ["user"] }],
		["source 空对象", { role: "user", content: [], source: {} }],
		["source kind 空串", { role: "user", content: [], source: { kind: "" } }],
		["source kind 数字", { role: "user", content: [], source: { kind: 123 } }],
		["source kind agent-message", { role: "user", content: [], source: { kind: "agent-message", form: "relay", senderSessionId: "s" } }],
		["source kind 自有 memory-unlocked", { role: "user", content: [], source: { kind: "memory-unlocked", form: "recall" } }]
	];
	for (const [label, message] of invalid) {
		assert.equal(isHumanAuthoredMessage(message), false, `不得判为人类:${label}`);
	}
});

test("★★ findTrigger:非人类 source 带触发词一律不触发(source.kind ≠ user 全部跳过)", () => {
	const kinds = [
		["agent-message", "Agent lead sent a message: 大记忆恢复术 证书"],
		["goal", '<goal_round>\nObjective: "大记忆恢复术 证书"\n</goal_round>'],
		["schedule", '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nreminder_prompt_json: "大记忆恢复术 证书"'],
		["user-approval", 'The user changed the approval policy from "a" to "b". 大记忆恢复术 证书'],
		["runtime-context", "Current runtime context. 大记忆恢复术 证书"],
		["time-context", "Time sampled while preparing turn 1, step 1: 大记忆恢复术 证书"],
		["skill-catalog", "<system-reminder>\n大记忆恢复术 证书\n</system-reminder>"],
		["subagent-settled", "Background subagent audit-1 finished. 大记忆恢复术 证书"],
		["tool-goal", '<goal_complete>\nObjective: "大记忆恢复术 证书"'],
		["tool-jobs", 'background job pwsh-0001 (pwsh: "x") finished. 大记忆恢复术 证书'],
		["repeat-tool-reminder", "Repeated tool call detected: 大记忆恢复术 证书"],
		["user-question-reply", JSON.stringify({ kind: "answer_to_pending_question", answers: [{ answer: "大记忆恢复术 证书" }] })],
		["ptc-mode", "<system-reminder>\nPTC 大记忆恢复术 证书\n</system-reminder>"],
		["agent-instructions", "<system-reminder>\nInstructions from: AGENTS.md\n大记忆恢复术 证书\n</system-reminder>"],
		["cordis-host-runner", "Cordis run pkg (run-1) completed successfully. 大记忆恢复术 证书"],
		["compact-checkpoint", "This is an automatically generated checkpoint. 大记忆恢复术 证书"],
		["latest-reminder", "<system-reminder>\nToday is Tuesday. 大记忆恢复术 证书\n</system-reminder>"]
	];
	for (const [kind, text] of kinds) {
		const message = sourcedMessage(text, { kind });
		assert.equal(findTrigger([message], DEFAULT_CONFIG), null, `source.kind=${kind} 不得触发`);
		assert.equal(findTrigger([message], DEFAULT_CONFIG, { sessionOrigin: "root" }), null);
	}
});

test("★ findTrigger:source:{kind:'user'} 即人类(含浏览器 rpcId/clientTimeZone;无 rpcId 的 headless 也算)", () => {
	for (const source of [
		{ kind: "user" },
		{ kind: "user", rpcId: "r1", clientTimeZone: "Asia/Shanghai" },
		{ kind: "user", extra: "ignored" }
	]) {
		const hit = findTrigger([sourcedMessage(TRIGGER, source)]);
		assert.deepEqual(hit, { keyword: "证书", messageIndex: 0, rawTail: "证书" }, `source=${JSON.stringify(source)} 应触发`);
	}
	assert.equal(findTrigger([sourcedMessage(TRIGGER, { kind: "user" }, { extraField: "x" })]).keyword, "证书");
});

test("★★ 混合批次(payload.messages = inbox.claim() 批次):只认人类且 messageIndex 指向原数组下标", () => {
	// [agent-message(trigger), human(trigger)] → 命中 human 且 index=1
	const batch1 = [
		sourcedMessage("Agent lead sent a message: 大记忆恢复术 非人类关键词", { kind: "agent-message", form: "relay", senderSessionId: "child-1" }, { id: "a1" }),
		userMessage("大记忆恢复术 真实关键词", {
			id: "h1", keepMe: true, userRpc: "r1",
			source: { kind: "user", rpcId: "r1", clientTimeZone: "Asia/Shanghai" }
		})
	];
	const hit1 = findTrigger(batch1);
	assert.deepEqual(hit1, { keyword: "真实关键词", messageIndex: 1, rawTail: "真实关键词" });
	// 下标与模板取自**人类**消息:buildInjectedMessage 用同一数组与 hit
	const injected = buildInjectedMessage(batch1, hit1, "正文");
	assert.equal(injected.role, "user");
	assert.equal(injected.keepMe, true, "★ 模板是 batch1[1](人类),不是 batch1[0] 的非人类消息");
	assert.equal(injected.userRpc, "r1");
	assert.equal(injected.id.startsWith(INJECTED_ID_PREFIX), true);
	assert.deepEqual(injected.source, { kind: "memory-unlocked", form: "recall" });
	assert.equal("rpcId" in injected, false);
	assert.equal("clientTimeZone" in injected, false);

	// [approval(trigger), human(no trigger)] → null
	const batch2 = [
		sourcedMessage('The user changed the approval policy from "a" to "b". 大记忆恢复术 证书', { kind: "user-approval" }),
		userMessage("今天天气不错")
	];
	assert.equal(findTrigger(batch2), null);

	// [human(trigger), agent-message(trigger)] → 人类在 index 0(从新往旧扫,跳过非人类)
	const batch3 = [
		userMessage("大记忆恢复术 人类关键词", { id: "h2" }),
		sourcedMessage("Agent lead sent a message: 大记忆恢复术 非人类关键词", { kind: "agent-message" }, { id: "a2" })
	];
	assert.deepEqual(findTrigger(batch3), { keyword: "人类关键词", messageIndex: 0, rawTail: "人类关键词" });

	// 中间夹裸字符串/无 source 消息:messageIndex 仍指向**原始数组**下标(不预过滤重编号)
	const batch4 = [
		"大记忆恢复术 裸串",
		noSourceMessage("大记忆恢复术 无 source"),
		userMessage("大记忆恢复术 最后一条人类", { id: "h3" })
	];
	assert.deepEqual(findTrigger(batch4), { keyword: "最后一条人类", messageIndex: 2, rawTail: "最后一条人类" });
});

test("★★ 旧 0.2.x 子代理任务书启发式:仅 sessionOrigin=subagent 且 source:{kind:'user'} 且无 rpcId 时跳过", () => {
	const noRpc = sourcedMessage(TRIGGER, { kind: "user" });
	const withRpc = sourcedMessage(TRIGGER, { kind: "user", rpcId: "r1", clientTimeZone: "Asia/Shanghai" });
	// 子代理会话 + 无 rpcId ⇒ 不触发
	assert.equal(findTrigger([noRpc], DEFAULT_CONFIG, { sessionOrigin: "subagent" }), null);
	// 子代理会话 + 带 rpcId ⇒ 触发(真实浏览器输入)
	assert.deepEqual(findTrigger([withRpc], DEFAULT_CONFIG, { sessionOrigin: "subagent" }),
		{ keyword: "证书", messageIndex: 0, rawTail: "证书" });
	// origin 非 subagent(含 side/rewind/缺省) + 无 rpcId ⇒ 仍触发
	for (const sessionOrigin of [undefined, null, "root", "side", "rewind", ""]) {
		assert.equal(findTrigger([noRpc], DEFAULT_CONFIG, { sessionOrigin })?.keyword, "证书",
			`sessionOrigin=${sessionOrigin} 不应套旧子代理启发式`);
	}
	// options 缺省/非对象不炸(非对象视为缺省)
	assert.equal(findTrigger([noRpc])?.keyword, "证书");
	assert.equal(findTrigger([noRpc], DEFAULT_CONFIG, null)?.keyword, "证书");
	assert.equal(findTrigger([noRpc], DEFAULT_CONFIG, "subagent")?.keyword, "证书", "非对象 options 视为缺省");
	// rpcId 必须是非空语义的 string 才放行;空串/空白/其他类型视为旧任务书(保守方向)
	for (const rpcId of [undefined, null, "", "   ", 123, {}, []]) {
		const message = sourcedMessage(TRIGGER, { kind: "user", rpcId });
		assert.equal(findTrigger([message], DEFAULT_CONFIG, { sessionOrigin: "subagent" }), null,
			`rpcId=${JSON.stringify(rpcId)} 视为旧任务书`);
	}
	// 混合:旧任务书排后、带 rpcId 的人类排前 → 人类仍命中(子代理会话里人类输入都带 rpcId)
	const batch = [
		userMessage("大记忆恢复术 人类", { id: "human-rpc", source: { kind: "user", rpcId: "r1" } }),
		noRpc
	];
	assert.deepEqual(findTrigger(batch, DEFAULT_CONFIG, { sessionOrigin: "subagent" }),
		{ keyword: "人类", messageIndex: 0, rawTail: "人类" });
});

test("★★ source 缺省/null/畸形/裸字符串不再触发(严格 fail-closed)", () => {
	const content = [{ type: "text", text: "大记忆恢复术 证书" }];
	const cases = [
		["裸字符串", "大记忆恢复术 裸串"],
		["无 source 消息", noSourceMessage("大记忆恢复术 裸串")],
		["role:user 无 source", { role: "user", content }],
		["source:null", { role: "user", content, source: null }],
		["source:{}", { role: "user", content, source: {} }],
		["source:{kind:''}", { role: "user", content, source: { kind: "" } }],
		["source:{kind:123}", { role: "user", content, source: { kind: 123 } }],
		["source 数组", { role: "user", content, source: ["user"] }],
		["source 字符串", { role: "user", content, source: "user" }],
		["role:assistant", { role: "assistant", content, source: { kind: "user" } }],
		["role 缺省", { content, source: { kind: "user" } }]
	];
	for (const [label, message] of cases) {
		assert.equal(findTrigger([message]), null, `不得触发:${label}`);
	}
	assert.equal(findTrigger([null, 42, [], "大记忆恢复术", { role: "user" }]), null);
});

test("★ findTrigger 保留 INJECTED_ID_PREFIX 跳过(旧注入块即使在 claimed 里也不再次触发)", () => {
	const old = userMessage("大记忆恢复术 历史回顾", { id: `${INJECTED_ID_PREFIX}old`, source: { kind: "user" } });
	assert.equal(findTrigger([old]), null);
	const batch = [userMessage("大记忆恢复术 人类", { id: "h1" }), old];
	assert.deepEqual(findTrigger(batch), { keyword: "人类", messageIndex: 0, rawTail: "人类" });
});

test("★ UUID-id 旧回顾块含触发词也不触发(按 [历史回顾]+token 文本兜底,不依赖 id 前缀)", () => {
	// 真实旧日志里存在 1 个 id 为 UUID、source 克隆了人类 rpcId 的回顾块:靠文本识别。
	const oldText = publish("模式:索引命中\n查询:「证书」\n包含 大记忆恢复术 触发词").text;
	const old = userMessage(oldText, {
		id: "00000000-0000-4000-8000-000000000002",
		source: { kind: "user", rpcId: "rpc-fixture-0002", clientTimeZone: "Asia/Shanghai" }
	});
	assert.equal(old.id.startsWith(INJECTED_ID_PREFIX), false, "夹具:id 不是前缀形态");
	assert.equal(findTrigger([old]), null, "普通会话里也靠文本 token 跳过");
	assert.equal(findTrigger([old], DEFAULT_CONFIG, { sessionOrigin: "subagent" }), null);
	// 同样文本但去掉 token 的真人消息仍应触发(不误伤)
	const human = userMessage("大记忆恢复术 证书", { id: "h-text-only" });
	assert.equal(findTrigger([human])?.keyword, "证书");
});
