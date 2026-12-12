/**
 * 用量与计费口径：TUI 状态栏累计 assistant 消息 usage 并格式化为单行摘要。
 */
import { calculateCost, type AssistantMessage, type Model } from "@earendil-works/pi-ai";

/**
 * DeepSeek 官方人民币价目（元 / 百万 tokens），可用环境变量按项覆盖（官方调价时无需改代码）：
 *   MEET_AGENT_DEEPSEEK_CACHE_HIT_CNY / MEET_AGENT_DEEPSEEK_CACHE_MISS_CNY / MEET_AGENT_DEEPSEEK_OUTPUT_CNY
 * 非法值（非数字/负数）忽略并回落官方价。
 * pi-ai 的 usage 映射：input=未命中输入（已扣除缓存）、cacheRead=命中、output=输出。
 */
function envPrice(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export const DEEPSEEK_CNY_PER_M = {
	cacheHit: envPrice("MEET_AGENT_DEEPSEEK_CACHE_HIT_CNY", 0.2),
	cacheMiss: envPrice("MEET_AGENT_DEEPSEEK_CACHE_MISS_CNY", 2),
	output: envPrice("MEET_AGENT_DEEPSEEK_OUTPUT_CNY", 3),
};

export function calculateDeepSeekCostCNY(usage: {
	input: number;
	output: number;
	cacheRead: number;
}): number {
	const { cacheHit, cacheMiss, output } = DEEPSEEK_CNY_PER_M;
	return (usage.cacheRead * cacheHit + usage.input * cacheMiss + usage.output * output) / 1_000_000;
}

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUSD: number;
	costCNY: number;
}

export function emptyUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0, costCNY: 0 };
}

/** 累加一条助手消息的用量；deepseek 走人民币价目，其余 provider 走目录美元价。 */
export function addUsage(totals: UsageTotals, model: Model<any> | undefined, message: AssistantMessage): void {
	const usage = message.usage;
	if (!usage) return;
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	if (model?.provider === "deepseek") {
		totals.costCNY += calculateDeepSeekCostCNY(usage);
		return;
	}
	// 其余 provider：目录数据缺 cost 字段时 calculateCost 会抛错，这里降级为 0
	let cost: ReturnType<typeof calculateCost> | undefined = usage.cost;
	if (!cost && model) {
		try {
			cost = calculateCost(model, usage);
		} catch {
			cost = undefined;
		}
	}
	totals.costUSD += cost?.total ?? 0;
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60000);
	const seconds = Math.round((ms % 60000) / 1000);
	return `${minutes}m${seconds}s`;
}

/** 单行用量摘要，如 "↑1.2k(缓存50) ↓345 · ¥0.0034"；没有用量时返回空串。 */
export function formatUsageSummary(totals: UsageTotals): string {
	const { input, output, cacheRead, costUSD, costCNY } = totals;
	const parts: string[] = [];
	if (input || output) {
		parts.push(
			`↑${formatTokens(input)}${cacheRead ? `(缓存${formatTokens(cacheRead)})` : ""} ↓${formatTokens(output)}`,
		);
	}
	if (costCNY > 0) parts.push(`¥${costCNY.toFixed(4)}`);
	if (costUSD > 0) parts.push(`$${costUSD.toFixed(4)}`);
	return parts.join(" · ");
}
