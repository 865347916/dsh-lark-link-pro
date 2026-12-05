import { button, fitCardText, shortSid, threadEntryButton } from "./cards";
/**
* Generate a text-based progress bar, e.g. `[████░░░░░░░░░░░░] 25.0%`.
*/
function renderProgressBar(completed, total, width = 14) {
	if (total <= 0) return "[░░░░░░░░░░░░░░] 0.0%";
	const ratio = Math.min(1, Math.max(0, completed / total));
	const filled = Math.round(ratio * width);
	const empty = width - filled;
	return `\`[${"█".repeat(filled) + "░".repeat(empty)}]\` **${(ratio * 100).toFixed(1)}%** (${completed}/${total})`;
}
/**
* Format todo item lines with appropriate visual badges.
*/
function formatTodoList(todos, isFolded = true, maxFoldItems = 6) {
	if (todos.length === 0) return "*(暂无任务清单)*";
	const formatItem = (t, i) => {
		switch (t.status) {
			case "in_progress": return `🔵 **#${i + 1} ${t.content}** *(进行中)*`;
			case "completed": return `🟢 ~#${i + 1} ${t.content}~`;
			default: return `◌ #${i + 1} ${t.content}`;
		}
	};
	if (!isFolded || todos.length <= maxFoldItems) return todos.map((t, i) => formatItem(t, i)).join("\n");
	const inProgIdx = todos.findIndex((t) => t.status === "in_progress");
	const displayItems = [];
	todos.forEach((t, i) => {
		if (i < 3 || inProgIdx !== -1 && Math.abs(i - inProgIdx) <= 1 || i === todos.length - 1) {
			if (!displayItems.some((d) => d.index === i)) displayItems.push({
				item: t,
				index: i
			});
		}
	});
	displayItems.sort((a, b) => a.index - b.index);
	const lines = [];
	let lastIdx = -1;
	for (const { item, index } of displayItems) {
		if (lastIdx !== -1 && index > lastIdx + 1) {
			const hiddenCount = index - lastIdx - 1;
			lines.push(`*... (已折叠 ${hiddenCount} 项待处理任务) ...*`);
		}
		lines.push(formatItem(item, index));
		lastIdx = index;
	}
	if (lastIdx < todos.length - 1) {
		const hiddenCount = todos.length - 1 - lastIdx;
		lines.push(`*... (还有 ${hiddenCount} 项待处理任务已折叠) ...*`);
	}
	return lines.join("\n");
}
/**
* Main Task & Goal Board Card (Schema 2.0).
* Matches the DSH native task monitor UI shown in user screenshots.
*/
function buildTaskBoardCard(state, opts = {}) {
	const isFolded = opts.isFolded ?? state.isFolded ?? true;
	const todos = state.todos ?? [];
	const inProgressCount = todos.filter((t) => t.status === "in_progress").length;
	const completedCount = todos.filter((t) => t.status === "completed").length;
	const pendingCount = todos.filter((t) => t.status === "pending").length;
	const totalCount = todos.length;
	let statusLabel = "执行中";
	if (state.goal) switch (state.goal.phase) {
		case "complete":
			statusLabel = "已完成";
			break;
		case "paused":
			statusLabel = "已暂停";
			break;
		case "blocked":
			statusLabel = "已阻塞";
			break;
		default:
			statusLabel = "执行中";
	}
	else if (totalCount > 0 && completedCount === totalCount) {
		statusLabel = "已完成";
	}
	const elements = [];
	if (state.goal) {
		elements.push({
			tag: "markdown",
			content: `**🎯 进行中的目标**\n${state.goal.objective}`
		});
		if (state.goal.phase === "blocked" && state.goal.blockedReason) elements.push({
			tag: "markdown",
			content: `> ⚠️ **阻塞原因**: \`${state.goal.blockedReason.code}\` - ${state.goal.blockedReason.message}`
		});
		const wsDisplay = state.workspacePath ? state.workspacePath.split("/").filter(Boolean).pop() ?? state.workspacePath : "默认工作区";
		elements.push({
			tag: "column_set",
			flex_mode: "flow",
			columns: [
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `📁 **工作区**\n\`${wsDisplay}\``
					}]
				},
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `🔄 **执行轮次**\n\`${state.goal.roundsStarted}\` / ${state.goal.maxGoalRounds}`
					}]
				},
				{
					tag: "column",
					width: "weighted",
					weight: 1,
					elements: [{
						tag: "markdown",
						content: `📊 **总进度**\n${totalCount > 0 ? `${Math.round(completedCount / totalCount * 100)}%` : "0%"}`
					}]
				}
			]
		});
		elements.push({ tag: "hr" });
	}
	elements.push({
		tag: "markdown",
		content: [`**📊 任务总览** ⚡ ${inProgressCount} 进行中 · ⏳ ${pendingCount} 待处理 · ✅ ${completedCount} 已完成`, renderProgressBar(completedCount, totalCount)].join("\n")
	});
	elements.push({
		tag: "markdown",
		content: `**📋 任务执行清单**:\n\n${formatTodoList(todos, isFolded)}`
	});
	elements.push({ tag: "hr" });
	const actionCols = [];
	if (state.goal?.phase === "paused") actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("▶️ 恢复执行", {
			op: "goal:resume",
			goalId: state.goal.id,
			revision: state.goal.revision
		}, "primary")]
	});
	else if (state.goal?.phase === "active" || !state.goal && inProgressCount > 0) actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("⏸ 暂停目标", {
			op: "goal:pause",
			goalId: state.goal?.id,
			revision: state.goal?.revision
		})]
	});
	actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button("🛑 终止任务", {
			op: "goal:clear",
			goalId: state.goal?.id,
			revision: state.goal?.revision
		}, "danger")]
	});
	if (totalCount > 6) actionCols.push({
		tag: "column",
		width: "weighted",
		weight: 1,
		elements: [button(isFolded ? "📋 展开详情" : "🔼 收起列表", {
			op: "task:toggle_fold",
			folded: !isFolded
		})]
	});
	elements.push({
		tag: "column_set",
		flex_mode: "flow",
		columns: actionCols
	});
	return {
		schema: "2.0",
		config: {
			update_multi: true,
			streaming_mode: false
		},
		header: {
			title: {
				tag: "plain_text",
				content: `🎯 DSH 任务看板 · ${statusLabel} (${completedCount}/${totalCount})`
			},
			subtitle: {
				tag: "plain_text",
				content: `${inProgressCount} 进行中 · ${pendingCount} 待处理 · ${completedCount} 已完成`
			},
		},
		body: { elements }
	};
}
/**
* Briefing card sent when an agent session is restored via `/resume`.
*/
function buildSessionResumedCard(briefing) {
	return {
		schema: "2.0",
		header: {
			title: {
				tag: "plain_text",
				content: briefing.title ? `🔄 已切换：${String(briefing.title).slice(0, 24)}` : "🔄 已切换会话"
			},
		},
		body: { elements: [{
			tag: "markdown",
			content: `**会话**: ${briefing.title ?? "（无标题）"} · \`${shortSid(briefing.sessionId)}\`\n**工作区**: \`${briefing.workspacePath ?? "默认"}\`${briefing.preset ? ` · **模式**: \`${briefing.preset}\`` : ""}${briefing.status ? `\n**当前状态**: ${briefing.status}` : ""}`
			}, {
			tag: "markdown",
			content: briefing.running ? "⏳ 这个会话**正在运行**，本轮结束后会在这里通知你；你现在发的消息会插进当前轮（模型做完手头这一步就能看到）。" : "💡 直接发送消息即可继续对话。"
			}] }
	};
}
/**
* 会话结束通知卡：结果 + 耗时 + 最后回复摘要 + 动作按钮。
*/
function turnEndCard(opts) {
	const ok = opts.label === "完成";
	const title = opts.title ? `会话已结束：${String(opts.title).slice(0, 24)}` : "会话已结束";
	const d = typeof opts.durationMs === "number" ? opts.durationMs : void 0;
	const dur = d === void 0 ? "" : d >= 6e4 ? ` · **耗时**: ${Math.floor(d / 6e4)} 分 ${Math.round(d % 6e4 / 1e3)} 秒` : ` · **耗时**: ${Math.max(1, Math.round(d / 1e3))} 秒`;
	const turn = opts.turn === void 0 || opts.turn === null ? "" : String(opts.turn);
	const raw = String(opts.text ?? "").trim();
	// 1.0.12: /fulltext on 时全文多放，只有真被截断才留「看全文」。
	const summary = opts.fullText ? fitCardText(raw) : { text: raw ? raw.length > 300 ? `${raw.slice(0, 300)}…` : raw : "（这一轮没有文字回复）", truncated: false };
	// 没绑话题的单聊结束通知卡也给「新建话题」入口，渲染条件与轮次卡一致。
	const topicEntry = threadEntryButton({
		chatId: opts.chatId,
		threadMessageId: opts.threadMessageId,
		chatType: opts.chatType,
		sid: String(opts.sessionId ?? "")
	});
	return {
		schema: "2.0",
		config: { update_multi: true },
		header: {
			title: {
				tag: "plain_text",
				content: `${ok ? "✅" : "⚠️"} ${title}`
			},
		},
		body: { elements: [
			{ tag: "markdown", content: `**结果**: ${opts.label}${dur}\n\`${shortSid(opts.sessionId)}\`` },
			{ tag: "markdown", content: summary.text },
			...(opts.fullText && !summary.truncated ? [] : [button("看全文", { op: `turnfull:${encodeURIComponent(String(opts.sessionId ?? ""))}${turn ? `#${turn}` : ""}` }, "primary")]),
			...(topicEntry ? [topicEntry] : []),
			button("会话列表", { op: "sessions" })
		] }
	};
}
/**
* 生成截 DSH 主窗口（不截整屏）的 PowerShell 脚本。
*/
function shotPowerShell(outPath, hostPid) {
	const target = String(outPath).replace(/'/g, "''");
	// 1.0.12: -EncodedCommand 不能追加位置参数，$hostPid（不能叫 $PID，那是 PowerShell 自己的进程号）以 param 默认值注入。
	// 1.0.12: -ForceEnumWindows 仅供测试强制走 EnumWindows 兜底，正常调用不传。
	const n = Number(hostPid);
	return `param([int]$hostPid = ${Number.isFinite(n) && n > 0 ? String(Math.trunc(n)) : "0"}, [switch]$ForceEnumWindows)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
try {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DshShot {
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
[DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
[DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
[DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
[DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
[DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
[DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
[DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
public static IntPtr FindLargestWindow(int[] pids) {
IntPtr best = IntPtr.Zero;
long bestArea = 0;
EnumWindows(delegate(IntPtr h, IntPtr l) {
uint pid = 0;
GetWindowThreadProcessId(h, out pid);
if (Array.IndexOf(pids, (int)pid) < 0) return true;
if (!IsWindowVisible(h)) return true;
if (IsIconic(h)) return true;
RECT r;
if (!GetWindowRect(h, out r)) return true;
long w = (long)r.Right - r.Left;
long ht = (long)r.Bottom - r.Top;
if (w <= 0 || ht <= 0) return true;
if (w * ht > bestArea) { bestArea = w * ht; best = h; }
return true;
}, IntPtr.Zero);
return best;
}
}
"@
} catch {
Write-Output ('ERR addtype ' + $_.Exception.Message)
exit 0
}
$ids = New-Object System.Collections.Generic.List[int]
if ($hostPid -gt 0) { $ids.Add($hostPid) }
$candidates = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
foreach ($c in $candidates) { if (-not $ids.Contains([int]$c.Id)) { $ids.Add([int]$c.Id) } }
$p = $null
if (-not $ForceEnumWindows) {
if ($hostPid -gt 0) { $p = Get-Process -Id $hostPid -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
if (-not $p) { $p = $candidates | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
}
if (-not $p) {
$hwnd = [DshShot]::FindLargestWindow($ids.ToArray())
if ($hwnd.ToInt64() -eq 0) {
$handles0 = 0
foreach ($id in $ids) { $x = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($x -and $x.MainWindowHandle -eq 0) { $handles0++ } }
Write-Output ('NOWINDOW candidates=' + $candidates.Count + ' ppid=' + $hostPid + ' handles0=' + $handles0)
exit 0
}
$wpid = [uint32]0
$null = [DshShot]::GetWindowThreadProcessId($hwnd, [ref]$wpid)
$r = New-Object DshShot+RECT
$size = [System.Runtime.InteropServices.Marshal]::SizeOf($r)
$null = [DshShot]::DwmGetWindowAttribute($hwnd, 9, [ref]$r, $size)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) {
$null = [DshShot]::GetWindowRect($hwnd, [ref]$r)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
}
if ($w -le 0 -or $ht -le 0) { Write-Output ('BADRECT w=' + $w + ' h=' + $ht + ' pid=' + $wpid); exit 0 }
$pidUsed = $wpid
$how = 'enum'
} else {
$hwnd = $p.MainWindowHandle
if ([DshShot]::IsIconic($hwnd)) { Write-Output ('MINIMIZED pid=' + $p.Id); exit 0 }
$r = New-Object DshShot+RECT
$size = [System.Runtime.InteropServices.Marshal]::SizeOf($r)
$null = [DshShot]::DwmGetWindowAttribute($hwnd, 9, [ref]$r, $size)
$w = $r.Right - $r.Left
$ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) { Write-Output ('BADRECT w=' + $w + ' h=' + $ht + ' pid=' + $p.Id); exit 0 }
$pidUsed = $p.Id
$how = 'main'
}
Add-Type -AssemblyName System.Drawing
$bmp = $null
$cap = 'copy'
$screenDc = [DshShot]::GetDC([IntPtr]::Zero)
$memDc = [DshShot]::CreateCompatibleDC($screenDc)
$hBmp = [DshShot]::CreateCompatibleBitmap($screenDc, $w, $ht)
$oldObj = [DshShot]::SelectObject($memDc, $hBmp)
try {
if ([DshShot]::PrintWindow($hwnd, $memDc, 2)) {
$bmp = [System.Drawing.Image]::FromHbitmap($hBmp)
$cap = 'printwindow'
}
} catch {
$cap = 'copy'
} finally {
$null = [DshShot]::SelectObject($memDc, $oldObj)
$null = [DshShot]::DeleteObject($hBmp)
$null = [DshShot]::DeleteDC($memDc)
$null = [DshShot]::ReleaseDC([IntPtr]::Zero, $screenDc)
}
if (-not $bmp) {
$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$g.Dispose()
}
$bmp.Save('${target}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output ('OK pid=' + $pidUsed + ' w=' + $w + ' h=' + $ht + ' via=' + $how + ' hwnd=' + $hwnd.ToInt64() + ' cap=' + $cap)
} catch {
Write-Output ('ERR ' + $_.Exception.Message)
exit 0
}`;
}
export { buildSessionResumedCard, buildTaskBoardCard, shotPowerShell, turnEndCard };
