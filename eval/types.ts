/** Eval 运行时与判分共用的数据结构。 */
import type { UsageTotals } from "../src/usage.ts";

export interface ToolCallRecord {
	name: string;
	args: unknown;
	isError: boolean;
	/** 工具返回的 details（meeting_candidates 的 probes、rank 的 rows 都在这里）。 */
	details: unknown;
	text: string;
	durationMs?: number;
}

export interface RunRecord {
	scenarioId: string;
	mode: "agent" | "baseline";
	model: string;
	finalText: string;
	allText: string;
	toolCalls: ToolCallRecord[];
	latencyMs: number;
	usage: UsageTotals;
	error?: string;
	aborted?: boolean;
}

export interface Verdict {
	/** 主指标：是否给出了符合用户偏好的答案。 */
	success: boolean;
	/** 工具编排是否走完预期链路（两段式选城 / 逐候选算腿）。 */
	workflow: boolean;
	/** 推荐是否基于工具事实（不只是名字对，还要引用了事实数字）。 */
	grounded: boolean;
	/** 从最终回答中解析出的推荐对象（城市名/候选点名/直接前往）。 */
	recommended: string | null;
	/** 场景的客观最优答案（可能多个并列）。 */
	optimal: string[];
	/** 一句话说明成功/失败原因。 */
	detail: string;
}

export interface ScenarioResult {
	scenarioId: string;
	title: string;
	expectation: string;
	preference: string;
	optimal: string[];
	agent?: { record: RunRecord; verdict: Verdict };
	baseline?: { record: RunRecord; verdict: Verdict };
}
