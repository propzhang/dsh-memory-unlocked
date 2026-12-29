/**
 * 检索层:索引优先 + 扫描兜底 + **有界候选窗口**。
 *
 * ★ **范围 = 当前工作区**(由调用方解析出 `{sessionId, cwd, workspaceSessionIds?}` 传进来)。
 *   DSH 0.4 起 `workspaceSessionIds` 是工作区成员集(含当前会话):索引路径编译成
 *   `sessionSearch` 的 `scope:{kind:"global"}` + `includeSessionIds`(或旧索引的成员 id
 *   过滤器),扫描路径只解压成员会话;无成员时回退 `kind:'cwd'` 过滤器(拿不到 cwd 时
 *   退化为 `kind:'id'`)。这里没有"全部会话"这条退路 —— 范围是安全边界,不是参数。
 *
 * 为什么还留着"扫描兜底":SQLite FTS5 索引可能没建好、被禁用
 * (`SESSION_QUERY_SEARCH_DISABLED`),或者干脆还没 reconcile。没有兜底就会
 * **静默查不到** —— 那比慢一点严重得多("查不到"会被模型当成"历史上没有")。
 *
 * ★ 扫描策略:不设最低候选数 —— 那等于**每一次关键词召回
 *   都整档重放多份会话日志**(多会话时就是多次 `filterEvents`,
 *   每次 load+validate 整条日志,秒级起步)。策略:
 *     ① 当前会话永远第一个、**单独**扫;② 其余会话从新到旧并发扩张,凑够 `limit`
 *     立即停手;③ 时间预算兜底;④ 没扫到的会话数如实写进正文
 *     (`inspected` / `candidates` / `stoppedAtLimit`)。
 *   每个会话只取最近的一条命中:命中密集时成本约 `limit` + 一个并发批次
 *   (默认 limit=5 ⇒ 1~9 次 `filterEvents`,而不是固定 30~120 次);
 *   **零命中查询仍会扫满候选窗口**(≤ `INSPECT_MAX`,受 8s 预算约束)——
 *   这个策略消除的是"凑够之后的空转读取",不是"没命中必须翻完"这件事。
 *
 * @module dsh-memory-unlocked/search
 */
import {
	clampInt,
	extractText,
	isPlainObject,
	normalizeSearchHit,
	normalizeSessionRecord,
	normalizeSessionIdList
} from "./normalize.js";
import { BUDGET_ERROR_NAME } from "./budget.js";
import {
	MAX_LIMIT,
	buildReadEventRequest,
	buildSearchRequest,
	containsOwnInjectedBlock,
	indexIncompleteNotice,
	isInjectedMessage,
	isOwnInjectedMessage,
	normalizeWorkspaceMembers
} from "./recall.js";
import { redact } from "./redact.js";

/**
 * 取消检查点:**先看 Signal,再看预算**。
 *
 * 预算的 `check()` 只拦"硬取消/已封存"(不拦时间到期 —— 时间到期由每个循环
 * 用 `timeExpired()` 收尾,免得把已拿到的部分结果一起丢掉)。两道都抛之后,
 * 调用方用 `isAbortError` 统一识别成本轮已中止。
 */
function checkpoint(signal, budget) {
	signal?.throwIfAborted();
	budget?.check();
}

/** 完整事件先脱敏,再围绕命中词摘录;绝不在未脱敏原文上做字符裁切。 */
export function safeSnippet(text, query = "", redaction = undefined) {
	const cleaned = redaction ? redaction.text(text) : redact(text).text;
	const flat = cleaned.replace(/\s+/gu, " ").trim();
	if (flat.length <= SNIPPET_CHARS) return flat;
	const needle = redact(query).text.replace(/\s+/gu, " ").trim();
	const match = needle ? flat.toLowerCase().indexOf(needle.toLowerCase()) : -1;
	let start = Math.max(0, match - 60);
	// 不把 UTF-16 代理对切成两个无效字符。
	if (start > 0 && /[\uDC00-\uDFFF]/u.test(flat[start])) start += 1;
	const prefix = start > 0 ? "…" : "";
	let end = Math.min(flat.length, start + SNIPPET_CHARS - prefix.length - 1);
	if (end < flat.length && /[\uD800-\uDBFF]/u.test(flat[end - 1])) end -= 1;
	return prefix + flat.slice(start, end) + (end < flat.length ? "…" : "");
}

/**
 * 最多检查这么多候选会话;超出就如实告知"候选窗口已用尽"。
 *
 * ★ 只保留这个上限:配合"凑够 limit 立即停"和时间预算,
 *   避免每次召回被拖成几十到上百次整档重放。
 */
export const INSPECT_MAX = 120;
/** 扫描兜底时的并发度(与官方 persistedReadConcurrency 默认值一致)。 */
export const SCAN_CONCURRENCY = 4;
/**
 * 扫描兜底的**总时间预算**(ms)。★ 只影响"要不要再**启动**下一个会话的扫描",
 * 不打断已经在飞的那几个(`filterEvents` 没有 AbortSignal 参数,想打断也打不断)。
 *
 * 为什么必须有:官方 tool `timeoutMs` 是**协作式**的,超时既不取消工具也不还回结果;
 * 实测全部候选要数百毫秒到数秒,而有界窗口上限是 120 个 ——
 * 没有预算时最坏情况会把用户的这一轮拖到难以接受。宁可**如实返回部分结果**
 * (经 `truncatedWindow` 明说"不全"),也不要假装扫完了。
 */
export const SCAN_BUDGET_MS = 8000;
/** 兜底扫描的片段长度(官方 snippetChars 默认 240 码点)。 */
export const SNIPPET_CHARS = 240;

/** 官方错误 → `{ code, message }`(保留 error.code,不吞掉)。 */
export function describeError(error) {
	if (error && typeof error === "object") {
		const code = typeof error.code === "string" ? error.code : undefined;
		const message = typeof error.message === "string" ? error.message : String(error);
		return { code: code ?? "SESSION_QUERY_UNKNOWN", message, text: code ? `${code}: ${message}` : message };
	}
	return { code: "SESSION_QUERY_UNKNOWN", message: String(error), text: String(error) };
}

/**
 * 工作区路径比较用的规范化。
 *
 * ★ Windows 上同一个目录可能以 `C:\Work\Proj` / `c:\work\proj\` 两种写法出现
 *   (宿主记录的是会话创建时的 cwd,大小写与尾分隔符都可能不同)。精确比较会把
 *   同一工作区的会话判成"范围外"而**静默漏掉** —— 用户看到的是"查不到"。
 *   win32 下折叠大小写并去掉尾部分隔符;其它平台保持原样(大小写敏感文件系统
 *   不能折叠,否则会跨目录)。
 */
export function normalizeWorkspacePath(value) {
	if (typeof value !== "string" || value.length === 0) return undefined;
	const trimmed = value.replace(/[\\/]+$/, "");
	if (process.platform !== "win32") return trimmed;
	// ★ Windows 上 `C:/Work/Proj` 与 `C:\Work\Proj` 是同一个目录,分隔符也要折叠,
	//   否则"只换了一种写法"的会话会被判成范围外。
	return trimmed.replace(/[\\/]+/g, "\\").toLowerCase();
}

/**
 * 过滤候选会话(`listSessions()` 的返回 → 归一化记录)。**扫描路径上唯一的范围闸门。**
 *
 * 范围规则:范围是**当前工作区**,不是"当前会话"也不是"全部会话"。
 *   · 显式给了 `sessionIds` ⇒ **只按 id**,不套别的过滤(见下面的陷阱);
 *   · 否则:**当前会话永不排除**;`cwd` 已知 ⇒ 只留 `record.cwd === cwd`
 *     (win32 大小写/尾分隔符不敏感,见 `normalizeWorkspacePath`);
 *     `cwd` 未知 ⇒ 只剩当前会话(**更窄**的安全降级,绝不放宽);
 *   · 子代理会话(`normalizeSessionRecord` 的 `isSubagent`)在**工作区模式**下排除 —— 它们是实现噪音
 *     (实测日志里大多数是子代理会话),但**当前会话自己无论如何都要留下**。
 *
 * ⚠️ **显式给了 id 时不要套子代理过滤**:当前会话**自己**可能就是子代理会话
 *   (用户在子代理里说了触发词)。按 `origin` 滤掉它会**静默返回空** —— 那不是更安全,
 *   那是坏掉:模型会以为"历史上没有"。
 *
 * @param records - `listSessions()` 的返回值。
 * @param options - `{ sessionIds?, cwd?, currentSessionId? }`。
 * @returns 归一化后的候选会话记录(范围外的一个都不留)。
 */
