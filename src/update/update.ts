/**
 * 1.0.12: 自更新核心——查 Nexus 上的本包最新版，把 profile manifest 里
 * 这一个依赖换成新版本的 tgz URL，再用 DSH 内置 pnpm install。
 *
 * 所有外部能力（fs / path / fetch / 子进程 / 时钟 / 日志）都从参数注入，
 * 版本比较、依赖改写、元数据解析、路径推导这些纯逻辑函数不引用任何 import，
 * 便于 test/mock.test.cjs 与端到端脚本从 dist/index.js 里抽出来直接驱动。
 */
function parseSemver(raw) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw ?? "").trim());
	if (!m) return void 0;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] ? m[4].split(".") : []
	};
}
/**
* 标准 semver 大小比较：返回 -1 / 0 / 1。预发布号按 semver 规则比较
* （有预发布号 < 无预发布号；数字段按数值、字母段按字典序）。
*/
function compareSemver(a, b) {
	const x = parseSemver(a);
	const y = parseSemver(b);
	if (!x || !y) return 0;
	for (const key of ["major", "minor", "patch"]) if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
	if (x.pre.length === 0 && y.pre.length === 0) return 0;
	if (x.pre.length === 0) return 1;
	if (y.pre.length === 0) return -1;
	const len = Math.max(x.pre.length, y.pre.length);
	for (let i = 0; i < len; i++) {
		const p = x.pre[i];
		const q = y.pre[i];
		if (p === void 0) return -1;
		if (q === void 0) return 1;
		if (p === q) continue;
		const pNum = /^\d+$/.test(p);
		const qNum = /^\d+$/.test(q);
		if (pNum && qNum) return Number(p) < Number(q) ? -1 : 1;
		if (pNum) return -1;
		if (qNum) return 1;
		return p < q ? -1 : 1;
	}
	return 0;
}
/** latest 是否比 current 新（两边都必须是合法 semver，否则一律 false）。 */
function isNewerVersion(current, latest) {
	if (!parseSemver(current) || !parseSemver(latest)) return false;
	return compareSemver(latest, current) > 0;
}
/**
* 只改 package.json 里 `"<packageName>": "<旧值>"` 这一处的值，其余字节（缩进、
* 换行风格、键顺序、尾随换行）原样保留。出现 0 处或 2 处以上都拒绝改写。
*/
function rewriteDependencyPin(text, packageName, pin) {
	const source = String(text ?? "");
	const dependency = String(packageName ?? "");
	if (!dependency) return { ok: false, error: "依赖名称为空" };
	const escaped = dependency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`"${escaped}"(\\s*):(\\s*)"([^"]*)"`, "g");
	const hits = [];
	let match;
	while ((match = re.exec(source)) !== null) hits.push(match);
	if (hits.length === 0) return { ok: false, error: `package.json 的 dependencies 里没有 ${dependency}` };
	if (hits.length > 1) return { ok: false, error: `package.json 里出现了 ${hits.length} 处 ${dependency}，拒绝批量改写` };
	const hit = hits[0];
	const previous = hit[3];
	const rewritten = source.slice(0, hit.index) + `"${dependency}"` + hit[1] + ":" + hit[2] + `"${pin}"` + source.slice(hit.index + hit[0].length);
	let parsed;
	try {
		parsed = JSON.parse(rewritten);
	} catch {
		return { ok: false, error: "改写后 package.json 不是合法 JSON" };
	}
	if (!parsed || typeof parsed !== "object" || parsed.dependencies?.[dependency] !== pin) return { ok: false, error: `改写后 dependencies.${dependency} 不是目标值` };
	return {
		ok: true,
		text: rewritten,
		previous
	};
}
/**
* 从 registry 元数据里取 dist-tags.latest 与对应 tarball 地址；元数据里没有
* dist.tarball 时按 Nexus 的固定路径拼出来。
*/
function pickUpdateMeta(meta, registry, packageName) {
	const doc = meta && typeof meta === "object" ? meta : {};
	const tags = doc["dist-tags"] ?? doc.distTags ?? {};
	const latest = typeof tags.latest === "string" ? tags.latest.trim() : "";
	if (!latest) return { ok: false, error: "registry 元数据里没有 dist-tags.latest" };
	if (!parseSemver(latest)) return { ok: false, error: `dist-tags.latest 不是合法 semver：${latest}` };
	const fromMeta = typeof doc.versions?.[latest]?.dist?.tarball === "string" ? doc.versions[latest].dist.tarball.trim() : "";
	const base = String(registry ?? "").replace(/\/+$/, "");
	const tarball = fromMeta || `${base}/${packageName}/-/${packageName}-${latest}.tgz`;
	if (!/^https?:\/\//i.test(tarball)) return { ok: false, error: `tarball 地址不是 http(s)：${tarball}` };
	return {
		ok: true,
		latest,
		tarball,
		fromMeta: Boolean(fromMeta)
	};
}
/**
* 从本包安装目录向上找 profile 目录：第一个自身 package.json 的
* dependencies / devDependencies 里含本包的祖先目录。兼容 hoisted
* （…/profiles/<name>/node_modules/<pkg>）与 pnpm 虚拟目录
* （…/profiles/<name>/node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>）两种布局。
*/
function locateProfileDir(pluginDir, packageName, fsDeps, pathDeps) {
	if (!pathDeps?.join || !pathDeps?.dirname) return void 0;
	let dir = pathDeps.resolve ? pathDeps.resolve(String(pluginDir ?? "")) : String(pluginDir ?? "");
	for (let depth = 0; depth < 8; depth++) {
		if (!dir) return void 0;
		const manifestPath = pathDeps.join(dir, "package.json");
		let manifest;
		try {
			manifest = JSON.parse(fsDeps.readFileSync(manifestPath, "utf8"));
		} catch {}
		const deps = manifest?.dependencies ?? {};
		const devDeps = manifest?.devDependencies ?? {};
		if (Object.hasOwn(deps, packageName) || Object.hasOwn(devDeps, packageName)) return dir;
		const parent = pathDeps.dirname(dir);
		if (!parent || parent === dir) return void 0;
		dir = parent;
	}
	return void 0;
}
/**
* 找 DSH 内置的 node 与 pnpm（不硬编码用户名）：依次尝试 DSH_RUNTIME_DIR、
* ~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies、<resourcesPath>/runtime/
* primary-runtime/dependencies、<resourcesPath>/runtime/dependencies。都找不到
* 返回 { error }，文案里列全尝试过的路径，不静默。
*/
function locateDshRuntime(deps) {
	const fsDeps = deps?.fs ?? {};
	const pathDeps = deps?.path ?? {};
	const exists = (candidate) => {
		if (!candidate) return false;
		try {
			return Boolean(fsDeps.existsSync(candidate));
		} catch {
			return false;
		}
	};
	const bases = [];
	if (deps?.env?.DSH_RUNTIME_DIR) bases.push(deps.env.DSH_RUNTIME_DIR);
	if (deps?.home && pathDeps.join) bases.push(pathDeps.join(deps.home, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies"));
	if (deps?.resourcesPath && pathDeps.join) bases.push(pathDeps.join(deps.resourcesPath, "runtime", "primary-runtime", "dependencies"));
	if (deps?.resourcesPath && pathDeps.join) bases.push(pathDeps.join(deps.resourcesPath, "runtime", "dependencies"));
	const tried = [];
	for (const base of bases) {
		const nodeCandidates = [
			pathDeps.join(base, "node", "bin", "node.exe"),
			pathDeps.join(base, "node", "bin", "node"),
			pathDeps.join(base, "node", "node.exe"),
			pathDeps.join(base, "node", "node")
		];
		const pnpmCandidates = [
			pathDeps.join(base, "pnpm", "bin", "pnpm.cjs"),
			pathDeps.join(base, "pnpm", "bin", "pnpm.js")
		];
		tried.push(...nodeCandidates, ...pnpmCandidates);
		const nodePath = nodeCandidates.find(exists);
		const pnpmPath = pnpmCandidates.find(exists);
		if (nodePath && pnpmPath) return {
			nodePath,
			pnpmPath,
			base,
			tried
		};
	}
	return { error: `找不到 DSH 内置 node/pnpm，已尝试：${tried.length ? tried.join("；") : "（没有可用的候选路径，DSH_RUNTIME_DIR / homedir / resourcesPath 都缺失）"}。可设置环境变量 DSH_RUNTIME_DIR 指向 DSH 运行时的 dependencies 目录，或手动运行 pnpm install。` };
}
/**
* 更新服务：check(force) 查版本（缓存 10 分钟且按 registry 绑定，force 时必重查）；
* install() 换 pin + 跑 pnpm install + 校验版本，失败还原 manifest。同一时间只允许一次 install。
*/
function createUpdateService(deps) {
	const fsDeps = deps.fs;
	const pathDeps = deps.path;
	const packageName = deps.packageName;
	const pluginDir = deps.pluginDir;
	const stateDir = deps.stateDir;
	const log = deps.logger ?? {
		info: () => {},
		warn: () => {}
	};
	const now = deps.now ?? (() => Date.now());
	const fetchJson = deps.fetchJson ?? (async (url) => {
		const timeout = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15e3) : void 0;
		const res = await fetch(url, {
			headers: { accept: "application/vnd.npm.install-v1+json, application/json" },
			signal: timeout
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
		return await res.json();
	});
	const state = {
		current: String(deps.currentVersion ?? ""),
		latest: "",
		available: false,
		checkedAt: 0,
		status: "idle",
		message: "",
		error: "",
		profile: "",
		registry: "",
		logTail: ""
	};
	let cache = {
		at: 0,
		registry: "",
		latest: "",
		tarball: ""
	};
	let installing = false;
	let manifestPath = "";
	let manifestOriginal = "";
	let wrotePin = false;
	const getRegistry = () => {
		const raw = String(deps.getRegistry?.() ?? "").trim();
		return raw ? raw.replace(/\/+$/, "") + "/" : "";
	};
	const snapshot = () => ({
		ok: true,
		current: state.current,
		latest: state.latest,
		available: state.available,
		checkedAt: state.checkedAt,
		status: state.status,
		message: state.message,
		error: state.error,
		profile: state.profile,
		registry: state.registry,
		installing,
		logTail: state.logTail.slice(-2e3),
		installedVersion: readInstalledVersion() ?? null
	});
	const applyMeta = (picked, fromCache) => {
		state.latest = picked.latest;
		state.checkedAt = cache.at || now();
		state.error = "";
		// 1.0.23 修复：盘上已装好新版本而进程还没重启时，check 不能再把状态刷回
		// 「可更新」——否则界面只剩「更新到 X」按钮，安装成功的反馈被盖掉。
		const installed = readInstalledVersion();
		if (installed && installed !== state.current && isNewerVersion(state.current, installed)) {
			state.status = "installed";
			state.available = false;
			state.message = `已装好 ${installed}，重启 DSH 生效`;
			log.info(`update pending restart: running=${state.current} installed=${installed}`);
		} else {
			state.available = isNewerVersion(state.current, picked.latest);
			state.status = state.available ? "available" : "current";
			state.message = state.available ? `发现新版本 ${picked.latest}` : `已是最新 ${state.current}`;
		}
		log.info(`update check: current=${state.current} latest=${picked.latest} source=${state.registry}${fromCache ? " (cached)" : ""}`);
	};
	async function check(force) {
		if (installing) return snapshot();
		const registry = getRegistry();
		state.registry = registry;
		if (!registry) {
			state.status = "failed";
			state.error = "未配置更新 registry";
			state.message = "未配置更新 registry";
			return snapshot();
		}
		if (!force && cache.at && cache.latest && cache.registry === registry && now() - cache.at < 6e5) {
			applyMeta(cache, true);
			return snapshot();
		}
		state.status = "checking";
		state.message = "正在检查更新…";
		try {
			const picked = pickUpdateMeta(await fetchJson(`${registry}${packageName}`), registry, packageName);
			if (!picked.ok) throw new Error(picked.error);
			cache = {
				at: now(),
				registry,
				latest: picked.latest,
				tarball: picked.tarball
			};
			applyMeta(picked, false);
		} catch (err) {
			state.status = "failed";
			state.error = String(err?.message ?? err);
			state.message = `检查更新失败：${state.error}`;
			log.warn(`update check failed: ${state.error}`);
		}
		return snapshot();
	}
	const readInstalledVersion = () => {
		// 1.0.23：check()/getState() 可能先于 install() 调用，此时 state.profile 还没
		// 落地，按 install() 同一套逻辑向上找一次（找不到返回 undefined）。
		const profileDir = state.profile || locateProfileDir(pluginDir, packageName, fsDeps, pathDeps) || "";
		if (!profileDir) return void 0;
		try {
			return JSON.parse(fsDeps.readFileSync(pathDeps.join(profileDir, "node_modules", packageName, "package.json"), "utf8")).version;
		} catch {
			return void 0;
		}
	};
	const runPnpm = async () => {
		let streamed = false;
		const r = await deps.runPnpm({
			nodePath: deps.runtime.nodePath,
			pnpmPath: deps.runtime.pnpmPath,
			profileDir: state.profile,
			registry: String(deps.getInstallRegistry?.() ?? "").trim(),
			onOutput: (chunk) => {
				const text = String(chunk ?? "");
				if (!text) return;
				streamed = true;
				state.logTail = (state.logTail + text).slice(-8e3);
			}
		});
		const tail = [r?.stdout, r?.stderr].filter(Boolean).join("\n").trim();
		// 1.0.12 修复：onOutput 已把块流式累积进 logTail 时，结尾不能再整体追加
		// stdout+stderr，否则同一段 pnpm 输出会重复两遍。只有完全没流式输出时才补一次。
		if (tail && !streamed) state.logTail = `${state.logTail}\n${tail}`.slice(-8e3);
		return {
			ok: r?.code === 0,
			code: r?.code,
			tail
		};
	};
	async function install() {
		if (installing) return {
			...snapshot(),
			ok: false,
			error: "更新正在进行中，请稍候"
		};
		const registry = getRegistry();
		// 1.0.12 修复：缓存里的 tarball 必须和当前 registry 匹配，否则切换更新源后
		// 会拿旧 registry 的 tarball 去装，却按新 registry 的 latest 报版本。
		if (!cache.tarball || cache.registry !== registry || !state.available) {
			const checked = await check(true);
			if (!checked.available) return {
				...checked,
				ok: false,
				error: checked.error || `没有可用新版本（当前 ${state.current}）`
			};
		}
		const target = state.latest;
		const tarball = cache.tarball;
		installing = true;
		wrotePin = false;
		manifestPath = "";
		manifestOriginal = "";
		state.status = "installing";
		state.error = "";
		state.message = `正在安装 ${target}…`;
		state.logTail = "";
		/**
		* 1.0.12 修复：回滚失败不再静默吞掉。写回原 manifest 或重跑 pnpm 任一步失败，
		* 都 warn 一行并把原因带回给调用方，由最终 message 提示用户手动 pnpm install。
		*/
		const rollback = async () => {
			if (!wrotePin || !manifestPath || !manifestOriginal) return "";
			let why = "";
			try {
				fsDeps.writeFileSync(manifestPath, manifestOriginal, "utf8");
				wrotePin = false;
			} catch (err) {
				why = `写回 package.json 失败：${String(err?.message ?? err)}`;
			}
			if (!why) {
				try {
					const r = await runPnpm();
					if (!r.ok) why = `pnpm install 退出码 ${r.code}`;
				} catch (err) {
					why = `pnpm install 抛错：${String(err?.message ?? err)}`;
				}
			}
			if (!why) return "";
			log.warn(`update rollback failed: ${why}`);
			return why;
		};
		/**
		* 1.0.12 修复：返回给前端的快照必须如实反映本次 install 已结束。原来 return
		* snapshot() 在 finally 置 installing=false 之前求值，响应里一直是 installing:true。
		*/
		const finish = (payload) => {
			installing = false;
			return {
				...snapshot(),
				...payload
			};
		};
		try {
			const profileDir = locateProfileDir(pluginDir, packageName, fsDeps, pathDeps);
			if (!profileDir) throw new Error(`找不到 profile 目录：从 ${pluginDir} 向上没有找到 dependencies 里含 ${packageName} 的 package.json`);
			state.profile = profileDir;
			const runtime = locateDshRuntime({
				fs: fsDeps,
				path: pathDeps,
				home: deps.home,
				resourcesPath: deps.resourcesPath,
				env: deps.env
			});
			if (runtime.error) throw new Error(runtime.error);
			deps.runtime = runtime;
			manifestPath = pathDeps.join(profileDir, "package.json");
			manifestOriginal = fsDeps.readFileSync(manifestPath, "utf8");
			const rewritten = rewriteDependencyPin(manifestOriginal, packageName, tarball);
			if (!rewritten.ok) throw new Error(rewritten.error);
			const backupDir = pathDeps.join(stateDir, "updates");
			fsDeps.mkdirSync(backupDir, { recursive: true });
			const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
			const backupPath = pathDeps.join(backupDir, `profile-package-${stamp}.json`);
			fsDeps.writeFileSync(backupPath, manifestOriginal, "utf8");
			log.info(`update start: target=${target} profile=${profileDir}`);
			log.info(`update pin: ${packageName} ${rewritten.previous} -> ${tarball}`);
			fsDeps.writeFileSync(manifestPath, rewritten.text, "utf8");
			wrotePin = true;
			log.info(`update install registry: ${deps.getInstallRegistry?.() || "(未配置，沿用 pnpm 默认)"}`);
			const first = await runPnpm();
			let failure = first.ok ? "" : `pnpm install 失败（退出码 ${first.code}）`;
			if (!failure) {
				const installed = readInstalledVersion();
				if (installed !== target) failure = `安装后 node_modules 里是 ${installed ?? "未知版本"}，不是 ${target}`;
			}
			if (failure) {
				const restoreError = await rollback();
				state.status = "failed";
				state.error = failure;
				state.message = `更新失败：${failure}${restoreError ? `（自动还原也失败：${restoreError}，请手动运行 pnpm install）` : ""}`;
				log.warn(`update failed: ${failure}`);
				return finish({
					ok: false,
					error: failure
				});
			}
			state.status = "installed";
			state.available = false;
			state.error = "";
			state.message = `已装好 ${target}，重启 DSH 生效`;
			cache = {
				at: now(),
				registry,
				latest: target,
				tarball
			};
			log.info(`update done: version=${target} profile=${profileDir}`);
			return finish({});
		} catch (err) {
			const message = String(err?.message ?? err);
			const restoreError = await rollback();
			state.status = "failed";
			state.error = message;
			state.message = `更新失败：${message}${restoreError ? `（自动还原也失败：${restoreError}，请手动运行 pnpm install）` : ""}`;
			log.warn(`update failed: ${message}`);
			return finish({
				ok: false,
				error: message
			});
		} finally {
			installing = false;
		}
	}
	return {
		check,
		install,
		getState: snapshot
	};
}
export { compareSemver, createUpdateService, isNewerVersion, locateDshRuntime, locateProfileDir, parseSemver, pickUpdateMeta, rewriteDependencyPin };