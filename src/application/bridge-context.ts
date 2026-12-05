import { ownKeyForMsg, routeIsThreadRoot, threadSessionKey } from "../common/session-routing";
function createBridgeContext(deps) {
	/**
	* 1.0.20（方案③）: p2pThreadSessions 不再当总开关，只保留 1.0.15 兼容语义：
	* 置 true 时未登记的 root 也当话题；默认 false 就是「只有登记过的固定话题才分会话」。
	*/
	const legacyTopicsOn = () => deps.cfg?.().p2pThreadSessions === true;
	/** 1.0.20: rootId 是不是本地登记的固定话题根（routes.json 命中才认，老话题记录也算）。 */
	const isThreadRoot = (chatId, rootId) => {
		if (!chatId || !rootId) return false;
		return routeIsThreadRoot(deps.router?.get?.(threadSessionKey(chatId, rootId)), rootId);
	};
	const ownKey = (msg) => ownKeyForMsg(msg, legacyTopicsOn(), isThreadRoot);
	let _conversations;
	let _transport;
	let _outbox;
	let _forwarder;
	let _compensation;
	let _botOpenId;
	let _started = false;
	return {
		get conversations() {
			return _conversations;
		},
		setConversations(v) {
			_conversations = v;
		},
		get backend() {
			return deps.backend;
		},
		get transport() {
			return _transport;
		},
		setTransport(v) {
			_transport = v;
		},
		get outbox() {
			return _outbox;
		},
		setOutbox(v) {
			_outbox = v;
		},
		get router() {
			return deps.router;
		},
		get forwarder() {
			return _forwarder;
		},
		setForwarder(v) {
			_forwarder = v;
		},
		get compensation() {
			return _compensation;
		},
		setCompensation(v) {
			_compensation = v;
		},
		get sender() {
			return deps.sender;
		},
		get attachments() {
			return deps.attachmentsRef?.();
		},
		get logger() {
			return deps.logger;
		},
		get cfg() {
			return deps.cfg;
		},
		get configStore() {
			return deps.configStore;
		},
		get status() {
			return deps.status;
		},
		botOpenId: () => _botOpenId,
		setBotOpenId(v) {
			_botOpenId = v;
		},
		started: () => _started,
		setStarted(v) {
			_started = v;
		},
		conversationKeyFor: (msg) => ownKey(msg),
		/** 1.0.20: 供 index 的发送层判断 rootId 是不是已登记的固定话题根。 */
		isThreadRoot,
		/** 1.0.20: 消息所属的固定话题根（rootId 命中本地登记才返回）；群聊/关开关/未登记/主窗口返回 ""。 */
		threadRootFor(msg) {
			if (!isThreadRoot(msg?.chatId, msg?.rootId)) return "";
			return msg.rootId;
		},
		/** 1.0.20: 用户手动「引用回复」的引用目标（rootId 有值但未登记）——回复要落回它，但不建话题键。 */
		quoteRootFor(msg) {
			if (msg?.chatType !== "p2p") return "";
			if (!msg.rootId || isThreadRoot(msg.chatId, msg.rootId)) return "";
			return msg.rootId;
		},
		/** 1.0.20: 命令归属的会话键——卡片回调自带的 sk 最优先；话题内命令落本话题；主窗口命令落主窗口会话。 */
		commandKeyFor(msg) {
			if (typeof msg?.sessionKey === "string" && msg.sessionKey) return msg.sessionKey;
			return ownKey(msg);
		},
		routeFor(key) {
			return deps.router?.get(key);
		},
		async markDone(key, triggerMessageId) {
			if (!triggerMessageId || !deps.sender) return;
			const doneEmoji = deps.cfg().reactions.done || "DONE";
			deps.logger.info(`markDone: ${key} -> ${triggerMessageId} (${doneEmoji})`);
			try {
				await deps.sender.addReaction(triggerMessageId, doneEmoji);
			} catch (err) {
				deps.logger.warn(`markDone reaction failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	};
}
export { createBridgeContext };