export function filterRecords(records, { sessionIds, cwd, currentSessionId } = {}) {
	const list = Array.isArray(records) ? records : [];
	const wanted = Array.isArray(sessionIds) && sessionIds.length > 0 ? new Set(sessionIds) : undefined;
	const workspace = typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
	const workspaceKey = normalizeWorkspacePath(workspace);
	return list
		.map(normalizeSessionRecord)
		.filter((record) => record.sessionId !== null)
		.filter((record) => {
			if (wanted !== undefined) return wanted.has(record.sessionId);   // 显式 id:只认 id
			if (record.sessionId === currentSessionId) return true;          // ★ 当前会话永不排除
			if (record.isSubagent) return false;                             // 工作区模式排除子代理噪音
			// cwd 未知 ⇒ 什么都不给
			return workspaceKey !== undefined && normalizeWorkspacePath(record.cwd) === workspaceKey;
		});
}

/**
 * 扫描候选的**处理顺序**:当前会话永远第一,其余保持 `listSessions()` 的
 * newest-first 顺序(宿主按 `createdAt` 倒序,越新的会话越可能相关)。
 *
 * ★ 当前会话优先是有意为之:用户刚在说的事最可能就在这里,而且它**单独先扫**
 *   (不与其它会话并发),既保证第一条命中来自当前会话,也让预算/中止的判定确定。
 *
 * @param candidates - `filterRecords()` 的输出。
 * @param currentSessionId - 当前会话 id。
 * @returns 新数组;当前会话排第一(不在候选里时保持原顺序)。
 */
export function orderScanCandidates(candidates, currentSessionId) {
	const list = Array.isArray(candidates) ? candidates : [];
	const current = list.find((record) => record?.sessionId === currentSessionId);
	const others = list.filter((record) => record?.sessionId !== currentSessionId);
	return current === undefined ? others : [current, ...others];
}

/**
 * ★ 取本会话**全部有文本的事件**,连同它们的 `surface` 分类 —— 无关键词模式的数据源。
 *
 * 为什么这就是"真的忘了"的部分:官方 `filterEvents` 的 `surface` 子句取值
 * `current` / `shadowed` / `log-only`,判定逻辑是
 *   `surface = current.has(seq) ? "current" : replacedBy.has(seq) ? "shadowed" : "log-only"`
 * ——`shadowed` 正是被 `folded.replacements[].shadowedSeqs` 替换掉的那些事件
 * (都在官方 `@deepseek-ai/dsh-session-query` 的实现里)。
 * 它们**还在日志里,但已经不在模型的上下文里**,所以回顾它们才有意义。
 * 反过来,"给最近的 N 条"是**错的**:那几条从没离开上下文。
 *
 * ★ 为什么一次要**三个** surface 值而不是只要 `shadowed`:这样一次调用就能同时拿到
 *   ① 可恢复的 `shadowed` 事件、② 分类计数(`current` / `shadowed` / `log-only`),
 *   而**不必再单独调 `readSurface`** —— 官方对 `readSurface` 与 `filterEvents` 都会
 *   **重放整条日志**,所以这样做把无关键词模式的成本从**两次整档解析降到一次**。
 *   (`surface` 子句的三个取值就是官方允许的全集,所以这个过滤器等于"全都要"。)
 *
 * 官方返回的文档形状是 `{ sessionId, seq, type, time, surface, text }`,**按 seq 升序**,
 * 且空文本的结构事件已被跳过。
 *
 * @param sq - `ctx.sessionQuery`。
 * @param sessionId - 当前会话(只有它会被读)。
 * @param signal - 可选的 AbortSignal(filterEvents 不接受 signal,故只在端点检查)。
 * @returns `{ docs, counts, error? }`;`docs` 按 seq 升序(全部三种 surface)。
 */
export async function sessionSurfaceDocuments(sq, sessionId, signal, budget = undefined) {
	try {
		checkpoint(signal, budget);
		const docs = await sq.filterEvents(sessionId, [{ kind: "surface", values: ["current", "shadowed", "log-only"] }]);
		checkpoint(signal, budget);
		const list = (Array.isArray(docs) ? docs : [])
			// ★★ 本地复筛:官方文档**带 `sessionId`**,所以能独立核对"这条真的属于我问的会话吗"。
			//   缺这一道的话,不听话的后端把别的工作区的正文塞回来就会漏出去。
			.filter((doc) => typeof doc?.sessionId !== "string" || doc.sessionId === sessionId)
			.map((doc) => ({
				seq: typeof doc?.seq === "number" ? doc.seq : null,
				type: typeof doc?.type === "string" ? doc.type : null,
				time: typeof doc?.time === "number" ? doc.time : null,
				surface: typeof doc?.surface === "string" ? doc.surface : null,
				text: typeof doc?.text === "string" ? doc.text : ""
			}))
			.filter((doc) => doc.text.length > 0)
			.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		const counts = { current: 0, shadowed: 0, "log-only": 0, other: 0 };
		for (const doc of list) {
			if (doc.surface === "current" || doc.surface === "shadowed" || doc.surface === "log-only") counts[doc.surface] += 1;
			else counts.other += 1;
		}
		return { docs: list, counts };
	} catch (error) {
		// 取消/中止必须交给上层统一映射为 SESSION_QUERY_CANCELLED,不能吞成普通读取失败
		// (也不把 signal.reason 之类的调用方数据带进错误文本)。
		if (isAbortError(error, signal)) throw error;
		return { docs: [], counts: { current: 0, shadowed: 0, "log-only": 0, other: 0 }, error: describeError(error).text };
	}
}

/** 本插件自己的工具名。 */
const SELF_TOOL_NAMES = ["recall_history", "recall_expand"];

/** 这一行是不是"调用本插件工具"的那一行(工具名独占一行,或紧跟参数/冒号)。 */
function isSelfToolLine(line) {
	const text = String(line ?? "").trim();
	if (text.length === 0) return false;
	return SELF_TOOL_NAMES.some((name) =>
		text === name || text.startsWith(`${name} `) || text.startsWith(`${name}{`) || text.startsWith(`${name}:`));
}

/**
 * ★★ 这条文档是不是**本插件自己那次调用**留下的痕迹?
 *
 * **为什么必须排除**:调用本身会被记进会话日志,而它的参数里**正好含
 * 查询词**,于是下一次检索会命中自己,并把真正的历史命中**挤掉**。**这不是噪音,是错误
 * 结果** —— 模型会以为"查到了",而它查到的只是自己刚问过的话;一个**凭空编的词**
 * 也会显得"被找到过"。
 *
 * ★ 第二种形态(只挡第一种是不够的):
 *
 * ```
 * 查询:「zzz-nonexistent-term-qqq」          ← 绝对不存在的词
 * 命中 1 条
 * 1. session=… · seq=… · assistant/message · live        ← 命中了我自己的助手消息
 * ```
 *
 * 根因在官方文本抽取:助手消息的文本里**包含它携带的 tool-call 块**
 * (官方 `blockText`:`case "tool-call": return [block.name, block.arguments]`)
 * ⇒ 发起调用的那条 `assistant/message` **本身就含查询词**。
 * 只判 `type === "tool/call"` 会漏掉它。
 *
 * ⚠️ 因此这里对 **`tool/call` 与 `assistant/message` 两类**都检查"文本里有没有一行是
 *   本插件的工具名"。代价:一条**恰好**调用过本插件工具、但正文本身有价值的助手消息
 *   会被整体排除(它仍可用 `recall_expand` 按 seq 读到)。**误杀一条真命中 < 让编造词
 *   看起来被找到** —— 取前者。
 * ⚠️ PTC(`run_code`)只认**工具调用位置**:`tool/call` 的首行工具名必须是 `run_code`;
 *   `assistant/message` 必须有独立一行 `run_code` 工具块(正文里提到 `run_code` 不算)。
 *   否则 `write`/`apply_patch`/子代理或审计报告正文同时提到 `run_code` 与
 *   `recall_history(...)` 时会被整条误排。
 * ⚠️ 别的工具调用(比如 `read`)是正经历史,不能一起杀。
 */
const PTC_RECALL_REFERENCE = /\brecall_(?:history|expand)\b/u;

