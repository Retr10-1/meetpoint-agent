/**
 * Agent 评测运行器。
 *
 * 默认跑全部场景（真实 LLM + 确定性高德模拟世界）：
 *   node eval/run.ts
 * 同时跑无工具 baseline：
 *   node eval/run.ts --baseline
 * 只跑一个场景：
 *   node eval/run.ts --scenario cross-time
 *
 * 结果写入 eval/results/latest.json 与 latest.md。
 * 离线自检（不含 LLM，CI 可跑）：node eval/selftest.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createMeetAgentSession } from "../src/config.ts";
import { addUsage, emptyUsage } from "../src/usage.ts";
import type { UsageTotals } from "../src/usage.ts";
import { judgeAgent, judgeBaseline } from "./judge.ts";
import { optimalFor, SCENARIOS, type Scenario } from "./scenarios.ts";
import type { RunRecord, ScenarioResult, ToolCallRecord } from "./types.ts";
import { createWorld } from "./world.ts";

const DEFAULT_MODEL = "deepseek/deepseek-flash";
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_OUT_DIR = "eval/results";

const BASELINE_SYSTEM_PROMPT = `你是一个出行规划助手。用户会请你帮忙选择两个人从不同地点出发时的会合城市或会合点。
请直接给出建议和理由。你没有实时公交查询工具，不要声称查询了实时数据；不确定的耗时/票价请说明是估计值。`;

interface Options {
	scenario?: string;
	baseline: boolean;
	model: string;
	timeoutMs: number;
	outDir: string;
	list: boolean;
}

function parseArgs(argv: string[]): Options {
	const options: Options = {
		baseline: false,
		model: DEFAULT_MODEL,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		outDir: DEFAULT_OUT_DIR,
		list: false,
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		switch (arg) {
			case "--scenario":
				options.scenario = argv[++index];
				break;
			case "--baseline":
				options.baseline = true;
				break;
			case "--model":
				options.model = argv[++index] ?? DEFAULT_MODEL;
				break;
			case "--timeout":
				options.timeoutMs = Number(argv[++index] ?? DEFAULT_TIMEOUT_MS);
				break;
			case "--out":
				options.outDir = argv[++index] ?? DEFAULT_OUT_DIR;
				break;
			case "--list":
				options.list = true;
				break;
			case "--help":
			case "-h":
				console.log(
					[
						"用法：node eval/run.ts [选项]",
						"  --scenario <id>   只跑指定场景（--list 查看可用 id）",
						"  --baseline        同时跑无工具 baseline",
						"  --model <spec>    模型，默认 deepseek/deepseek-flash",
						"  --timeout <ms>    单场景超时，默认 240000",
						"  --out <dir>       报告目录，默认 eval/results",
						"  --list            列出场景",
					].join("\n"),
				);
				process.exit(0);
				break;
			default:
				if (arg?.startsWith("-")) throw new Error(`未知参数: ${arg}`);
		}
	}
	return options;
}

// ---------------------------------------------------------------------------
// Agent 运行
// ---------------------------------------------------------------------------

async function runAgent(scenario: Scenario, modelSpec: string, timeoutMs: number): Promise<RunRecord> {
	const world = createWorld(scenario.world);
	const { session } = await createMeetAgentSession({ model: modelSpec, amap: world.api });
	const usage = emptyUsage();
	const toolCalls: ToolCallRecord[] = [];
	const pending = new Map<string, { name: string; args: unknown }>();
	let allText = "";
	let lastText = "";
	let finalText = "";
	let aborted = false;

	session.subscribe((event) => {
		switch (event.type) {
			case "tool_execution_start":
				pending.set(event.toolCallId, { name: event.toolName, args: event.args });
				break;
			case "tool_execution_end": {
				const entry = pending.get(event.toolCallId);
				const result = event.result as
					| { details?: unknown; content?: Array<{ type: string; text?: string }> }
					| null
					| undefined;
				const text = result?.content?.find((part) => part.type === "text")?.text ?? "";
				toolCalls.push({
					name: event.toolName,
					args: entry?.args,
					isError: event.isError,
					details: result?.details,
					text,
					durationMs: event.durationMs,
				});
				pending.delete(event.toolCallId);
				break;
			}
			case "message_end": {
				if (event.message.role !== "assistant") break;
				const message = event.message as AssistantMessage;
				addUsage(usage, session.model, message);
				const text = message.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.filter((part) => part.length > 0)
					.join("\n");
				if (!text.trim()) break;
				allText += `${text}\n`;
				lastText = text;
				if (!message.content.some((part) => part.type === "toolCall")) finalText = text;
				break;
			}
		}
	});

	const started = performance.now();
	let error: string | undefined;
	const timer = setTimeout(() => {
		aborted = true;
		void session.abort();
	}, timeoutMs);
	try {
		await session.prompt(scenario.prompt);
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
	} finally {
		clearTimeout(timer);
		session.dispose();
	}
	const latencyMs = performance.now() - started;

	return {
		scenarioId: scenario.id,
		mode: "agent",
		model: modelSpec,
		finalText: finalText || lastText,
		allText,
		toolCalls,
		latencyMs,
		usage,
		error,
		aborted,
	};
}

// ---------------------------------------------------------------------------
// Baseline 运行（无工具、单次 LLM）
// ---------------------------------------------------------------------------

async function runBaseline(
	scenario: Scenario,
	runtime: ModelRuntime,
	modelSpec: string,
	timeoutMs: number,
): Promise<RunRecord> {
	const slash = modelSpec.indexOf("/");
	if (slash <= 0) throw new Error(`模型需要 "provider/model" 格式，收到: ${modelSpec}`);
	const model = runtime.getModel(modelSpec.slice(0, slash), modelSpec.slice(slash + 1));
	if (!model) throw new Error(`找不到模型: ${modelSpec}`);

	const started = performance.now();
	const response = await runtime.completeSimple(
		model,
		{
			systemPrompt: BASELINE_SYSTEM_PROMPT,
			messages: [{ role: "user", content: scenario.prompt, timestamp: Date.now() }],
		},
		{ signal: AbortSignal.timeout(timeoutMs) },
	);
	const latencyMs = performance.now() - started;
	const text = response.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.filter((part) => part.length > 0)
		.join("\n");
	const usage = emptyUsage();
	addUsage(usage, model, response);

	return {
		scenarioId: scenario.id,
		mode: "baseline",
		model: modelSpec,
		finalText: text,
		allText: text,
		toolCalls: [],
		latencyMs,
		usage,
		error: response.errorMessage,
	};
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

function costText(usage: UsageTotals): string {
	if (usage.costCNY > 0) return `¥${usage.costCNY.toFixed(4)}`;
	if (usage.costUSD > 0) return `$${usage.costUSD.toFixed(4)}`;
	return "-";
}

interface Aggregate {
	total: number;
	success: number;
	workflow: number;
	grounded: number;
	avgToolCalls: number;
	avgLatencyMs: number;
	totalTokens: number;
	totalCostCNY: number;
	totalCostUSD: number;
}

function aggregate(entries: Array<{ record: RunRecord; verdict: { success: boolean; workflow: boolean; grounded: boolean } }>): Aggregate {
	const total = entries.length;
	if (total === 0) {
		return { total: 0, success: 0, workflow: 0, grounded: 0, avgToolCalls: 0, avgLatencyMs: 0, totalTokens: 0, totalCostCNY: 0, totalCostUSD: 0 };
	}
	const sum = (pick: (entry: (typeof entries)[number]) => number): number =>
		entries.reduce((acc, entry) => acc + pick(entry), 0);
	return {
		total,
		success: entries.filter((entry) => entry.verdict.success).length,
		workflow: entries.filter((entry) => entry.verdict.workflow).length,
		grounded: entries.filter((entry) => entry.verdict.grounded).length,
		avgToolCalls: sum((entry) => entry.record.toolCalls.length) / total,
		avgLatencyMs: sum((entry) => entry.record.latencyMs) / total,
		totalTokens: sum(
			(entry) =>
				entry.record.usage.input +
				entry.record.usage.cacheRead +
				entry.record.usage.cacheWrite +
				entry.record.usage.output,
		),
		totalCostCNY: sum((entry) => entry.record.usage.costCNY),
		totalCostUSD: sum((entry) => entry.record.usage.costUSD),
	};
}

function pct(value: number, total: number): string {
	return total === 0 ? "—" : `${value}/${total} (${Math.round((value / total) * 100)}%)`;
}

const PREFERENCE_LABELS: Record<string, string> = {
	simultaneous: "同时到达",
	time: "时间优先",
	money: "省钱",
	transfers: "少换乘",
	direct: "直达",
	none: "—",
};

function rateRow(
	label: string,
	agentValue: number,
	agent: Aggregate,
	baselineValue: number | null,
	baseline: Aggregate,
): string {
	return `| ${label} | ${pct(agentValue, agent.total)} | ${baselineValue !== null && baseline.total > 0 ? pct(baselineValue, baseline.total) : "—"} |`;
}

function buildMarkdown(results: ScenarioResult[], modelSpec: string): string {
	const agentEntries = results.filter((result) => result.agent).map((result) => result.agent!);
	const baselineEntries = results.filter((result) => result.baseline).map((result) => result.baseline!);
	const agent = aggregate(agentEntries);
	const baseline = aggregate(baselineEntries);
	const lines: string[] = [
		"# meet-agent Eval Report",
		"",
		`- 生成时间：${new Date().toISOString()}`,
		`- 模型：${modelSpec}`,
		`- 场景数：${results.length}`,
		"- 评测方式：真实 LLM + 确定性高德模拟世界（事实固定，结果可复现）",
		"",
		"## 汇总",
		"",
		"| 指标 | Agent（4 工具） | Baseline（无工具） |",
		"|---|---|---|",
		rateRow("任务成功率", agent.success, agent, baseline.success, baseline),
		rateRow("工具链路合规率", agent.workflow, agent, null, baseline),
		rateRow("事实引用率", agent.grounded, agent, baseline.grounded, baseline),
		`| 平均工具调用 | ${agent.avgToolCalls.toFixed(1)} | — |`,
		`| 平均端到端耗时 | ${(agent.avgLatencyMs / 1000).toFixed(1)}s | ${baseline.total > 0 ? `${(baseline.avgLatencyMs / 1000).toFixed(1)}s` : "—"} |`,
		`| 总 token | ${agent.totalTokens} | ${baseline.totalTokens} |`,
		`| 总成本 | ${agent.totalCostCNY > 0 ? `¥${agent.totalCostCNY.toFixed(4)}` : `$${agent.totalCostUSD.toFixed(4)}`} | ${baseline.totalCostCNY > 0 ? `¥${baseline.totalCostCNY.toFixed(4)}` : baseline.totalCostUSD > 0 ? `$${baseline.totalCostUSD.toFixed(4)}` : "—"} |`,
		"",
		"## 明细",
		"",
		"| 场景 | 偏好 | Agent | 推荐 | 最优 | 工具调用 | 耗时 | 成本 | 说明 |",
		"|---|---|---|---|---|---|---|---|---|",
	];
	for (const result of results) {
		const agentResult = result.agent;
		const record = agentResult?.record;
		const verdict = agentResult?.verdict;
		lines.push(
			`| ${result.scenarioId} | ${PREFERENCE_LABELS[result.preference] ?? result.preference} | ${verdict ? (verdict.success ? "✅" : "❌") : "⚠️"} | ${verdict?.recommended ?? "—"} | ${result.optimal.join(" / ")} | ${record?.toolCalls.length ?? 0} | ${record ? `${(record.latencyMs / 1000).toFixed(1)}s` : "—"} | ${record ? costText(record.usage) : "—"} | ${verdict?.detail ?? record?.error ?? "未运行"} |`,
		);
	}
	if (baseline.total > 0) {
		lines.push("", "## Baseline 明细（无工具）", "", "| 场景 | 结果 | 推荐 | 说明 |", "|---|---|---|---|");
		for (const result of results) {
			if (!result.baseline) continue;
			const verdict = result.baseline.verdict;
			lines.push(
				`| ${result.scenarioId} | ${verdict.success ? "✅" : "❌"} | ${verdict.recommended ?? "—"} | ${verdict.detail} |`,
			);
		}
	}
	lines.push(
		"",
		"## 判分口径",
		"",
		"- **任务成功**：跨城/同城场景要求推荐对象是客观最优（同指标并列均算对），且必须出现在工具探测/对比结果里；直达场景要求识别出直达更优；失败场景要求如实说明失败且不编造城市。",
		"- **工具链路合规**：跨城要求 geo_locate ≥2 且 meeting_candidates ≥2（清单 + 多城探测）；同城要求 geo_locate ≥2、meeting_candidates ≥1、transit_leg ≥4、rank_meeting_points ≥1。",
		"- **事实引用**：最终回答里至少有一个耗时/票价数字与工具返回的事实一致（±2 分钟 / ±0.5 元）。",
		"",
	);
	return lines.join("\n");
}

function printSummary(results: ScenarioResult[]): void {
	console.log("\n================ Eval Summary ================");
	for (const result of results) {
		const verdict = result.agent?.verdict;
		const record = result.agent?.record;
		const mark = verdict ? (verdict.success ? "✅" : "❌") : "⚠️";
		const latency = record ? `${(record.latencyMs / 1000).toFixed(1)}s` : "-";
		console.log(`${mark} ${result.scenarioId.padEnd(20)} ${verdict?.recommended ?? "-"}  [${latency}]  ${verdict?.detail ?? record?.error ?? ""}`);
		if (result.baseline) {
			const b = result.baseline.verdict;
			console.log(`   baseline: ${b.success ? "✅" : "❌"} ${b.recommended ?? "-"} — ${b.detail}`);
		}
	}
	const agent = aggregate(results.filter((result) => result.agent).map((result) => result.agent!));
	const baseline = aggregate(results.filter((result) => result.baseline).map((result) => result.baseline!));
	console.log("----------------------------------------------");
	console.log(`Agent    成功率 ${pct(agent.success, agent.total)} | 链路 ${pct(agent.workflow, agent.total)} | 事实引用 ${pct(agent.grounded, agent.total)} | 平均工具 ${agent.avgToolCalls.toFixed(1)} | 平均 ${(agent.avgLatencyMs / 1000).toFixed(1)}s`);
	if (baseline.total > 0) {
		console.log(`Baseline 成功率 ${pct(baseline.success, baseline.total)} | 事实引用 ${pct(baseline.grounded, baseline.total)} | 平均 ${(baseline.avgLatencyMs / 1000).toFixed(1)}s`);
	}
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

const options = parseArgs(process.argv.slice(2));
if (options.list) {
	for (const scenario of SCENARIOS) console.log(`${scenario.id.padEnd(20)} ${scenario.title}`);
	process.exit(0);
}

const scenarios = options.scenario
	? SCENARIOS.filter((scenario) => scenario.id === options.scenario)
	: SCENARIOS;
if (scenarios.length === 0) {
	console.error(`找不到场景: ${options.scenario}`);
	process.exit(1);
}

const runtime = await ModelRuntime.create();
const results: ScenarioResult[] = [];
for (const scenario of scenarios) {
	console.log(`\n▶ ${scenario.id} — ${scenario.title}`);
	const result: ScenarioResult = {
		scenarioId: scenario.id,
		title: scenario.title,
		expectation: scenario.expectation,
		preference: scenario.preference,
		optimal: optimalFor(scenario),
	};
	try {
		const record = await runAgent(scenario, options.model, options.timeoutMs);
		const verdict = judgeAgent(scenario, record);
		result.agent = { record, verdict };
		console.log(`  agent: ${verdict.success ? "✅" : "❌"} ${verdict.detail} (${record.toolCalls.length} tools, ${(record.latencyMs / 1000).toFixed(1)}s${record.error ? `, error: ${record.error}` : ""})`);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const record: RunRecord = {
			scenarioId: scenario.id,
			mode: "agent",
			model: options.model,
			finalText: "",
			allText: "",
			toolCalls: [],
			latencyMs: 0,
			usage: emptyUsage(),
			error: message,
		};
		result.agent = { record, verdict: judgeAgent(scenario, record) };
		console.log(`  agent: ❌ 运行失败: ${message}`);
	}

	if (options.baseline) {
		try {
			const record = await runBaseline(scenario, runtime, options.model, options.timeoutMs);
			const verdict = judgeBaseline(scenario, record);
			result.baseline = { record, verdict };
			console.log(`  baseline: ${verdict.success ? "✅" : "❌"} ${verdict.detail} (${(record.latencyMs / 1000).toFixed(1)}s)`);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const record: RunRecord = {
				scenarioId: scenario.id,
				mode: "baseline",
				model: options.model,
				finalText: "",
				allText: "",
				toolCalls: [],
				latencyMs: 0,
				usage: emptyUsage(),
				error: message,
			};
			result.baseline = { record, verdict: judgeBaseline(scenario, record) };
			console.log(`  baseline: ❌ 运行失败: ${message}`);
		}
	}
	results.push(result);
}

mkdirSync(options.outDir, { recursive: true });
const report = {
	generatedAt: new Date().toISOString(),
	model: options.model,
	scenarioCount: results.length,
	results,
};
// 单场景调试不覆盖全量 latest.json / latest.md。
const prefix = options.scenario ? `scenario-${options.scenario}` : "latest";
const jsonPath = join(options.outDir, `${prefix}.json`);
const mdPath = join(options.outDir, `${prefix}.md`);
writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
writeFileSync(mdPath, buildMarkdown(results, options.model), "utf8");
printSummary(results);
console.log(`\n报告已写入 ${jsonPath} 与 ${mdPath}`);
