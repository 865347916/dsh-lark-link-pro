import { normalizeUserInfo } from "./lark-client";
import { gzipSync } from "node:zlib";
/** Bridge-required event subscription: message arrival. */
const REQUIRED_EVENT = "im.message.receive_v1";
/** Bridge-dependent permission scopes (message + group-all + reactions). */
const SETUP_SCOPES = [
	"im:message",
	"im:message.send_as_bot",
	"im:chat",
	"im:resource",
	"im:message.group_msg",
	"im:message.reactions:write_only",
	"contact:user.base:readonly"
];
/** Pure function — unit-testable addon builder. */
function buildSetupAddons() {
	return {
		scopes: { tenant: [...SETUP_SCOPES] },
		events: { items: { tenant: [REQUIRED_EVENT] } },
		callbacks: { items: ["card.action.trigger"] }
	};
}
/** Detect Lark (international) vs Feishu (China) from the registerApp result. */
function detectDomain(userInfo) {
	return userInfo?.tenant_brand === "lark" ? "lark" : "feishu";
}
function createAuthSetup(deps) {
	return { async run(opts) {
		opts.onStatusChange?.("创建应用中…");
		const created = await deps.registerApp({
			source: "dsh-lark-link-pro",
			addons: buildSetupAddons(),
			onQRCodeReady: (info) => opts.onQRCodeReady(info),
			onStatusChange: (info) => opts.onStatusChange?.(info.status ?? "…")
		});
		const appId = created.client_id ?? "";
		const appSecret = created.client_secret ?? "";
		if (!appId || !appSecret) throw new Error("registerApp 未返回 client_id/client_secret");
		const domain = detectDomain(created.user_info);
		const userInfo = normalizeUserInfo(created.user_info);
		opts.onStatusChange?.("校验事件订阅…");
		const result = userInfo ? {
			appId,
			appSecret,
			domain,
			userInfo
		} : {
			appId,
			appSecret,
			domain
		};
		await deps.persist(result);
		opts.onStatusChange?.("完成 ✅");
		return result;
	} };
}
/** base64url(gzip(addons)) — matches the SDK's encodeAddons encoding. */
function encodeAddons(addons) {
	const json = JSON.stringify(addons);
	return gzipSync(Buffer.from(json, "utf8")).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function postForm(url, params, signal) {
	let res;
	try {
		res = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				"User-Agent": "dsh-lark-link-pro (device-code client)"
			},
			body: new URLSearchParams(params).toString(),
			signal
		});
	} catch (err) {
		throw new Error(`registration request failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	let data;
	try {
		data = await res.json();
	} catch {
		data = {};
	}
	if (!res.ok && !data.error) throw new Error(`registration request failed: HTTP ${res.status}`);
	return data;
}
function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(/* @__PURE__ */ new Error("Registration was aborted"));
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			cleanup();
			reject(/* @__PURE__ */ new Error("Registration was aborted"));
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/**
* registerApp implementation over global fetch. Wire protocol mirrors
* @larksuiteoapi/node-sdk's registerApp (device-code flow against
* accounts.feishu.cn / accounts.larksuite.com), so the QR and created-app
* payload are byte-compatible with the SDK path.
*/
function registerAppWithFetch() {
	return async (options) => {
		const { source, signal, onQRCodeReady, onStatusChange, addons } = options;
		const baseUrl = "https://accounts.feishu.cn";
		const larkBaseUrl = "https://accounts.larksuite.com";
		const endpoint = "/oauth/v1/app/registration";
		const beginRes = await postForm("https://accounts.feishu.cn/oauth/v1/app/registration", {
			action: "begin",
			archetype: "PersonalAgent",
			auth_method: "client_secret",
			request_user_info: "open_id"
		}, signal);
		const verificationUri = beginRes.verification_uri_complete;
		if (typeof verificationUri !== "string" || verificationUri === "") throw new Error(beginRes.error_description ?? "registerApp begin 未返回 verification_uri_complete");
		let qrUrl;
		try {
			qrUrl = new URL(verificationUri);
		} catch {
			throw new Error(`registerApp begin 返回了无效的 verification_uri_complete: ${verificationUri.slice(0, 80)}`);
		}
		qrUrl.searchParams.set("from", "sdk");
		qrUrl.searchParams.set("source", `node-sdk/${source}`);
		qrUrl.searchParams.set("tp", "sdk");
		if (addons) qrUrl.searchParams.set("addons", encodeAddons(addons));
		onQRCodeReady({
			url: qrUrl.toString(),
			expireIn: beginRes.expires_in ?? 600
		});
		const deviceCode = beginRes.device_code;
		if (!deviceCode) throw new Error("registerApp begin 未返回 device_code");
		let currentBase = baseUrl;
		let interval = (beginRes.interval ?? 5) * 1e3;
		const deadline = Date.now() + (beginRes.expires_in ?? 600) * 1e3;
		let domainSwitched = false;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("Registration was aborted");
			const pollRes = await postForm(currentBase + endpoint, {
				action: "poll",
				device_code: deviceCode
			}, signal);
			const userInfo = pollRes.user_info;
			if (userInfo?.tenant_brand === "lark" && !domainSwitched) {
				currentBase = larkBaseUrl;
				domainSwitched = true;
				onStatusChange?.({ status: "domain_switched" });
				continue;
			}
			const clientId = pollRes.client_id;
			const clientSecret = pollRes.client_secret;
			if (clientId && clientSecret) return {
				client_id: clientId,
				client_secret: clientSecret,
				user_info: userInfo
			};
			switch (pollRes.error) {
				case "authorization_pending":
					onStatusChange?.({ status: "polling" });
					break;
				case "slow_down":
					interval += 5e3;
					onStatusChange?.({
						status: "slow_down",
						interval: interval / 1e3
					});
					break;
				case "access_denied":
				case "expired_token": throw new Error(pollRes.error_description ?? `注册失败：${String(pollRes.error)}`);
				default: if (pollRes.error) throw new Error(pollRes.error_description ?? `注册失败：${String(pollRes.error)}`);
			}
			await sleep(interval, signal);
		}
		throw new Error("注册轮询超时（二维码已过期），请重新运行 /lark setup");
	};
}
export { createAuthSetup, registerAppWithFetch };