function isPtcRunCodeSelfDoc(type, text) {
	const lines = String(text ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
	if (type === "tool/call") {
		// tool/call 文本 = `<toolName>\n<arguments>`;只认工具名本身是 run_code 的调用。
		return lines[0] === "run_code" && PTC_RECALL_REFERENCE.test(text);
	}
	if (type === "assistant/message") {
		const at = lines.findIndex((line) => line === "run_code");
		return at >= 0 && PTC_RECALL_REFERENCE.test(lines.slice(at + 1).join("\n"));
	}
	return false;
}

export function isSelfToolCallDoc(type, text) {
	if (type !== "tool/call" && type !== "assistant/message") return false;
	const lines = String(text ?? "").split(/\r?\n/u);
	if (lines.some(isSelfToolLine)) return true;
	return isPtcRunCodeSelfDoc(type, text);
}

/**
 * 本插件自己的历史回顾内容在检索结果中的排除判定。文档层没有 source/id:
 *   · `[历史回顾]` 开头 + `<<<RECALL:12hex>>>`(旧 user/message 块、历史
 *     `recall_history`/`recall_expand` 的 tool/result 输出);
 *   · 任意位置出现**完整**旧块(`[历史回顾]` + 成对 `<<<RECALL:T>>>`/`<<<END:T>>>`)——
 *     覆盖 PTC 外层结果、工具输出、助手复述等内嵌形态。
 * 仅引用 `[历史回顾]` 文字或半个 token 不误判。
 */
export function isOwnRecallDoc(type, text) {
	if (type !== "user/message" && type !== "tool/result"
		&& type !== "assistant/message" && type !== "tool/call") return false;
	return isOwnInjectedMessage(text) || containsOwnInjectedBlock(text);
}

/**
 * 关键词检索的宿主注入过滤(C2):只对 `user/message` 套用文本噪声规则
 * (`isInjectedMessage` 覆盖 0.4 checkpoint/<recent-messages>、`<system-reminder>`、
 * 审批/运行时上下文、旧回顾块等)。**不要**对 `assistant/message` 套用 ——
 * 助手正文可能引用/以宿主前缀开头,那些是真实历史,不能误杀。
 */
function isInjectedUserDoc(type, text) {
	return type === "user/message" && isInjectedMessage(text);
}

/** Signal 被取消,或预算硬取消(取消/封存)。 */
function isAbortError(error, signal) {
	if (signal?.aborted === true) return true;
	if (signal?.reason !== undefined && error === signal.reason) return true;
	if (error?.name === "AbortError") return true;
	if (error?.code === "SESSION_QUERY_ABORTED" || error?.code === "SESSION_SEARCH_ABORTED" || error?.code === "ABORT_ERR") return true;
	// 宿主 agent.cancel(cause) 抛出的 AgentCancelCause 是带 kind 的普通对象,不是 Error。
	if (error !== null && typeof error === "object"
		&& (error.kind === "user" || error.kind === "parent" || error.kind === "disposed" || error.kind === "hook")) return true;
	// ★ 预算取消与 Signal 取消在这里**同一语义**:都是"本轮停止",不是"服务坏了"。
	return error?.name === BUDGET_ERROR_NAME;
}

/**
 * 限并发遍历;`fn` 返回 true 表示"够了,别再继续"。
 *
 * ★ 带**有界预算**:过了 `deadline` 就不**启动**新的条目(在飞的那几个自然收尾),
 * 并把 `budgetExhausted` 交给调用方 —— 调用方据此走 `truncatedWindow` 如实告知,
 * 而不是拿部分结果冒充全部。不传 `deadline` 时行为无界。
 *
 * @param items - 待遍历条目。
 * @param concurrency - 并发度。
 * @param fn - `(item, index) => Promise<boolean>`(true=够了)。
 * @param options - `{ deadline }`,epoch ms;缺省不设预算。
 * @returns `{ budgetExhausted }`。
 */
async function forEachConcurrent(items, concurrency, fn, { deadline = Infinity } = {}) {
	let next = 0;
	let stop = false;
	let budgetExhausted = false;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (!stop) {
			if (Date.now() >= deadline) {
				// ★ 只有"还有条目没派出去"才算真的不全;全派出去了就不能谎报截断
				if (next < items.length) budgetExhausted = true;
				stop = true;
				return;
			}
			const index = next;
			next += 1;
			if (index >= items.length) return;
			try {
				const done = await fn(items[index], index);
				if (done) stop = true;
			} catch (error) {
				stop = true;
				throw error;
			}
		}
	});
	// 任一 worker 抛错(尤其取消)后先收完已启动读取,避免返回后仍修改结果/脱敏计数。
	const settled = await Promise.allSettled(workers);
	const failed = settled.find((entry) => entry.status === "rejected");
	if (failed) throw failed.reason;
	return { budgetExhausted };
}

/**
 * 0.4 `ctx.sessionSearch` 可检索的**事件**字段(不含 `title`)。
 *
 * ★ 为什么显式传 `fields` 而不是用后端默认值:
 *   ① 后端默认字段可能含 `title`,title 命中的 `match.seq` 可能是 `null` —— 本插件必须
 *      拿到事件 seq 才能钻取/补读原文(与旧 `searchSessions` 只搜事件正文一致);
 *   ② 后端默认字段可能不含 `tool-result`,旧索引路径搜的是全部事件文档,显式列出四个
 *      事件字段(spans prompt/response/tool-call/tool-result)才不丢覆盖
 *      (后端会忽略自己没索引的字段,见 `dsh-session-search/src/types.ts` 的 `fields` 注释)。
 *   ★ 不含 `thinking`:宿主补读用的 `filterEvents` 文本抽取忽略 `reasoning`(只命中推理的
 *      事件无法 hydration/核对;同一助手消息还有其它文本时可能返回不含查询词的 snippet),
 *      旧 0.3 检索也不含推理;不再请求无法核对的字段。
 */
export const SESSION_SEARCH_EVENT_FIELDS = Object.freeze(["prompt", "response", "tool-call", "tool-result"]);

/** 新索引路径实际请求的字段:只取后端 `capabilities().indexedFields` 声明已索引的事件字段。 */
export function sessionSearchFields(capabilities) {
	const indexed = Array.isArray(capabilities?.indexedFields) ? capabilities.indexedFields : undefined;
	return SESSION_SEARCH_EVENT_FIELDS.filter((field) => indexed === undefined || indexed.includes(field));
}

/**
 * 构造 0.4 `ctx.sessionSearch` 查询(索引路径优先)。**范围规则与 `buildSearchRequest` 完全一致**:
 *   · `workspaceSessionIds` 有效非空(0.4 工作区成员模式)⇒
 *     `scope:{kind:"global"}` + `includeSessionIds:[...成员]`(不再带 `paths`,也不带
 *     `scope:{kind:"workspace"}`),同样用 `origins:[null,"side","rewind"]` 在索引层排除
 *     子代理会话(与扫描路径 `filterRecords` 一致);当前会话自己是子代理时由
 *     `searchViaSessionSearch` 单独补回。成员集来自调用点规范化后的
 *     `workspaceSessionIds`(含当前会话),本函数不读 args。
 *   · 回退到 cwd 时:`cwd` 已知 ⇒ `scope:{kind:"workspace", paths:[cwd]}`(只匹配同 cwd 会话);
 *     `cwd` 未知 ⇒ 只查当前会话(`searchSession`),比工作区更窄,绝不退化成全局检索。
 * `fields` 拿不到任何已索引的事件字段时返回空数组,调用方据此回退旧路径/扫描,
 * 绝不请求含 title 的默认字段来冒充"事件命中"。
 *
 * @param args - 工具参数(只读 `query` / `limit`;★ 绝不读 `args.scope` / `args.sessionIds` /
 *               `args.workspaceSessionIds`)。
 * @param config - 规整后的配置。
 * @param scope - `{ sessionId, cwd, workspaceSessionIds? }`。
 * @param capabilities - `ctx.sessionSearch.capabilities()` 的返回(用于 maxLimit / indexedFields)。
 * @returns `{ kind:"workspace"|"session", query, limit, fields, request }`。
 */
