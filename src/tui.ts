/**
 * TUI 交互模式：基于 @earendil-works/pi-tui 渲染会合点规划对话。
 *
 * 可视内容:
 *   - LLM 思考（dim 斜体，流式尾行）与正文回复（Markdown，流式）
 *   - 工具调用行：参数预览 / 运行状态 / 耗时 / 错误 / 输出块
 *   - 底部状态栏：模型 id、上下文占用、累计 token 用量与花费、上次响应耗时
 *   - agent 工作时显示 Loader 动画
 *
 * 交互:
 *   - 输入框在底部，运行中提交会自动排队为 follow-up
 *   - Ctrl+C: 运行中中断当前任务，空闲时退出；Ctrl+L 重绘
 *   - /think 切换思考折叠、/exit 退出
 */
import {
	Container,
	Editor,
	Loader,
	Markdown,
	ProcessTerminal,
	type Component,
	type EditorTheme,
	type MarkdownTheme,
	type SelectListTheme,
	type TUI,
	Text,
	truncateToWidth,
	TuiMainScreen,
	matchesKey,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	addUsage as accumulateUsage,
	emptyUsage,
	formatDuration,
	formatTokens,
	formatUsageSummary,
	type UsageTotals,
} from "./usage.ts";

// ----------------------------------------------------------------------------
// ANSI 样式助手（不引主题系统，保持最小依赖）
// ----------------------------------------------------------------------------

