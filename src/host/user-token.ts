/**
* 以「用户本人」身份调飞书开放平台：设备码授权（免 redirect_uri 白名单）、
* refresh_token 续期、以及 user_access_token 发消息。
*
* 协议参考飞书 OAuth 2.0 device flow：
*  - 授权发起：accounts.feishu.cn / oauth / v1 / device_authorization（Basic appId:appSecret）
*  - 换令牌：open.feishu.cn / open-apis / authen / v2 / oauth / token（grant_type=device_code）
*  - 续期：同一端点 grant_type=refresh_token
*/
const ACCOUNTS_BASE = { feishu: "https://accounts.feishu.cn", lark: "https://accounts.larksuite.com" };
const OPEN_BASE = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" };
/** 凭据引用（与机器人应用凭据分开存）。 */
const USER_TOKEN_REF = "LARK_LINK_USER_TOKEN";
/** 授权页展示的权限：发消息 + 读自己身份 + offline_access（没有它飞书不返回 refresh_token，2 小时就失效）。 */
const DEFAULT_USER_SCOPES = ["im:message", "im:message.send_as_user", "im:chat", "auth:user.id:read", "offline_access"];
/** 令牌剩余有效期低于该值时提前续期。 */
const REFRESH_MARGIN_MS = 120 * 1e3;
function parseUserToken(raw) {
	if (!raw) return void 0;
	try {
		const p = JSON.parse(raw);
		if (typeof p.accessToken !== "string" || p.accessToken === "") return void 0;
		if (typeof p.refreshToken !== "string" || p.refreshToken === "") return void 0;
		if (typeof p.expiresAt !== "number") return void 0;
		const out = {
			accessToken: p.accessToken,
			refreshToken: p.refreshToken,
			expiresAt: p.expiresAt,
			appId: typeof p.appId === "string" ? p.appId : ""
		};
		if (typeof p.scope === "string") out.scope = p.scope;
		if (typeof p.openId === "string") out.openId = p.openId;
		if (typeof p.name === "string") out.name = p.name;
		return out;
	} catch {
		return;
	}
}
async function loadUserToken(store, ref = USER_TOKEN_REF) {
	return parseUserToken((await store.resolve(ref))?.value);
}
async function saveUserToken(store, state, ref = USER_TOKEN_REF) {
	await store.set(ref, JSON.stringify(state));
}
async function postTokenPayload(url, body, appId, appSecret) {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
		body: new URLSearchParams(body).toString()
	});
	const json = await res.json().catch(() => ({}));
	return { http: res.status, json };
}
/** 换取 / 续期 user_access_token；成功后归一成 UserTokenState。 */
function toState(json, appId, prev) {
	const d = json;
	if (d.code !== void 0 && d.code !== 0) return { error: `code=${d.code} ${d.msg ?? d.error_description ?? ""}`.trim() };
	if (!d.access_token) return { error: d.error_description ?? d.error ?? "no access_token in response" };
	const expiresIn = typeof d.expires_in === "number" && d.expires_in > 0 ? d.expires_in : 7200;
	const refreshExpiresIn = typeof d.refresh_token_expires_in === "number" && d.refresh_token_expires_in > 0 ? d.refresh_token_expires_in : 30 * 24 * 3600;
	const state = {
		accessToken: d.access_token,
		refreshToken: d.refresh_token ?? prev?.refreshToken ?? "",
		expiresAt: Date.now() + expiresIn * 1e3,
		appId
	};
	if (typeof d.scope === "string") state.scope = d.scope;
	if (prev?.openId) state.openId = prev.openId;
	if (prev?.name) state.name = prev.name;
	return { state, refreshExpiresAt: Date.now() + refreshExpiresIn * 1e3 };
}
/** 设备码授权第一步：拿 verification_uri_complete + device_code（只返回，不起本地服务）。 */
async function beginDeviceAuth(opts) {
	const base = ACCOUNTS_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : DEFAULT_USER_SCOPES;
	const res = await fetch(`${base}/oauth/v1/device_authorization`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(`${opts.appId}:${opts.appSecret}`).toString("base64")}`
		},
		body: new URLSearchParams({
			client_id: opts.appId,
			scope: scopes.join(" ")
		}).toString()
	});
	const json = await res.json().catch(() => ({}));
	const d = json;
	if (!d.device_code || !d.verification_uri_complete) return { error: d.error_description ?? d.error ?? `device_authorization failed (HTTP ${res.status})` };
	return {
		deviceCode: d.device_code,
		userCode: d.user_code ?? "",
		verificationUriComplete: d.verification_uri_complete,
		interval: typeof d.interval === "number" ? d.interval : 5,
		expiresIn: typeof d.expires_in === "number" ? d.expires_in : 600
	};
}
/** 设备码授权第二步：单次轮询。pending=true 表示用户还没点。 */
async function pollDeviceAuth(opts) {
	const base = OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const { http, json } = await postTokenPayload(`${base}/open-apis/authen/v2/oauth/token`, {
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		client_id: opts.appId,
		client_secret: opts.appSecret,
		device_code: opts.deviceCode
	}, opts.appId, opts.appSecret);
	const d = json;
	if (!d.access_token) {
		const err = d.error ?? d.code;
		if (err === "authorization_pending" || d.code === 20031) return { pending: true };
		if (err === "slow_down" || d.code === 20030) return { pending: true, slowDown: true };
		return { error: d.error_description ?? d.msg ?? d.error ?? `token request failed (HTTP ${http})` };
	}
	return toState(json, opts.appId);
}
/** 用 refresh_token 续期；失败说明需要重新授权。 */
async function refreshUserToken(opts) {
	const base = OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const { http, json } = await postTokenPayload(`${base}/open-apis/authen/v2/oauth/token`, {
		grant_type: "refresh_token",
		client_id: opts.appId,
		client_secret: opts.appSecret,
		refresh_token: opts.refreshToken
	}, opts.appId, opts.appSecret);
	const d = json;
	if (typeof d.code === "number" && d.code !== 0) return { error: `code=${d.code} ${d.msg ?? ""}`.trim() };
	if (!d.access_token) return { error: d.error_description ?? d.error ?? `refresh failed (HTTP ${http})` };
	return toState(json, opts.appId, { refreshToken: opts.refreshToken, openId: opts.openId, name: opts.name });
}
/** 取可用的 access token；快要过期先用 refresh_token 续。返回错误字符串表示需要重新授权。 */
async function ensureUserToken(opts) {
	const st = opts.state ?? await loadUserToken(opts.store, opts.ref);
	if (!st) return { error: "尚未授权（凭据里没有 user token），请先运行 lark_authorize_as_user" };
	if (st.expiresAt - Date.now() > REFRESH_MARGIN_MS) return { token: st };
	const r = await refreshUserToken({
		appId: opts.appId,
		appSecret: opts.appSecret,
		refreshToken: st.refreshToken,
		openId: st.openId,
		name: st.name,
		domain: opts.domain
	});
	if (r.error) return { error: `续期失败：${r.error}，请重新运行 lark_authorize_as_user` };
	await saveUserToken(opts.store, r.state, opts.ref);
	return { token: r.state };
}
/** 以用户身份发文本消息。receiveIdType: chat_id | open_id | email | user_id。 */
async function sendMessageAsUser(opts) {
	const base = OPEN_BASE[opts.domain === "lark" ? "lark" : "feishu"];
	const url = `${base}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(opts.receiveIdType)}`;
	const res = await fetch(url, {
		method: "POST",
		headers: {
			authorization: `Bearer ${opts.accessToken}`,
			"content-type": "application/json; charset=utf-8"
		},
		body: JSON.stringify({
			receive_id: opts.receiveId,
			msg_type: "text",
			content: JSON.stringify({ text: opts.text })
		})
	});
	const json = await res.json().catch(() => ({}));
	const d = json;
	if (d.code !== 0) return { error: `code=${d.code} ${d.msg ?? ""}`.trim() };
	return {
		messageId: d.data?.message_id ?? "",
		chatId: d.data?.chat_id ?? "",
		senderId: d.data?.sender?.id ?? ""
	};
}
export {
	DEFAULT_USER_SCOPES,
	USER_TOKEN_REF,
	beginDeviceAuth,
	ensureUserToken,
	loadUserToken,
	parseUserToken,
	pollDeviceAuth,
	refreshUserToken,
	saveUserToken,
	sendMessageAsUser
};