export function buildSessionSearchQuery(args, config, scope = {}, capabilities = undefined) {
	const input = isPlainObject(args) ? args : {};
	const safeScope = isPlainObject(scope) ? scope : {};
	const { sessionId, cwd } = safeScope;
	// ★ 成员模式:只认调用点的 scope(`workspaceSessionIds`,兼容 `sessionIds`)。
	//   空/全无效 ⇒ 回退 cwd/session 分支。
	const rawMembers = normalizeSessionIdList(safeScope.workspaceSessionIds);
	const members = rawMembers.length > 0
		? normalizeWorkspaceMembers(rawMembers, sessionId)
		: normalizeWorkspaceMembers(safeScope.sessionIds, sessionId);
	const rawLimit = clampInt(input.limit, 1, MAX_LIMIT, config.limit);
	const maxLimit = Number.isInteger(capabilities?.maxLimit) && capabilities.maxLimit > 0 ? capabilities.maxLimit : undefined;
	const limit = maxLimit === undefined ? rawLimit : Math.min(rawLimit, maxLimit);
	const query = typeof input.query === "string" ? input.query.trim() : "";
	const fields = sessionSearchFields(capabilities);
	if (members.length > 0) {
		// ★ 0.4 工作区成员:全局范围 + includeSessionIds 白名单;不得再带 paths
		//   (也不得写成 scope:{kind:"workspace"}),否则后端会先按目录过滤而漏掉
		//   跨目录成员。origin 则继续排除非当前子代理(当前子代理由单会话查询补回)。
		return {
			kind: "workspace",
			query,
			limit,
			fields,
			request: {
				query,
				limit,
				fields,
				scope: { kind: "global" },
				includeSessionIds: [...members],
				origins: [null, "side", "rewind"]
			}
		};
	}
	if (typeof cwd === "string" && cwd.length > 0) {
		return {
			kind: "workspace",
			query,
			limit,
			fields,
			request: {
				query,
				limit,
				fields,
				scope: { kind: "workspace", paths: [cwd] },
				origins: [null, "side", "rewind"]
			}
		};
	}
	return {
		kind: "session",
		query,
		limit,
		fields,
		request: { sessionId, query, limit, fields }
	};
}

/**
 * `ctx.sessionSearch` 是否可用:服务在、`capabilities()` 报 `enabled:true` 且至少索引了
 * 一个事件字段。任何不满足都返回 `{ usable:false }`,由调用方回退旧 `sq.searchSessions`
 * 或扫描兜底 —— 绝不把"没有新服务"当成"历史里没有"。
 */
function sessionSearchAvailability(sessionSearch) {
	if (sessionSearch === undefined || sessionSearch === null || typeof sessionSearch !== "object") {
		return { usable: false };
	}
	if (typeof sessionSearch.capabilities !== "function") return { usable: false };
	let capabilities;
	try {
		capabilities = sessionSearch.capabilities();
	} catch {
		return { usable: false };
	}
	if (!isPlainObject(capabilities) || capabilities.enabled !== true) return { usable: false };
	if (sessionSearchFields(capabilities).length === 0) return { usable: false };
	return { usable: true, capabilities };
}

/** `SessionSearchField` → 事件类型(仅作 hydration 前的占位;补读后用真实 `doc.type` 覆盖)。 */
function fieldToEventType(field) {
	switch (field) {
		case "prompt": return "user/message";
		case "response": return "assistant/message";
		case "tool-call": return "tool/call";
		case "tool-result": return "tool/result";
		default: return null;
	}
}

/**
 * 这个匹配来自我们**实际请求过**的字段吗?
 *
 * 0.4 provider 应只返回 `fields` 里请求过的字段;但不听话/有 bug 的后端可能把
 * 未请求的字段(例如已不再请求的 `thinking`、或 `title`)塞回来。补读无法核对
 * 未请求字段,所以这里本地拒绝,避免把不可核对的内容当命中。
 * 缺 `field` 的旧形状放行(由 hydration 用真实事件类型核对)。
 */
function isRequestedSessionSearchMatch(match, fields) {
	const field = isPlainObject(match) ? match.field : undefined;
	return typeof field !== "string" || fields.includes(field);
}

/**
 * `SessionSearchSessionHit` / `SessionSearchMatch` → 旧索引命中的内部形状(交给 `normalizeSearchHit`)。
 * 新接口的 session 命中不带 `type`(只有语义 `field`),也不带 `live/persisted`;
 * 这里**不伪造** live/persisted,只带来源标记 `source:"session-search"`,
 * 真实 `type`/`time`/`seq` 在补读完整事件后以 `doc.*` 为准。
 */
function sessionSearchItemToLegacyHit(item, fallback = {}) {
	const match = isPlainObject(item?.match) ? item.match : item;
	const id = typeof item?.sessionId === "string" ? item.sessionId : fallback.sessionId;
	const cwd = typeof item?.cwd === "string" ? item.cwd : fallback.cwd;
	return {
		header: {
			id,
			...(typeof cwd === "string" ? { cwd } : {}),
			...(typeof item?.createdAt === "number" ? { createdAt: item.createdAt } : {}),
			...(typeof item?.parentSession === "string" ? { parentSession: item.parentSession } : {})
		},
		bestMatch: {
			sessionId: id,
			seq: typeof match?.seq === "number" ? match.seq : null,
			time: typeof match?.time === "number" ? match.time : null,
			type: fieldToEventType(match?.field),
			surface: null,
			snippet: typeof match?.snippet === "string" ? match.snippet : "",
			source: "session-search"
		}
	};
}

/** 把宿主 `done.progress` 规整成 `{ state, counts? }`;形状不对就当没有,绝不猜状态。 */
function normalizeIndexProgress(progress) {
	if (!isPlainObject(progress)) return undefined;
	if (progress.state !== "indexing" && progress.state !== "settled" && progress.state !== "failed") return undefined;
	const rawCounts = progress.counts;
	const counts = isPlainObject(rawCounts)
		&& Number.isFinite(rawCounts.indexed) && Number.isFinite(rawCounts.total)
		? { indexed: rawCounts.indexed, total: rawCounts.total }
		: undefined;
	return counts === undefined ? { state: progress.state } : { state: progress.state, counts };
}

/** 与宿主 `SessionSearchError` 同码的本地错误(流没有终结帧等协议错误)。 */
function sessionSearchIndexError(message) {
	return Object.assign(new Error(message), { code: "SESSION_SEARCH_INDEX_FAILED" });
}

/**
 * 收集一次跨会话 `ctx.sessionSearch` 查询。
 *
 * ★ 首选 `stream(request, options)` 逐帧消费:累加 `matches` 帧,在 `done` 帧取
 *   `{ hasMore, complete, progress }`。宿主 `search()` 正是 `stream()` 的薄收集器,
 *   但它会**丢弃 progress**;插件需要 `progress.state` 才能区分索引仍在建立/已稳定
 *   有缺口/构建失败(见 `indexIncompleteNotice`)。
 * ★ 没有 `stream` 函数(旧 fake / 旧 provider)才回退 `search()`;此时 progress 不可得。
 * ★ 流结束却没有 `done` 帧 ⇒ 与宿主 `SessionSearchService.search()` 同义,按
 *   `SESSION_SEARCH_INDEX_FAILED` 抛错,由调用方沿用既有回退/降级路径。
 *
 * @returns `{ items, hasMore, complete, progress }`。
 */
async function collectSessionSearch(sessionSearch, request, options, { signal, budget } = {}) {
	if (typeof sessionSearch.stream === "function") {
		const items = [];
		let done;
		for await (const frame of sessionSearch.stream(request, options)) {
			checkpoint(signal, budget);
			if (frame?.type === "matches") {
				if (Array.isArray(frame.items)) items.push(...frame.items);
			} else if (frame?.type === "done") {
				done = frame;
				break;
			}
		}
		checkpoint(signal, budget);
		if (done === undefined) throw sessionSearchIndexError("session search stream ended without a terminal done frame");
		return {
			items,
			hasMore: done.hasMore === true,
			complete: done.complete !== false,
			progress: normalizeIndexProgress(done.progress)
		};
	}
	if (typeof sessionSearch.search === "function") {
		const result = await sessionSearch.search(request, options);
		checkpoint(signal, budget);
		return {
			items: Array.isArray(result?.items) ? result.items : [],
			hasMore: result?.hasMore === true,
			complete: result?.complete !== false,
			progress: normalizeIndexProgress(result?.progress)
		};
	}
	throw sessionSearchIndexError("sessionSearch 既不支持 stream 也不支持 search");
}

