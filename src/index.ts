/**
 * meet-agent 入口：会合点规划 agent。
 *
 * 用法:
 *   npm start                                              # 交互模式（TTY 下进入 TUI）
 *   npm start -- --prompt "帮我和朋友在杭州选个会合点：A 在..."    # 单次运行
 *   npm start -- --model deepseek/deepseek-flash
 *   npm start -- --repl                                    # 强制使用纯文本 REPL
 *   npm run info                                           # 只打印会话信息
 *
 * 运行前需要设置环境变量 AMAP_KEY（高德 Web 服务 Key）。
 */
import { createInterface } from "node:readline/promises";
import { createMeetAgentSession } from "./config.ts";

function parseModelArg(argv: string[]): string | undefined {
	const index = argv.indexOf("--model");
	if (index === -1) return undefined;
	const value = argv[index + 1];
	if (!value) throw new Error("--model 缺少参数，例如 --model deepseek/deepseek-flash");
	return value;
}

function formatArgs(args: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(args);
	} catch {
		text = String(args);
	}
	if (!text) return "";
	return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}

function toolErrorText(result: unknown): string {
	if (typeof result !== "object" || result === null) return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	const first = content[0];
	if (typeof first !== "object" || first === null) return "";
	const text = (first as { text?: unknown }).text;
	return typeof text === "string" ? text.replace(/\s+/g, " ").slice(0, 300) : "";
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
	console.log(
		[
			"meet-agent 用法：",
			"  npm start                                   交互模式（TTY 下进入 TUI）",
			'  npm start -- --prompt "..."                  单次运行后退出',
			"  npm start -- --model deepseek/deepseek-flash 指定模型",
			"  npm start -- --repl                         强制使用纯文本 REPL（跳过 TUI）",
			"  npm run info                                只打印模型与工具",
			"TUI 快捷键：/think 折叠/展开思考 · /exit 退出 · Ctrl+C 中断当前任务（空闲时退出）· Ctrl+L 重绘",
			"环境变量：AMAP_KEY（高德 Web 服务 Key）",
		].join("\n"),
	);
	process.exit(0);
}

const infoOnly = argv.includes("--info");
const forceRepl = argv.includes("--repl");
const modelArg = parseModelArg(argv);
const promptIndex = argv.indexOf("--prompt");
let oneShotPrompt: string | undefined;
if (promptIndex !== -1) {
	const value = argv[promptIndex + 1];
	if (!value) throw new Error("--prompt 缺少内容");
	oneShotPrompt = value;
}

const { session } = await createMeetAgentSession(modelArg ? { model: modelArg } : {});

function formatModel(): string {
	const model = session.model;
	return model ? `${model.provider}/${model.id}` : "未选择";
}

if (infoOnly) {
	console.log(`cwd:   ${process.cwd()}`);
	console.log(`model: ${formatModel()}`);
	console.log(`tools: ${session.getActiveToolNames().join(", ")}`);
	console.log(`AMAP_KEY: ${process.env.AMAP_KEY ? "已设置" : "未设置（工具调用会返回 missing_key）"}`);
	session.dispose();
	process.exit(0);
}

console.log(`meet-agent 就绪。model: ${formatModel()}`);
// TTY 交互模式进 TUI（AMAP_KEY 提示由 TUI 头部显示）；--prompt 与 REPL 用纯文本提示
const useTui = !forceRepl && process.stdout.isTTY && oneShotPrompt === undefined;
if (!process.env.AMAP_KEY && !useTui) {
	console.log("  [提示] 未设置 AMAP_KEY，高德接口调用会失败。设置后再启动：$env:AMAP_KEY=\"...\"");
}

/** 纯文本流式输出订阅：--prompt 与 REPL 模式使用；TUI 模式由 runTui 自行订阅渲染。 */
function subscribePlainText(): void {
	session.subscribe((event) => {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "text_delta") {
					process.stdout.write(event.assistantMessageEvent.delta);
				}
				break;
			case "tool_execution_start":
				process.stdout.write(`\n  [tool] ${event.toolName} ${formatArgs(event.args)}\n`);
				break;
			case "tool_execution_end":
				if (event.isError) {
					process.stdout.write(`  [tool] ${event.toolName} 失败: ${toolErrorText(event.result)}\n`);
				}
				break;
		}
	});
}

// --prompt：单次运行模式（纯文本 stdout，不进 TUI）
if (oneShotPrompt !== undefined) {
	subscribePlainText();
	if (!oneShotPrompt) throw new Error("--prompt 缺少内容");
	try {
		await session.prompt(oneShotPrompt);
		process.stdout.write("\n");
	} catch (err) {
		console.error(`  [error] ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	} finally {
		session.dispose();
	}
	process.exit(process.exitCode ?? 0);
}

// 交互模式：TTY 且未指定 --repl 时进入 TUI；否则回退纯文本 REPL
if (useTui) {
	const { runTui } = await import("./tui.ts");
	const notice = process.env.AMAP_KEY
		? undefined
		: "未设置 AMAP_KEY，高德接口调用会失败。设置后再启动：$env:AMAP_KEY=\"...\"";
	try {
		await runTui(session, { modelId: formatModel(), notice });
	} catch (err) {
		console.error(`  [error] ${err instanceof Error ? err.message : String(err)}`);
		session.dispose();
		process.exit(1);
	}
	session.dispose();
	process.exit(0);
}

if (!process.stdout.isTTY) {
	console.log("  [提示] 标准输出不是 TTY，回退到纯文本 REPL（--repl 可显式指定）。");
}

console.log("输入消息开始规划，/exit 退出，Ctrl+C 中断当前任务。\n");

subscribePlainText();

let isRunning = false;

const rl = createInterface({ input: process.stdin });
const onSigint = (): void => {
	if (isRunning) {
		void session.abort();
	} else {
		rl.close();
		session.dispose();
		process.exit(0);
	}
};
rl.on("SIGINT", onSigint);
process.on("SIGINT", onSigint);

try {
	while (true) {
		const line = (await rl.question("> ")).trim();
		if (!line) continue;
		if (line === "/exit" || line === "/quit") break;

		isRunning = true;
		try {
			await session.prompt(line);
		} catch (err: unknown) {
			console.error(`  [error] ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			isRunning = false;
			process.stdout.write("\n");
		}
	}
} finally {
	process.off("SIGINT", onSigint);
	if (isRunning) await session.abort();
	rl.close();
	session.dispose();
}
