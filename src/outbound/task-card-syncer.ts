import { buildTaskBoardCard } from "../presentation/task-cards";
import { withSessionKey } from "../presentation/cards";
import { randomUUID } from "node:crypto";
function createTaskCardSyncer(opts) {
	const states = /* @__PURE__ */ new Map();
	const timers = /* @__PURE__ */ new Map();
	const inFlight = /* @__PURE__ */ new Set();
	const debounceMs = opts.debounceMs ?? 1500;
	const now = opts.now ?? Date.now;
	const ensureState = (sessionKey, workspacePath) => {
		let st = states.get(sessionKey);
		if (!st) {
			st = {
				sessionKey,
				sequence: 0,
				todos: [],
				workspacePath,
				isFolded: true,
				lastUpdatedAt: now()
			};
			states.set(sessionKey, st);
		}
		if (workspacePath) st.workspacePath = workspacePath;
		return st;
	};
	const extractCardId = (res) => res?.card_id ?? res?.data?.card_id;
	async function pushCard(sessionKey) {
		const st = states.get(sessionKey);
		if (!st) return;
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		if (inFlight.has(sessionKey)) {
			scheduleDebounce(sessionKey);
			return;
		}
		inFlight.add(sessionKey);
		st.lastUpdatedAt = now();
		try {
			const cardPayload = buildTaskBoardCard(st);
			// 1.0.15: 任务板按钮带上会话键，单聊话题里点的按钮能还原到本会话。
			const cardJsonStr = JSON.stringify(withSessionKey(cardPayload, sessionKey));
			if (!st.cardEntityId) {
				const createRes = await opts.api.createCard({
					type: "card_json",
					data: cardJsonStr
				});
				const cardId = extractCardId(createRes);
				if (!cardId) throw new Error("TaskCard create returned no card_id");
				st.cardEntityId = cardId;
				st.sequence = 1;
				if (opts.deliverCard && opts.routeFor) {
					const route = opts.routeFor(sessionKey);
					if (route?.chatId) await opts.deliverCard({
						chatId: route.chatId,
						cardId,
						sessionKey
					});
				} else await opts.api.deliverCard(cardId);
			} else {
				st.sequence += 1;
				await opts.api.updateCard(st.cardEntityId, {
					card: {
						type: "card_json",
						data: cardJsonStr
					},
					sequence: st.sequence,
					uuid: randomUUID()
				});
			}
		} catch (err) {
			opts.onError?.(err);
		} finally {
			inFlight.delete(sessionKey);
		}
	}
	function scheduleDebounce(sessionKey) {
		if (timers.has(sessionKey)) return;
		const timer = setTimeout(() => {
			timers.delete(sessionKey);
			pushCard(sessionKey);
		}, debounceMs);
		timers.set(sessionKey, timer);
	}
	async function updateGoal(sessionKey, goal, workspacePath) {
		const st = ensureState(sessionKey, workspacePath);
		st.goal = goal;
		if (goal.phase === "complete" || !st.cardEntityId) await pushCard(sessionKey);
		else scheduleDebounce(sessionKey);
	}
	async function updateTodos(sessionKey, todos, workspacePath) {
		const st = ensureState(sessionKey, workspacePath);
		st.todos = todos;
		const allCompleted = todos.length > 0 && todos.every((t) => t.status === "completed");
		if (!st.cardEntityId || allCompleted) await pushCard(sessionKey);
		else scheduleDebounce(sessionKey);
	}
	async function toggleFold(sessionKey, isFolded) {
		const st = states.get(sessionKey);
		if (!st) return;
		st.isFolded = isFolded ?? !st.isFolded;
		await pushCard(sessionKey);
	}
	function getState(sessionKey) {
		return states.get(sessionKey);
	}
	async function flush(sessionKey) {
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		await pushCard(sessionKey);
	}
	function disposeSession(sessionKey) {
		const timer = timers.get(sessionKey);
		if (timer) {
			clearTimeout(timer);
			timers.delete(sessionKey);
		}
		states.delete(sessionKey);
		inFlight.delete(sessionKey);
	}
	return {
		updateGoal,
		updateTodos,
		toggleFold,
		getState,
		flush,
		disposeSession
	};
}
export { createTaskCardSyncer };