/**
 * 0.4 索引路径:走 `ctx.sessionSearch`。
 *
 * 为什么不是只把 `sq.searchSessions` 换成 `sessionSearch` 就完事:
 *   · 新接口跨会话搜索是**会话级**命中(每会话一个代表 `match`),scope 按 `cwd` 精确匹配,
 *     且其过滤由调用方负责 —— 所以这里保留 `inScope` 本地复筛、`origins` 排除子代理、
 *     `fields` 排除 title(见 `buildSessionSearchQuery`),并把命中映射回旧形状交给同一条
 *     hydration/自命中过滤管线;
 *   · 当前会话自己是子代理时会被 `origins` 排除,必须用 `searchSession` 单独补回
 *     (旧不变量:当前会话永不排除);
 *   · `cwd` 未知时只做单会话 `searchSession`,保持"更窄"的安全降级;
 *   · `complete === false`(索引还在建立)与 `hasMore` 都如实交给调用方,不冒充完整结论。
 *
 * @returns `{ items, hasMore, complete, indexProgress, indexScope, backend }`。
 */
async function searchViaSessionSearch(sessionSearch, built, { sessionId, cwd, currentIsSubagent, signal, budget }) {
	checkpoint(signal, budget);
	const items = [];
	let hasMore = false;
	let complete = true;
	let progress;
	let withinIncomplete = false;
	let crossIncomplete = false;
	if (built.kind === "workspace") {
		const result = await collectSessionSearch(
			sessionSearch,
			built.request,
			{ signal, preferContentExcerpt: true },
			{ signal, budget }
		);
		checkpoint(signal, budget);
		progress = result.progress;
		const crossComplete = result.complete !== false;
		crossIncomplete = !crossComplete;
		for (const item of result.items) {
			// ★ workspace 命中必须自带合法 sessionId;缺失/非法时不采用,
			//   更不能借用 fallback 把别的命中归到当前会话(防错位/敌意后端)。
			if (typeof item?.sessionId !== "string" || item.sessionId.length === 0 || item.sessionId.includes("\0")) continue;
			// 当前会话是子代理时它会被 origins 过滤掉;若后端仍返回它,由下面的单会话补回统一处理,避免重复。
			if (currentIsSubagent && item.sessionId === sessionId) continue;
			if (!isRequestedSessionSearchMatch(item?.match, built.fields)) continue;
			items.push(sessionSearchItemToLegacyHit(item));
		}
		hasMore = result.hasMore;
		complete = crossComplete;
		if (currentIsSubagent) {
			// 只取当前会话的最佳一条;并**本地核对**返回的会话 id(敌意/错位后端不得塞别的会话)。
			const within = await sessionSearch.searchSession(
				{ sessionId, query: built.query, fields: built.fields, limit: 1 },
				{ signal }
			);
			checkpoint(signal, budget);
			// ★ 严格要求 sessionId 精确等于请求的当前会话:缺失/不一致都**不采用**,
			//   并标 complete=false 触发回退/降级(与下面 cwd 未知分支同一判据)。
			if (within?.sessionId === sessionId) {
				const best = Array.isArray(within?.items) ? within.items[0] : undefined;
				if (best !== undefined && isRequestedSessionSearchMatch(best, built.fields)) {
					items.unshift(sessionSearchItemToLegacyHit(
						{ sessionId, cwd: within?.cwd ?? cwd, match: best },
						{ sessionId, cwd }
					));
				}
				if (within?.complete === false) {
					complete = false;
					withinIncomplete = true;
				}
			} else {
				complete = false;
				withinIncomplete = true;
			}
			// ★ cross 已完整、只是当前子代理的 within 不完整时,不得复用 cross 的
			//   progress 文案(那会误说“索引仍在建立/整体历史未覆盖”);只披露会话缺口。
			if (withinIncomplete && crossComplete) progress = undefined;
		}
		// ★ A1:当前会话补回(unshift)后若超过 limit,后端的 hasMore:false 也不能
		//   让我们静默丢掉一条已经找到的匹配;保守标 true(即使溢出的项后来被过滤)。
		if (items.length > built.limit) hasMore = true;
	} else {
		// cwd 未知:只读当前会话(更窄的安全降级,绝不退化成全局检索)。
		const within = await sessionSearch.searchSession(built.request, { signal });
		checkpoint(signal, budget);
		if (within?.sessionId === sessionId) {
			const list = Array.isArray(within?.items) ? within.items : [];
			for (const match of list) {
				if (!isRequestedSessionSearchMatch(match, built.fields)) continue;
				items.push(sessionSearchItemToLegacyHit(
					{ sessionId, cwd: within?.cwd ?? cwd, match },
					{ sessionId, cwd }
				));
			}
			// ★ 单会话路径与 workspace 路径同样不能静默丢弃超过 limit 的匹配。
			hasMore = within?.hasMore === true || list.length > built.limit;
			complete = within?.complete !== false;
			if (within?.complete === false) withinIncomplete = true;
		} else {
			// 返回的会话 id 与请求不一致:一个字都不采用,并如实标记不完整(触发扫描兜底)。
			complete = false;
			withinIncomplete = true;
		}
	}
	checkpoint(signal, budget);
	return {
		items, hasMore, complete, indexProgress: progress, indexScope: built.kind,
		indexWithinIncomplete: withinIncomplete, indexCrossIncomplete: crossIncomplete,
		backend: "session-search"
	};
}

/**
 * 索引优先 + 扫描兜底。★ **范围 = 当前工作区**(`{sessionId, cwd}` 由调用点解析;
 * `cwd` 拿不到时退化为只读当前会话,是**更窄**的安全降级)。
 *
 * @param sq - `ctx.sessionQuery`。
 * @param args - 工具参数(已校验;★ 只有 query/limit 会被读)。
 * @param options - `{ config, sessionId, cwd, signal, scanBudgetMs }`。
 *                  `sessionId` 是**当前会话**,由调用点解析;拿不到时调用点必须
 *                  fail closed,绝不能把 `undefined` 当成"不加过滤"传下来。
 *                  `signal` 来自 `exec.signal`(官方 `timeoutMs` 不取消工具,
 *                  只有真 Signal 能喊停);`scanBudgetMs` 只是测试用的预算覆盖。
 *                  `budget` 是本次调用的共享预算:`remainingMs()` 会**进一步收紧**各阶段
 *                  的墙钟窗口,硬取消则与 Signal 同语义(中止)。
 * @returns `{ hits, mode, degraded, error, inspected, candidates, stoppedAtLimit,
 *   currentSessionMissing, truncatedWindow, truncatedReason, incomplete }`。
 *   `candidates` 是范围内候选总数;`inspected` 在**扫描路径**是已检查的会话数,
 *   在**索引路径**是"返回命中涉及的会话数"(按 sessionId 去重,不是命中事件数;
 *   也不宣称这些会话的补读都已完成——补读失败由 `degraded` 标注)。
 *   `stoppedAtLimit` 表示"凑够 limit 提前停手"(与 `truncatedWindow` 互斥:预算/窗口才是结果不全)。
 *   `incomplete` 为 true 表示本轮没有覆盖应扫范围(未开始/降级/中止),零命中不得当完整结论。
 */