const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[21m`;
const italic = (s: string) => `\x1b[3m${s}\x1b[23m`;
const green = (s: string) => `\x1b[32m${s}\x1b[39m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[39m`;
const red = (s: string) => `\x1b[31m${s}\x1b[39m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[39m`;

const markdownTheme: MarkdownTheme = {
	heading: bold,
	link: cyan,
	linkUrl: dim,
	code: cyan,
	codeBlock: (s) => s,
	codeBlockBorder: dim,
	quote: (s) => s,
	quoteBorder: dim,
	hr: dim,
	listBullet: cyan,
	bold,
	italic,
	strikethrough: (s) => `\x1b[9m${s}\x1b[29m`,
	underline: (s) => `\x1b[4m${s}\x1b[24m`,
};

const selectListTheme: SelectListTheme = {
	selectedPrefix: (s) => green(s),
	selectedText: bold,
	description: dim,
	scrollInfo: dim,
	noMatch: red,
};

const editorTheme: EditorTheme = {
	borderColor: (s) => `\x1b[90m${s}\x1b[39m`,
	selectList: selectListTheme,
};

// ----------------------------------------------------------------------------
// 格式化工具
// ----------------------------------------------------------------------------

function truncate(text: string, max: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function argPreview(args: unknown): string {
	if (args === undefined || args === null) return "";
	try {
		return truncate(JSON.stringify(args), 72);
	} catch {
		return "";
	}
}

// ----------------------------------------------------------------------------
// 组件：流式助手消息（思考 + 正文）
// ----------------------------------------------------------------------------

export class AssistantBlock extends Container {
	private message?: AssistantMessage;
	private streaming = false;
	private expandThinking = false;

	/** 切换思考内容的折叠/展开（全局 /think 开关，逐块重渲染） */
	setExpandThinking(value: boolean): void {
		this.expandThinking = value;
		if (this.message) this.update(this.message, this.streaming);
	}

	update(message: AssistantMessage, streaming: boolean): void {
		this.message = message;
		this.streaming = streaming;
		this.clear();
		for (const block of message.content) {
			if (block.type === "thinking" && block.thinking.trim()) {
				const thinking = block.thinking.trim();
				if (this.expandThinking) {
					this.addChild(
						new Markdown(
							thinking,
							1,
							0,
							markdownTheme,
							{ color: (s) => `\x1b[90m${s}\x1b[39m`, italic: true },
						),
					);
				} else if (streaming) {
					// 折叠 + 流式：只显示思考的最新一行，保留"正在想什么"的实时感
					const tail = thinking.split("\n").filter(Boolean).pop() ?? "";
					this.addChild(
						new Text(`  ${dim(italic(`◌ 思考中 · ${truncate(tail, 60)}`))}`, 0, 0),
					);
				} else {
					this.addChild(new Text(`  ${dim(`▸ 思考 · ${thinking.length} 字（/think 展开）`)}`, 0, 0));
				}
			} else if (block.type === "text" && block.text.trim()) {
				this.addChild(new Markdown(block.text.trim(), 1, 0, markdownTheme));
			}
		}
		if (!streaming) {
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				const reason = message.errorMessage || "已中断";
				this.addChild(new Text(red(`  ${reason}`), 0, 0));
			}
		}
	}

	/** 结束态收尾（如 agent_end 时流被中断，保留已生成的部分内容） */
	markEnded(): void {
		if (this.message && this.streaming) this.update(this.message, false);
	}

	invalidate(): void {
		super.invalidate();
		if (this.message) this.update(this.message, this.streaming);
	}
}

// ----------------------------------------------------------------------------
// 组件：工具调用行（状态行 + 终端输出块）
// ----------------------------------------------------------------------------

type ToolState = "streaming" | "running" | "done" | "error";

/** 从工具结果（{content:[{type:"text",text}]|…}）里提取纯文本输出，防御性处理任意形状。 */
function extractOutputText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) =>
			c && typeof c === "object" && (c as { type?: string }).type === "text"
				? String((c as { text?: string }).text ?? "")
				: "",
		)
		.join("\n")
		.trim();
}

const OUTPUT_MAX_LINES = 8;
const OUTPUT_MAX_LINE_WIDTH = 100;

function formatOutputBlock(text: string): string {
	const allLines = text
		.replace(/\t/g, "    ")
		.split("\n")
		.map((l) => (l.length > OUTPUT_MAX_LINE_WIDTH ? `${l.slice(0, OUTPUT_MAX_LINE_WIDTH - 1)}…` : l));
	const shown = allLines.slice(0, OUTPUT_MAX_LINES);
	const omitted = allLines.length - shown.length;
	if (omitted > 0) shown.push(`…（省略 ${omitted} 行）`);
	return shown.join("\n");
}

export class ToolLine extends Container {
	private readonly toolName: string;
	private readonly statusLine: Text;
	private args: unknown;
	private state: ToolState = "streaming";
	private durationMs?: number;
	private errorText?: string;
	private outputLine?: Text;

	constructor(toolName: string) {
		super();
		this.toolName = toolName;
		this.statusLine = new Text("", 1, 0);
		this.addChild(this.statusLine);
		this.refresh();
	}

	setArgs(args: unknown): void {
		this.args = args;
		this.refresh();
	}

	setRunning(): void {
		this.state = "running";
		this.refresh();
	}

	setResult(isError: boolean, durationMs?: number, errorText?: string): void {
		this.state = isError ? "error" : "done";
		this.durationMs = durationMs;
		this.errorText = errorText;
		this.refresh();
	}

	/** 展示工具运行输出（partialResult 实时更新 / result 最终输出），空内容则跳过。 */
	setOutput(result: unknown): void {
		const text = extractOutputText(result);
		if (!text) return;
		const body = formatOutputBlock(text)
			.split("\n")
			.map((l) => dim(`  │ ${l}`))
			.join("\n");
		if (this.outputLine) {
			this.outputLine.setText(body);
		} else {
			this.outputLine = new Text(body, 0, 0);
			this.addChild(this.outputLine);
		}
	}

	private refresh(): void {
		const preview = argPreview(this.args);
		switch (this.state) {
			case "streaming":
				this.statusLine.setText(`  ${dim(`○ ${this.toolName} ${preview}`)}`);
				break;
			case "running":
				this.statusLine.setText(`  ${yellow("●")} ${bold(this.toolName)} ${dim(preview)} ${dim("…")}`);
				break;
			case "done":
				this.statusLine.setText(
					`  ${green("●")} ${bold(this.toolName)} ${dim(`完成 · ${formatDuration(this.durationMs ?? 0)}`)}`,
				);
				break;
			case "error":
				this.statusLine.setText(
					`  ${red("●")} ${bold(this.toolName)} ${red(truncate(this.errorText ?? "失败", 60))} ${dim(
						formatDuration(this.durationMs ?? 0),
					)}`,
				);
				break;
		}
	}
}

// ----------------------------------------------------------------------------
// 组件：状态栏（模型 / 上下文 / 用量 / 上次响应耗时）
// ----------------------------------------------------------------------------

export class StatusBar implements Component {
	private readonly session: AgentSession;
	private readonly modelId: string;
	private usage: UsageTotals;
	private lastResponseMs?: number;

	constructor(session: AgentSession, modelId: string) {
		this.session = session;
		this.modelId = modelId;
		this.usage = emptyUsage();
	}

	addUsage(message: AssistantMessage): void {
		accumulateUsage(this.usage, this.session.model, message);
		if (message.durationMs) this.lastResponseMs = message.durationMs;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const parts: string[] = [];
		parts.push(dim(this.modelId));
		const summary = formatUsageSummary(this.usage);
		if (summary) parts.push(summary);
		const contextUsage = this.session.getContextUsage();
		if (contextUsage?.percent !== null && contextUsage?.percent !== undefined) {
			parts.push(`ctx ${contextUsage.percent.toFixed(1)}%/${formatTokens(contextUsage.contextWindow)}`);
		}
		if (this.lastResponseMs) parts.push(dim(`响应 ${formatDuration(this.lastResponseMs)}`));

		let line = ` ${parts.join(dim(" · "))}`;
		if (visibleWidth(line) > width) line = truncateToWidth(line, width, "…");
		return [dim("─".repeat(Math.max(0, width))), line];
	}
}

// ----------------------------------------------------------------------------
// TUI 模式主入口
// ----------------------------------------------------------------------------

/**
 * 运行 TUI 直到用户退出。
 *
 * 返回的 Promise 在 quit()（/exit 或空闲 Ctrl+C）时才 resolve——
 * 绝不能在 tui.start() 后直接返回，否则调用方会立刻 dispose/exit 杀掉 TUI。
 */
export function runTui(session: AgentSession, opts: { modelId: string; notice?: string }): Promise<void> {
	if (!process.stdin.isTTY) {
		return Promise.reject(
			new Error("TUI 需要交互式终端（TTY）。管道/脚本场景请改用 --prompt 单次模式或 --repl。"),
		);
	}
	return new Promise((resolve) => {
		const tui: TUI = new TuiMainScreen(new ProcessTerminal());

		// 布局：欢迎信息 + 对话流 + 状态区（Loader）+ 状态栏 + 输入框
		const chat = new Container();
		const statusArea = new Container();
		const statusBar = new StatusBar(session, opts.modelId);
		const editor = new Editor(tui, editorTheme, { paddingX: 1 });

		tui.addChild(new Text(`meet-agent TUI — ${opts.modelId}`, 1, 0));
		tui.addChild(
			new Text(dim("  会合点规划流程：geo_locate → meeting_candidates → transit_leg → rank_meeting_points"), 0, 1),
		);
		if (opts.notice) tui.addChild(new Text(yellow(`  ${opts.notice}`), 0, 0));
		tui.addChild(
			new Text(dim("  /think 折叠/展开思考 · /exit 退出 · Ctrl+C 中断/退出 · Ctrl+L 重绘"), 0, 1),
		);
		tui.addChild(chat);
		tui.addChild(statusArea);
		tui.addChild(statusBar);
		tui.addChild(editor);

		// ---- 状态跟踪 ----
		let streamingBlock: AssistantBlock | undefined;
		const assistantBlocks = new Set<AssistantBlock>();
		let expandThinking = false;
		const toolLines = new Map<string, ToolLine>();
		let loader: Loader | undefined;
		const requestRender = () => tui.requestRender();

		const startLoader = (message: string) => {
			if (loader) return;
			loader = new Loader(tui, (s) => cyan(s), (s) => dim(s), message);
			statusArea.addChild(loader);
			loader.start();
		};

		const stopLoader = () => {
			loader?.stop();
			if (loader) statusArea.removeChild(loader);
			loader = undefined;
		};

		const addErrorLine = (text: string) => {
			chat.addChild(new Text(red(`  ${text}`), 0, 1));
		};

		// ---- 事件 → 组件 ----
		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			switch (event.type) {
				case "agent_start":
					toolLines.clear();
					startLoader("thinking…");
					requestRender();
					break;

				case "message_start":
					if (event.message.role === "user") {
						const content = event.message.content;
						const text =
							typeof content === "string"
								? content
								: content
										.map((c) => (c.type === "text" ? c.text : ""))
										.join(" ")
										.trim();
						chat.addChild(new Text(`  ${bold(cyan("你"))} ${text}`, 0, 1));
						requestRender();
					} else if (event.message.role === "assistant") {
						streamingBlock = new AssistantBlock();
						assistantBlocks.add(streamingBlock);
						streamingBlock.setExpandThinking(expandThinking);
						chat.addChild(streamingBlock);
						streamingBlock.update(event.message, true);
						loader?.setMessage("thinking…");
						requestRender();
					}
					break;

				case "message_update":
					if (event.message.role === "assistant" && streamingBlock) {
						streamingBlock.update(event.message, true);
						// 工具调用块可能随流式参数一起出现
						for (const block of event.message.content) {
							if (block.type !== "toolCall") continue;
							let line = toolLines.get(block.id);
							if (!line) {
								line = new ToolLine(block.name);
								toolLines.set(block.id, line);
								chat.addChild(line);
							}
							line.setArgs(block.arguments);
							loader?.setMessage(`工具 ${block.name}…`);
						}
						requestRender();
					}
					break;

				case "message_end":
					if (event.message.role === "assistant") {
						if (streamingBlock) {
							streamingBlock.update(event.message, false);
							streamingBlock = undefined;
						}
						// 参数流结束后按 id 补一次最终参数（保持行内预览最新）
						const calls = event.message.content.filter(
							(c): c is Extract<typeof c, { type: "toolCall" }> => c.type === "toolCall",
						);
						for (const call of calls) {
							const line = toolLines.get(call.id);
							if (line) line.setArgs(call.arguments);
						}
						// 用量只在 message_end 统计一次（turn_end 携带同一消息，勿重复累计）
						statusBar.addUsage(event.message);
						requestRender();
					}
					break;

				case "tool_execution_start": {
					let line = toolLines.get(event.toolCallId);
					if (!line) {
						line = new ToolLine(event.toolName);
						toolLines.set(event.toolCallId, line);
						chat.addChild(line);
						line.setArgs(event.args);
					}
					line.setRunning();
					loader?.setMessage(`工具 ${event.toolName}…`);
					requestRender();
					break;
				}

				case "tool_execution_update": {
					const line = toolLines.get(event.toolCallId);
					if (line) {
						line.setOutput(event.partialResult);
						requestRender();
					}
					break;
				}

				case "tool_execution_end": {
					const line = toolLines.get(event.toolCallId);
					if (line) {
						const errText = event.isError
							? extractOutputText(event.result)
							: undefined;
						line.setResult(event.isError, event.durationMs, errText);
						line.setOutput(event.result);
						requestRender();
					}
					break;
				}

				case "turn_end":
					// 用量已在 message_end 统计；这里仅触发一次重绘
					requestRender();
					break;

				case "agent_end":
					stopLoader();
					// 兜底：message_end 之外的异常中断也收尾流式组件（保留部分内容）
					if (streamingBlock) {
						streamingBlock.markEnded();
						streamingBlock = undefined;
					}
					toolLines.clear();
					requestRender();
					break;

				case "auto_retry_start":
					startLoader(`重试 ${event.attempt}/${event.maxAttempts}…`);
					break;

				default:
					break;
			}
		});

		// ---- 输入 ----
		editor.onSubmit = (text) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			editor.addToHistory(trimmed);
			editor.setText("");
			if (trimmed === "/exit" || trimmed === "/quit") {
				quit();
				return;
			}
			if (trimmed === "/think") {
				expandThinking = !expandThinking;
				for (const block of assistantBlocks) block.setExpandThinking(expandThinking);
				chat.addChild(
					new Text(dim(`  [思考] 已${expandThinking ? "展开" : "折叠"}所有思考内容`), 0, 0),
				);
				requestRender();
				return;
			}
			// 默认：运行中排队（整个 run 结束后处理），空闲直接发送
			if (!session.isIdle) {
				session.followUp(trimmed).catch((err: unknown) => {
					addErrorLine(err instanceof Error ? err.message : String(err));
				});
				chat.addChild(new Text(dim(`  [已排队] ${truncate(trimmed, 60)}`), 0, 0));
			} else {
				void session.prompt(trimmed).catch((err: unknown) => {
					addErrorLine(err instanceof Error ? err.message : String(err));
				});
			}
			requestRender();
		};

		const quit = () => {
			unsubscribe();
			stopLoader();
			tui.stop();
			resolve();
		};

		tui.addInputListener((data) => {
			if (matchesKey(data, "ctrl+c")) {
				if (!session.isIdle) {
					void session.abort();
					chat.addChild(new Text(dim("  [中断] 已请求中止当前任务"), 0, 0));
					requestRender();
				} else {
					quit();
				}
				return { consume: true };
			}
			if (matchesKey(data, "ctrl+l")) {
				tui.requestRender(true);
				return { consume: true };
			}
			return undefined;
		});

		tui.setFocus(editor);
		tui.start();
		// 启动后再聚焦渲染一次，确保光标落在输入框
		requestRender();
	});
}
