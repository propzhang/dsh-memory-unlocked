/**
 * 测试用假件:假 ctx、假 sessionQuery。
 *
 * 之所以手写而不是用 mock 库:这个插件**不允许 npm install**(硬性约束),
 * 而且标准 `node:test` 足够。另外手写的假件能把"官方契约的哪一部分被用到了"
 * 显式写出来 —— 接线层测试的价值就在这里。
 */

/**
 * 消息 id 计数器。
 *
 * 真实 `UserMessage` 必带 `id` 与 `source`(DSH 0.2.x/0.3.x 的加载校验强制),
 * 而 `findTrigger` 现在只认 `source.kind === "user"`。helper 统一补齐,
 * 旧测试里"人类消息"的语义才与生产一致;需要畸形/非人类 source 的用例用
 * `sourcedMessage` / `noSourceMessage` 或显式 `extra` 覆盖。
 */
let messageSequence = 0;

/** 造一条人类提交的用户消息(默认带 `id` 与 `source:{kind:"user"}`;`extra` 可覆盖)。 */
export function userMessage(text, extra = {}) {
	messageSequence += 1;
	return {
		role: "user",
		content: [{ type: "text", text }],
		id: `user-message-${messageSequence}`,
		source: { kind: "user" },
		...extra
	};
}

/** 造一条指定 `source` 的用户消息(非人类来源 / 畸形 source 矩阵用)。 */
export function sourcedMessage(text, source, extra = {}) {
	return userMessage(text, { ...extra, source });
}

/** 造一条**缺省 `source`** 的 user 消息(旧日志 / 畸形输入;严格判据下不算人类)。 */
export function noSourceMessage(text, extra = {}) {
	messageSequence += 1;
	const { source: _ignored, ...rest } = extra;
	return {
		role: "user",
		content: [{ type: "text", text }],
		id: `user-message-nosource-${messageSequence}`,
		...rest
	};
}

/** 造一个会话记录(官方 SessionRecord 形状)。 */
export function sessionRecord(id, { cwd = "C:\\work", createdAt = 1, origin, parentSession } = {}) {
	const header = { id, cwd, createdAt, isSeeded: false };
	if (origin) header.origin = origin;
	if (typeof parentSession === "string") header.parentSession = parentSession;
	return { header, live: false, persisted: true };
}

/**
 * 假 sessionQuery。每个方法都可以被覆盖成"抛错"或自定义返回值。
 * @param overrides - 覆盖任意方法。
 */
export function fakeSessionQuery(overrides = {}) {
	const calls = { searchSessions: [], listSessions: 0, filterEvents: [], filterSessions: [], readEvent: [], readSurface: [], readTitleSnapshots: [] };
	const base = {
		async searchSessions(request) {
			calls.searchSessions.push(request);
			return { items: [] };
		},
		async listSessions() {
			calls.listSessions += 1;
			return [];
		},
		// ★ 工作区校验用(`recall_expand` 判定请求的会话是否属于当前工作区)。
		//   默认返回空 ⇒ "不属于" ⇒ 拒绝:测试想放行就自己覆盖成返回一条。
		async filterSessions(filters) {
			calls.filterSessions.push(filters);
			return [];
		},
		async filterEvents(sessionId, filters) {
			calls.filterEvents.push({ sessionId, filters });
			return [];
		},
		// ★ 默认窗口必须**与请求自洽**(真实 SessionEvent 形状:无 sessionId/surface,
		//   带 surfaceOp;窗口含目标 seq)。`expandAt` 会校验窗口一致性,
		//   不自洽的默认夹具会让"只想测信号透传"的用例悄悄走成 SCOPE_MISMATCH。
		async readEvent(request) {
			calls.readEvent.push(request);
			const seq = Number.isInteger(request?.seq) && request.seq >= 0 ? request.seq : 1;
			return {
				session: { id: request?.sessionId },
				inheritedEventCount: 0,
				startSeq: seq,
				endSeq: seq,
				target: { seq },
				events: [{
					seq,
					type: "user/message",
					time: 1,
					surfaceOp: "append",
					data: { content: [{ type: "text", text: "默认窗口事件" }] }
				}]
			};
		},
		async readSurface(sessionId) {
			calls.readSurface.push(sessionId);
			return { session: { id: sessionId }, inheritedEventCount: 0, capturedThroughSeq: 0, events: [] };
		},
		async readTitleSnapshots(ids) {
			calls.readTitleSnapshots.push(ids);
			return ids.map((sessionId) => ({ sessionId, status: "fulfilled", value: { session: { id: sessionId } } }));
		}
	};
	return { sq: { ...base, ...overrides }, calls };
}

/**
 * 假 ctx。记录注册了哪些工具/命令/监听器/effect。
 *
 * ★ `cwd` 参数不由插件读取:检索范围只来自 agent(见 `resolveSessionId`),
 *   `ctx.cwd` 在生产宿主的 ctx 上也不存在(cwd 是 `SessionHeader` 的字段)。
 *   保留参数只是免得改一堆只传不改的调用点。
 * ★ `workspaceRegistry` 是 DSH 0.4 的可选服务(默认 undefined ⇒ 旧测试走 cwd 回退);
 *   需要测成员范围时传入带 `resolveBySession(sessionId)` 的假 registry。
 */
export function fakeCtx({ sessionQuery, sessionSearch, workspaceRegistry, cwd } = {}) {
	const tools = new Map();
	const commands = [];
	const listeners = new Map();
	const effects = [];
	const commandsService = {
		register(definition) {
			commands.push(definition);
			return () => {
				const at = commands.indexOf(definition);
				if (at >= 0) commands.splice(at, 1);
			};
		}
	};
	const ctx = {
		cwd,
		tools: {
			register(definition) {
				tools.set(definition.name, definition);
				return () => tools.delete(definition.name);
			}
		},
		get(name) {
			if (name === "commands") return commandsService;
			if (name === "sessionQuery") return sessionQuery;
			if (name === "sessionSearch") return sessionSearch;
			if (name === "workspaceRegistry") return workspaceRegistry;
			return undefined;
		},
		on(event, handler) {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		},
		effect(fn, label) {
			effects.push(label);
			return fn();
		}
	};
	return { ctx, tools, commands, listeners, effects };
}