export async function searchCorpus(sq, args, options) {
	const { config, sessionId, cwd, signal, redaction, budget } = options;
	const limit = Math.min(args.limit ?? config.limit, MAX_LIMIT);
	// ★ 0.4 工作区成员模式:规范化成员集(加当前会话);有效非空才启用,否则回退 cwd。
	//   成员只来自调用点传入的 `workspaceSessionIds`(最终来自 resolveScope 的 registry +
	//   当前会话),绝不读 args/config。
	const members = normalizeWorkspaceMembers(options.workspaceSessionIds, sessionId);
	const memberMode = members.length > 0;
	const memberSet = new Set(members);
	// ★ 范围永远是"当前工作区"(成员模式下是工作区成员;回退时 cwd 拿不到则只查当前会话);
	//   请求里必须带过滤器。
	const request = buildSearchRequest(
		args,
		config,
		memberMode ? { sessionId, cwd, sessionIds: members } : { sessionId, cwd }
	);
	/** 本阶段的墙钟预算 = min(测试覆盖值 / 默认 8s,调用方预算剩余)。 */
	const stageBudgetMs = (fallback) => Math.min(
		options.scanBudgetMs ?? fallback,
		budget === undefined ? Infinity : budget.remainingMs()
	);
	// 本地复用的"这个命中在范围内吗":
	//   · 成员模式 ⇒ 只认成员 id(当前会话或成员集内);同 cwd 但非成员一律丢弃,
	//     成员跨不同 cwd 也保留(不再依赖 hit.cwd);
	//   · 回退模式 ⇒ cwd 已知时同工作区即可,否则只认当前会话。
	// ★ 与 filterRecords 同一套路径归一化:索引后端有权忽略过滤,这道本地复筛必须
	//   和扫描候选用同一个"同一工作区"判据(win32 大小写/分隔符/尾分隔符)。
	const workspaceKey = normalizeWorkspacePath(cwd);
	const inScope = memberMode
		? (hit) => hit.sessionId === sessionId || memberSet.has(hit.sessionId)
		: (workspaceKey !== undefined
			? (hit) => hit.sessionId === sessionId || normalizeWorkspacePath(hit.cwd) === workspaceKey
			: (hit) => hit.sessionId === sessionId);
	const result = {
		hits: [], mode: "index", degraded: undefined, error: undefined,
		inspected: 0, candidates: 0, stoppedAtLimit: false, currentSessionMissing: false,
		truncatedWindow: false, truncatedReason: undefined, incomplete: false,
		backend: undefined, indexHasMore: false, indexScope: undefined, indexProgress: undefined,
		indexWithinIncomplete: false, indexCrossIncomplete: false
	};

	// ---- ① 索引(0.4: ctx.sessionSearch 优先;旧 ctx.sessionQuery.searchSessions 回退) ----
	let indexError;
	let indexResult;
	const sessionSearch = options.sessionSearch;
	if (sessionSearch !== undefined && sessionSearch !== null) {
		const availability = sessionSearchAvailability(sessionSearch);
		if (availability.usable) {
			const built = buildSessionSearchQuery(
				args,
				config,
				memberMode ? { sessionId, cwd, workspaceSessionIds: members } : { sessionId, cwd },
				availability.capabilities
			);
			const methodReady = built.fields.length > 0
				&& (built.kind === "workspace"
					? (typeof sessionSearch.search === "function" || typeof sessionSearch.stream === "function")
					: typeof sessionSearch.searchSession === "function");
			if (methodReady) {
				try {
					indexResult = await searchViaSessionSearch(sessionSearch, built, {
						sessionId,
						cwd,
						currentIsSubagent: options.currentIsSubagent === true,
						signal,
						budget
					});
				} catch (error) {
					// ★ 中止不是"索引坏了":别谎报降级、也别接着扫,如实收尾(ok 值仍为 true)
					if (isAbortError(error, signal)) return abortResult(result, limit, "索引阶段");
					indexError = describeError(error);
					result.error = indexError.text;
				}
			}
		}
	}
	if (indexResult === undefined) {
		// 旧索引路径回退:0.3 及更早的 ctx.sessionQuery.searchSessions。0.4 默认组合下
		// session-query-sqlite 是 openAt:'never',这里会抛 SESSION_QUERY_SEARCH_DISABLED,
		// 由下方的扫描兜底接住;0.3 上则仍是正常的索引路径。
		try {
			checkpoint(signal, budget);
			// ★ 后端读的是 `exec?.signal`(第二参是执行上下文对象,不是 AbortSignal)。
			//   传裸 Signal 会让 `exec.signal === undefined`,索引路径的取消被静默丢弃。
			const page = await sq.searchSessions(request, { signal });
			checkpoint(signal, budget);
			indexResult = {
				items: Array.isArray(page?.items) ? page.items : [],
				hasMore: page?.hasMore === true,
				complete: true,
				backend: "session-query"
			};
			if (indexError !== undefined) {
				// 新索引(sessionSearch)失败但旧索引成功:不显示"服务报错/已降级扫描",
				// 只如实说明回退到了旧 sessionQuery 索引。
				result.error = undefined;
				result.degraded = "sessionSearch 索引不可用,已回退旧 sessionQuery 索引";
			}
		} catch (error) {
			if (isAbortError(error, signal)) return abortResult(result, limit, "索引阶段");
			if (indexError === undefined) {
				indexError = describeError(error);
				result.error = indexError.text;
			}
			result.degraded = "索引检索失败,已用扫描兜底";
		}
	}
	if (indexResult !== undefined) {
		try {
		result.backend = indexResult.backend;
		result.indexScope = indexResult.indexScope;
		result.indexProgress = indexResult.indexProgress;
		result.indexWithinIncomplete = indexResult.indexWithinIncomplete === true;
		result.indexCrossIncomplete = indexResult.indexCrossIncomplete === true;
		const items = indexResult.items;
		// ★ 即便请求里已经限定了范围,这里还要**再挡一道**:索引后端有权忽略过滤
		//   (官方 README 明说这个服务不鉴权、由调用方约束)。别让一个不听话/有 bug
		//   的后端把范围外的会话 id 带进给模型的文本里。
		const seen = new Set();
		const hits = items
			// header 与最佳事件身份冲突时拒绝,不得拿一个会话的范围为另一条事件背书。
			.filter((item) => typeof item?.bestMatch?.sessionId !== "string" || item.bestMatch.sessionId === item?.header?.id)
			.map(normalizeSearchHit)
			.filter(inScope)
			// 当前会话即便本身是 subagent 也要保留(与扫描路径 filterRecords 一致)
			.filter((hit) => !(hit.isSubagent && hit.sessionId !== sessionId))
			// snippet 预筛是乐观的(snippet 可能从块中部截取);hydration 后必须再判完整 doc.text
			.filter((hit) => !isSelfToolCallDoc(hit.type, hit.snippet) && !isOwnRecallDoc(hit.type, hit.snippet))
			.filter((hit) => {
				const key = JSON.stringify([hit.sessionId, hit.seq]);
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
		if (hits.length > 0) {
			// 后端 snippet 已经裁切,可能没有密钥的键名/scheme/@。绝不把它当完整原文。
			// 每个命中都必须补读到完整 doc.text 并核对不是自有回顾产物后才返回;
			// 补取失败/无法核对/判定为自有的命中一律丢弃(必要时回退扫描),
			// 不再以「摘要已省略」形式保留无法判定的定位 —— 否则块中部的旧回顾块
			// 可在 hydration 失败时以 omitted snippet 漏回命中。
			result.hits = hits.slice(0, limit).map((hit) => ({ ...hit, snippet: "", verified: false }));
			const deadline = Date.now() + stageBudgetMs(SCAN_BUDGET_MS);
			await forEachConcurrent(result.hits, SCAN_CONCURRENCY, async (hit) => {
				checkpoint(signal, budget);
				if (!Number.isInteger(hit.seq) || hit.seq < 0 || typeof hit.sessionId !== "string") {
					hit.omit = true;
					hit.dropReason = "unverified";
					return false;
				}
				try {
					const docs = await sq.filterEvents(hit.sessionId, [{ kind: "seq", from: hit.seq, to: hit.seq }]);
					checkpoint(signal, budget);
					const doc = Array.isArray(docs) ? docs.find((entry) => entry?.sessionId === hit.sessionId && entry?.seq === hit.seq) : undefined;
					if (!doc || typeof doc.text !== "string") {
						hit.omit = true;
						hit.dropReason = "unverified";
						return false;
					}
					if (isSelfToolCallDoc(doc.type, doc.text) || isOwnRecallDoc(doc.type, doc.text)) {
						hit.omit = true;
						hit.dropReason = "own";
						return false;
					}
					if (isInjectedUserDoc(doc.type, doc.text)) {
						hit.omit = true;
						hit.dropReason = "injected";
						return false;
					}
					hit.snippet = safeSnippet(doc.text, request.query, redaction);
					// ★ 0.4 sessionSearch 命中只带语义 field(不是事件 type);补读到完整事件后
					//   以真实事件类型/时间/seq 为准,保证渲染行与钻取语义一致。
					if (typeof doc.type === "string") hit.type = doc.type;
					if (typeof doc.time === "number") hit.time = doc.time;
					if (typeof doc.seq === "number") hit.seq = doc.seq;
					hit.verified = true;
				} catch (error) {
					if (isAbortError(error, signal)) throw error;
					// 不回显可能包含历史正文/凭据的异常,也不回退到不完整的原始 snippet;
					// 无法核对的命中直接丢弃。
					hit.omit = true;
					hit.dropReason = "unverified";
				}
				return false;
			}, { deadline });
			checkpoint(signal, budget);
			const droppedHits = result.hits.filter((hit) => hit.omit || hit.verified !== true);
			result.hits = result.hits.filter((hit) => !hit.omit && hit.verified === true);
			// ★ N1:渲染文字写的是"检查了 N 个**会话**"。索引命中是**事件**,
			//   同一会话可以有多个 seq ⇒ 这里按 sessionId 去重后再计数;
			//   直接写 `hits.length` 会把事件数冒充成会话数。
			result.inspected = new Set(
				result.hits.map((hit) => hit.sessionId).filter((id) => typeof id === "string")
			).size;
			if (droppedHits.length > 0) {
				// 区分丢弃原因:已安全取到并识别为宿主注入/自有回顾,与“取不到完整事件”
				// 不是同一件事;后者才是安全核对失败。文案不暴露具体正文/异常。
				const unverifiedDropped = droppedHits.filter((hit) => hit.dropReason === "unverified" || hit.dropReason === undefined).length;
				const injectedDropped = droppedHits.filter((hit) => hit.dropReason === "injected").length;
				const ownDropped = droppedHits.filter((hit) => hit.dropReason === "own").length;
				const reasons = [];
				if (unverifiedDropped > 0) reasons.push("无法安全取得完整事件");
				if (injectedDropped > 0) reasons.push("宿主注入");
				if (ownDropped > 0) reasons.push("自有回顾");
				result.degraded = `部分索引命中已丢弃(${reasons.join(" / ")})`;
			}
			if (result.hits.length > 0) {
				// ★ 0.4 索引覆盖不全(仍在建立)时,命中的只是"已有索引的部分":如实标注不完整。
				if (indexResult.complete === false) {
					result.incomplete = true;
					if (result.degraded === undefined) {
						result.degraded = indexIncompleteNotice({
							indexScope: result.indexScope,
							indexProgress: result.indexProgress,
							indexWithinIncomplete: result.indexWithinIncomplete,
							indexCrossIncomplete: result.indexCrossIncomplete
						});
					}
				}
				if (indexResult.hasMore === true) result.indexHasMore = true;
				return result;
			}
		}
		// ★ 保留“部分索引命中被丢弃(原因)”的诊断信息,不被通用兜底提示覆盖;
		//   没有丢弃记录时仍保持原先的单一文案。
		{
			const fallbackNotice = "索引没有可用命中(或命中无法安全核对),已用扫描兜底(索引可能未建立或被禁用)";
			result.degraded = result.degraded === undefined ? fallbackNotice : `${result.degraded};${fallbackNotice}`;
		}
		} catch (error) {
			// 补读/核对阶段的取消(或预算硬取消)与旧实现同一语义:交回已核对的部分并标注中止。
			if (isAbortError(error, signal)) return abortResult(result, limit, "索引阶段");
			throw error;
		}
	}
	result.mode = "scan";
	// ★ 索引阶段的 inspected 只是"命中涉及会话数",不是扫描进度。回退扫描后必须归零,
	//   否则候选为 0 的降级路径会拿它冒充"检查了 1 个会话"。
	result.inspected = 0;

	// ---- ② 扫描兜底(只解压范围内的会话)----
	let records;
	try {
		records = await sq.listSessions(signal);
	} catch (error) {
		if (isAbortError(error, signal)) return abortResult(result, limit, "读取会话列表阶段");
		result.error = describeError(error).text;
		result.degraded = "连会话列表也读不到,本次无法检索";
		result.incomplete = true;
		return result;
	}
	// ★ 成员模式:只取成员集内的会话,再排除非当前子代理(当前会话可能是子代理,绝不排除);
	//   回退模式:同 cwd 的非子代理会话 + 当前会话自己。
	const candidates = memberMode
		? filterRecords(records, { sessionIds: members, currentSessionId: sessionId })
			.filter((record) => record.sessionId === sessionId || !record.isSubagent)
		: filterRecords(records, { cwd, currentSessionId: sessionId });
	if (candidates.length === 0) {
		// ★ 如实说出来:否则"当前会话不在列表里"会被模型读成"这里真的没有"。
		//   官方 `listSessions()` 声称包含 live 会话,但这是宿主的实现细节,
		//   不该让一句"没有命中"替它撒谎。
		result.degraded = "当前会话没有出现在会话列表里,本次没能扫描(不是'历史里没有')";
		result.incomplete = true;
		return result;
	}
	// ★ 候选顺序:当前会话永远第一,其余保持 `listSessions()` 的 newest-first。
	//   这是"当前会话优先 + 惰性扩张"策略的落点:当前会话**单独**先扫,再从最近的
	//   会话开始并发扩展,凑够 limit 立即停,不设固定的最低候选数。
	// ⚠️ 当前会话可能不在 `listSessions()` 里(cwd 已知时仍可能有邻居候选):
	//   那时"当前会话优先"并不成立,要如实披露(见下面的 `currentSessionMissing`)。
	const currentSessionMissing = !candidates.some((record) => record.sessionId === sessionId);
	if (currentSessionMissing) {
		result.currentSessionMissing = true;
		result.incomplete = true;
		result.degraded = result.degraded === undefined
			? "当前会话没有出现在会话列表里,本次只扫描了同工作区的其它会话(不是'历史里没有')"
			: `${result.degraded};当前会话没有出现在会话列表里,本次只扫描了同工作区的其它会话`;
	}
	const ordered = orderScanCandidates(candidates, sessionId);
	const window = ordered.slice(0, INSPECT_MAX);
	const totalInScope = candidates.length;
	const query = request.query;
	const found = [];
	let inspected = 0;
	let stoppedAtLimit = false;
	const deadline = Date.now() + stageBudgetMs(SCAN_BUDGET_MS);
	let budgetExhausted = false;

	/** 扫一个会话:每个会话只取**最近的一条**命中(保持既有排序语义)。 */
	const scanOne = async (record) => {
		checkpoint(signal, budget);
		inspected += 1;
		try {
			const docs = await sq.filterEvents(record.sessionId, [{ kind: "text", text: query }]);
			// 已经解码完成的本次命中可安全返回;下方处理完再检查取消,不启动下一次读取。
			// ★★ 本地复筛(与索引路径那道同源):官方 `SessionEventSearchDocument` **带
			//   `sessionId` 字段**,所以这里能独立核对"这条文档真的属于我刚问的那个会话吗"。
			//   不加这一道的话,一个不听话/有 bug 的后端把**别的会话**的正文塞回来,
			//   就会原样漏进给模型的文本。
			const mine = Array.isArray(docs)
				? docs.filter((item) => typeof item?.sessionId !== "string" || item.sessionId === record.sessionId)
					// ★ 排除"本插件自己那次调用"(见 isSelfToolCallDoc):它会把真命中挤掉
					// 以及它自己旧的回顾块/ recall_history 输出
					.filter((item) => !isSelfToolCallDoc(item?.type, item?.text) && !isOwnRecallDoc(item?.type, item?.text))
					// ★ C2:宿主注入(user/message)不能当历史命中,否则 0.4 checkpoint 的
					//   <recent-messages>/<system-reminder>/审批等噪声会挤掉更早的真人命中。
					.filter((item) => !isInjectedUserDoc(item?.type, item?.text))
				: [];
			const doc = mine.length > 0 ? mine[mine.length - 1] : undefined;
			if (doc) {
				found.push(normalizeSearchHit({
					header: { id: record.sessionId, cwd: record.cwd, createdAt: record.createdAt },
					live: record.live,
					persisted: record.persisted,
					bestMatch: { ...doc, snippet: safeSnippet(doc.text, query, redaction) }
				}));
			}
			signal?.throwIfAborted();
			budget?.check();
		} catch (error) {
			if (isAbortError(error, signal)) throw error;
			// ★ 单个会话读失败 ⇒ 这个会话**没有检查完**:零命中不得表述成"范围内没有"。
			//   用独立的 incomplete 标记,而不是让渲染层看 result.error —— 索引失败后
			//   扫描成功兜底时 result.error 仍然存在,但那次是**完整**的。
			result.incomplete = true;
			if (!result.error) result.error = describeError(error).text;
		}
	};

	try {
		// 窗口为空时也要能看见"已经中止"这件事
		checkpoint(signal, budget);
		const firstIsCurrent = window.length > 0 && window[0].sessionId === sessionId;
		let startIndex = 0;
		if (firstIsCurrent) {
			if (Date.now() < deadline && !budget?.timeExpired()) {
				// ① 当前会话**单独**先扫:先拿到最相关的一条,也不让并发提前拉起别的会话。
				await scanOne(window[0]);
				startIndex = 1;
			} else {
				budgetExhausted = true;   // 预算一开始就用尽:一个会话都不扫
			}
		}
		// ② 其余候选并发惰性扩张:凑够 limit 立即停,没扫到的会话如实披露。
		if (!budgetExhausted && found.length < limit && startIndex < window.length) {
			const outcome = await forEachConcurrent(window.slice(startIndex), SCAN_CONCURRENCY, async (record) => {
				await scanOne(record);
				if (found.length >= limit) {
					stoppedAtLimit = true;
					return true;
				}
				return false;
			}, { deadline });
			budgetExhausted = outcome.budgetExhausted;
		} else if (!budgetExhausted && found.length >= limit) {
			stoppedAtLimit = true;
		}
		// ★ 收尾前再问一次信号:否则"扫描途中被取消"会被漏掉,结果就会被当成"扫完了"。
		checkpoint(signal, budget);
	} catch (error) {
		if (!isAbortError(error, signal)) throw error;
		// ★ 中止的部分结果照样交回去(已经解压出来的命中丢掉才是真的浪费)
		result.inspected = inspected;
		result.candidates = totalInScope;
		found.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
		result.hits = found.slice(0, limit);
		return abortResult(result, limit, "扫描阶段");
	}
	result.inspected = inspected;
	result.candidates = totalInScope;
	// ★ 提前停手不是"结果不全":返回的正是调用方要的 limit 条。但没检查的会话要如实
	//   写出来,所以单独给 `stoppedAtLimit`(渲染层用一行 ℹ 说明),不与"截断"混为一谈。
	// ⚠️ 预算耗尽优先:若 budgetExhausted 与"凑够 limit"同时发生(worker 时序上完全
	//   可能),结果是**因预算不全**,不能再宣称"提前停手是正常收尾" —— 否则正文会
	//   同时出现"预算耗尽结果可能不全"和"命中数已达上限"两套矛盾口径。
	result.stoppedAtLimit = !budgetExhausted && stoppedAtLimit && totalInScope > inspected;
	// 预算用尽 / 候选窗口用尽才是"结果不全",共用一个截断通道,但原因分开写
	result.truncatedReason = budgetExhausted ? "budget"
		: (result.stoppedAtLimit ? undefined : (totalInScope > INSPECT_MAX ? "window" : undefined));
	result.truncatedWindow = result.truncatedReason !== undefined;
	found.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
	// ★ 这里**不**为命中补标题(`readTitleSnapshots` 每个 id 都要重新解压整条日志,
	//   只为一个装饰性标题不值)。标题只用于给"别的会话列表"贴标签,而本插件不列
	//   别的会话 —— 顺带省掉一次整档解码。
	result.hits = found.slice(0, limit);
	return result;
}

/**
 * 中止(Signal 被取消)不是检索失败:交回已经拿到的部分,并让渲染层显式写出"不完整"。
 * @param result - 正在构造的结果。
 * @param limit - 返回条数上限。
 * @param stage - 在哪一步被中止(要能照着排查)。
 */
function abortResult(result, limit, stage) {
	result.mode = "aborted";
	// 具体是"中止"这件事由 truncatedReason 那条披露去说,这里只补上**在哪一步**
	result.degraded = `本轮已中止(${stage})`;
	result.truncatedWindow = true;
	result.truncatedReason = "abort";
	result.hits = result.hits.filter((hit) => !hit.omit).slice(0, limit);
	return result;
}

/**
 * 以某个 (sessionId, seq) 为中心展开原文。
 * @param sq - `ctx.sessionQuery`。
 * @param args - 工具参数(已校验;★ `sessionId` 由调用点保证等于当前会话)。
 * @param config - 规整后的配置。
 * @param signal - 可选的 AbortSignal(`readEvent` 接受它)。
 * @returns `{ ok, events, startSeq, endSeq, targetSeq, inheritedEventCount, clamped }`
 *          或 `{ ok:false, error }`。
 */
export async function expandAt(sq, args, config, signal, budget = undefined) {
	const request = buildReadEventRequest(args, config);
	const clamped = {
		before: (args.before ?? config.before) > request.before,
		after: (args.after ?? config.after) > request.after
	};
	try {
		checkpoint(signal, budget);
		const window = await sq.readEvent(request, signal);
		checkpoint(signal, budget);
		const events = Array.isArray(window?.events) ? window.events : [];
		const startSeq = window?.startSeq;
		const endSeq = window?.endSeq;
		const seqOk = (value) => Number.isSafeInteger(value) && value >= 0;
		const windowOk = window?.session?.id === request.sessionId
			&& seqOk(startSeq) && seqOk(endSeq) && startSeq <= endSeq
			&& seqOk(request.seq) && request.seq >= startSeq && request.seq <= endSeq
			&& events.length > 0
			&& events.every((event) => seqOk(event?.seq) && event.seq >= startSeq && event.seq <= endSeq)
			&& events.some((event) => event?.seq === request.seq);
		if (!windowOk) {
			return { ok: false, code: "SESSION_QUERY_SCOPE_MISMATCH", error: "宿主返回的事件窗口与请求会话不一致,已拒绝读取内容", clamped };
		}
		return {
			ok: true,
			sessionId: typeof window?.session?.id === "string" ? window.session.id : request.sessionId,
			startSeq: typeof window?.startSeq === "number" ? window.startSeq : null,
			endSeq: typeof window?.endSeq === "number" ? window.endSeq : null,
			targetSeq: request.seq,
			inheritedEventCount: typeof window?.inheritedEventCount === "number" ? window.inheritedEventCount : null,
			events: events.map((event) => ({
				seq: typeof event?.seq === "number" ? event.seq : null,
				type: typeof event?.type === "string" ? event.type : null,
				time: typeof event?.time === "number" ? event.time : null,
				text: extractText(event)
			})),
			clamped
		};
	} catch (error) {
		// 取消/中止交给上层 failureFor 统一映射为 SESSION_QUERY_CANCELLED;
		// 不能在这里 describeError 成 SESSION_QUERY_UNKNOWN 并回显 reason 文本。
		if (isAbortError(error, signal)) throw error;
		const described = describeError(error);
		return { ok: false, error: described.text, code: described.code, clamped };
	}
}

/**
 * 没给 seq 时的兜底:读该会话的当前模型表层,取最后 N 个事件。
 * (官方 `readSurface` 会 load+validate 整条日志,所以只在显式请求时用。)
 * @param sq - `ctx.sessionQuery`。
 * @param sessionId - 目标会话。
 * @param options - `{ limit = 8 }`。真实 `readSurface(sessionId)` 只收一个参数
 *                  (0.2.1-rc.1 起即如此),不接受 signal;本函数不再接受/透传 signal。
 *                  生产代码当前未调用 `expandTail`(仅测试/内部 API)。
 */
export async function expandTail(sq, sessionId, { limit = 8 } = {}) {
	try {
		if (typeof sq.readSurface !== "function") {
			return { ok: false, error: "ctx.sessionQuery.readSurface 不可用", code: "SESSION_QUERY_UNSUPPORTED" };
		}
		const surface = await sq.readSurface(sessionId);
		const events = Array.isArray(surface?.events) ? surface.events : [];
		const tail = events
			.slice()
			.sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
			.slice(-limit);
		return {
			ok: true,
			sessionId: typeof surface?.session?.id === "string" ? surface.session.id : sessionId,
			startSeq: typeof tail[0]?.seq === "number" ? tail[0].seq : null,
			endSeq: typeof tail[tail.length - 1]?.seq === "number" ? tail[tail.length - 1].seq : null,
			targetSeq: null,
			inheritedEventCount: typeof surface?.inheritedEventCount === "number" ? surface.inheritedEventCount : null,
			events: tail.map((event) => ({
				seq: typeof event?.seq === "number" ? event.seq : null,
				type: typeof event?.type === "string" ? event.type : null,
				time: typeof event?.time === "number" ? event.time : null,
				text: extractText(event)
			})),
			clamped: { before: false, after: false }
		};
	} catch (error) {
		const described = describeError(error);
		return { ok: false, error: described.text, code: described.code };
	}
}
