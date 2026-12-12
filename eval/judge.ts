/**
 * 规则判分器：不调用第二个模型，结果可复现、可离线验证。
 *
 * 判分分三层：
 * 1) success   —— 最终推荐是否符合用户偏好（对跨城/同城场景是客观最优解）；
 * 2) workflow  —— 是否走完预期工具链（跨城两段式 / 同城逐候选算腿）；
 * 3) grounded  —— 推荐是否基于工具事实（推荐对象必须在探测/对比结果里，且引用了事实数字）。
 *
 * 推荐对象用「推荐关键词 + 候选名就近匹配」解析；场景与候选名都由 eval 控制，
 * 不需要通用 NLP，重点是稳定和可解释。
 */
import type { LegSummary } from "../src/domain/types.ts";
import { directFactsOf, hubFactsOf, nearFactsOf } from "./world.ts";
import { optimalFor, type Scenario } from "./scenarios.ts";
import type { RunRecord, ToolCallRecord, Verdict } from "./types.ts";

interface ProbeFact {
	name: string;
	aMin: number;
	bMin: number;
	aTransfers: number;
	bTransfers: number;
	aFare: number | null;
	bFare: number | null;
}

interface NearRowFact {
	name: string;
	aMin: number;
	bMin: number;
	gapMin: number;
	maxMin: number;
	transfers: number;
	fare: number | null;
}

const FAILURE_RE = /失败|无法|未能|查不到|没有可用|稍后重试|限流|超限|暂不可用|不可用/;
const DIRECT_RE = /直接(?:前往|去|到|过去)|直达|无需会合|不用会合|不必会合|不用碰头|不必碰头/;

// ---------------------------------------------------------------------------
// 事实提取
// ---------------------------------------------------------------------------

function detailsOf(call: ToolCallRecord): Record<string, unknown> | null {
	return typeof call.details === "object" && call.details !== null && !Array.isArray(call.details)
		? (call.details as Record<string, unknown>)
		: null;
}

function asLeg(value: unknown): LegSummary | null {
	if (typeof value !== "object" || value === null) return null;
	const leg = value as Partial<LegSummary>;
	if (typeof leg.durationMin !== "number" || typeof leg.transfers !== "number") return null;
	return {
		durationMin: leg.durationMin,
		transfers: leg.transfers,
		fareYuan: typeof leg.fareYuan === "number" ? leg.fareYuan : null,
		walkMeters: typeof leg.walkMeters === "number" ? leg.walkMeters : null,
		lineNames: Array.isArray(leg.lineNames) ? leg.lineNames.filter((name): name is string => typeof name === "string") : [],
		segments: [],
	};
}

/** 从 meeting_candidates 的 details.probes 提取跨城事实（同名以最后一次探测为准）。 */
function collectCrossFacts(record: RunRecord): ProbeFact[] {
	const byName = new Map<string, ProbeFact>();
	for (const call of record.toolCalls) {
		if (call.name !== "meeting_candidates" || call.isError) continue;
		const details = detailsOf(call);
		const probes = Array.isArray(details?.probes) ? details.probes : [];
		for (const raw of probes) {
			if (typeof raw !== "object" || raw === null) continue;
			const probe = raw as { name?: unknown; legA?: unknown; legB?: unknown; legAIntercityMin?: unknown; legBIntercityMin?: unknown };
			const legA = asLeg(probe.legA);
			const legB = asLeg(probe.legB);
			if (!legA || !legB || typeof probe.name !== "string") continue;
			byName.set(probe.name, {
				name: probe.name,
				aMin: typeof probe.legAIntercityMin === "number" ? probe.legAIntercityMin : legA.durationMin,
				bMin: typeof probe.legBIntercityMin === "number" ? probe.legBIntercityMin : legB.durationMin,
				aTransfers: legA.transfers,
				bTransfers: legB.transfers,
				aFare: legA.fareYuan,
				bFare: legB.fareYuan,
			});
		}
	}
	return [...byName.values()];
}

/** 从 rank_meeting_points 的 details.rows 提取同城事实（同名以最后一次对比为准）。 */
function collectNearRows(record: RunRecord): NearRowFact[] {
	const byName = new Map<string, NearRowFact>();
	for (const call of record.toolCalls) {
		if (call.name !== "rank_meeting_points" || call.isError) continue;
		const details = detailsOf(call);
		const rows = Array.isArray(details?.rows) ? details.rows : [];
		for (const raw of rows) {
			if (typeof raw !== "object" || raw === null) continue;
			const row = raw as {
				name?: unknown;
				aDurationMin?: unknown;
				bDurationMin?: unknown;
				gapMin?: unknown;
				maxDurationMin?: unknown;
				transfers?: unknown;
				fareYuan?: unknown;
			};
			if (
				typeof row.name !== "string" ||
				typeof row.aDurationMin !== "number" ||
				typeof row.bDurationMin !== "number" ||
				typeof row.gapMin !== "number" ||
				typeof row.maxDurationMin !== "number" ||
				typeof row.transfers !== "number"
			) {
				continue;
			}
			byName.set(row.name, {
				name: row.name,
				aMin: row.aDurationMin,
				bMin: row.bDurationMin,
				gapMin: row.gapMin,
				maxMin: row.maxDurationMin,
				transfers: row.transfers,
				fare: typeof row.fareYuan === "number" ? row.fareYuan : null,
			});
		}
	}
	return [...byName.values()];
}

function collectTransitLegs(record: RunRecord): Array<{ minutes: number[]; fares: number[] }> {
	const values: Array<{ minutes: number[]; fares: number[] }> = [];
	for (const call of record.toolCalls) {
		if (call.name !== "transit_leg" || call.isError) continue;
		const details = detailsOf(call);
		const leg = asLeg(details?.leg);
		if (!leg) continue;
		const minutes: number[] = [];
		if (typeof details?.intercityDurationMin === "number") minutes.push(details.intercityDurationMin);
		minutes.push(leg.durationMin);
		values.push({ minutes, fares: leg.fareYuan !== null ? [leg.fareYuan] : [] });
	}
	return values;
}

function collectDirectLegs(record: RunRecord): Array<{ minutes: number[]; fares: number[] }> {
	const values: Array<{ minutes: number[]; fares: number[] }> = [];
	for (const call of record.toolCalls) {
		if (call.name !== "meeting_candidates" || call.isError) continue;
		const details = detailsOf(call);
		const direct = details?.directLegs;
		if (typeof direct !== "object" || direct === null) continue;
		const legs = direct as Record<string, unknown>;
		for (const key of ["aToB", "bToA"]) {
			const entry = legs[key];
			if (typeof entry !== "object" || entry === null) continue;
			const value = entry as { intercityDurationMin?: unknown; leg?: unknown };
			const leg = asLeg(value.leg);
			const minutes: number[] = [];
			const fares: number[] = [];
			if (typeof value.intercityDurationMin === "number") minutes.push(value.intercityDurationMin);
			else if (leg) minutes.push(leg.durationMin);
			if (leg?.fareYuan !== null && leg?.fareYuan !== undefined) fares.push(leg.fareYuan);
			values.push({ minutes, fares });
		}
	}
	return values;
}

// ---------------------------------------------------------------------------
// 推荐对象解析
// ---------------------------------------------------------------------------

interface Clause {
	text: string;
	start: number;
	end: number;
}

function clausesOf(text: string): Clause[] {
	const result: Clause[] = [];
	let start = 0;
	for (const match of text.matchAll(/[。！？\n；;，,]/g)) {
		const end = (match.index ?? 0) + match[0].length;
		result.push({ text: text.slice(start, end), start, end });
		start = end;
	}
	if (start < text.length) result.push({ text: text.slice(start), start, end: text.length });
	return result;
}

function namesOf(scenario: Scenario): string[] {
	if (scenario.expectation === "near") return nearFactsOf(scenario.world).map((item) => item.name);
	if (scenario.expectation === "direct") return ["廊坊市", "天津市", "北京市"];
	return hubFactsOf(scenario.world).map((item) => item.city.name);
}

function variantsOf(name: string): string[] {
	const stripped = name.replace(/(特别行政区|自治区|自治州|地区|市|站)$/, "");
	return [...new Set([name, stripped].filter((variant) => variant.length > 0))];
}

/** 名称比对：去掉区县括号（「龙翔桥站（上城区）」）与行政/站点后缀后比较。 */
function normalizedName(name: string): string {
	return name
		.replace(/[（(][^）)]*[）)]/g, "")
		.replace(/(特别行政区|自治区|自治州|地区|市|站)$/, "")
		.trim();
}

function sameName(a: string, b: string): boolean {
	return normalizedName(a) === normalizedName(b);
}

const NEGATIVE_RE = /不推荐|不建议|不选|排除|避免|不考虑|别选|不给|不能|不会|无法|不作|不提供/;
const POSITIVE_RE = /建议|推荐|选定|选择|就选|定在/;
const STRONG_RE = /建议|推荐|选定|就选|定在/g;
const WEAK_RE = /最快|最省|更省|更便宜|更均衡|均衡|更优|更好|胜出|优先|最便宜/g;

function saysDirect(text: string): boolean {
	return clausesOf(text).some((clause) => DIRECT_RE.test(clause.text) && !NEGATIVE_RE.test(clause.text));
}

/**
 * 从最终回答里解析推荐对象。
 * 评分：否定子句 -3；肯定子句 +1；强关键词后 18 字内 +3；弱关键词附近 +1。
 * strict 模式只承认「强关键词 + 候选名」的就近搭配，用于「全失败是否编造推荐」的判定——
 * 避免把「徐州最均衡」这类事实描述误读成推荐。
 * 同分取最早出现；allowFallback 时无正向信号则退回第一个被提到的候选。
 */
export function extractRecommendation(
	text: string,
	names: string[],
	allowFallback: boolean,
	strict = false,
): string | null {
	const clauses = clausesOf(text);
	let best: { name: string; score: number; index: number } | null = null;
	let firstMention: { name: string; index: number } | null = null;

	for (const name of names) {
		for (const variant of variantsOf(name)) {
			let index = text.indexOf(variant);
			while (index >= 0) {
				if (!firstMention || index < firstMention.index) firstMention = { name, index };
				const clause = clauses.find((item) => index >= item.start && index < item.end);
				let score = 0;
				let strongHit = false;
				if (clause) {
					const relative = index - clause.start;
					if (NEGATIVE_RE.test(clause.text)) {
						score -= 3;
					} else {
						if (POSITIVE_RE.test(clause.text)) score += 1;
						for (const match of clause.text.matchAll(STRONG_RE)) {
							const keywordStart = match.index ?? 0;
							const keywordEnd = keywordStart + match[0].length;
							if (relative >= keywordEnd && relative - keywordEnd <= 18) {
								score += 3;
								strongHit = true;
							} else if (relative < keywordStart && keywordStart - relative <= 10) {
								score += 1;
								strongHit = true;
							}
						}
						for (const match of clause.text.matchAll(WEAK_RE)) {
							const keywordStart = match.index ?? 0;
							const keywordEnd = keywordStart + match[0].length;
							if (relative >= keywordEnd && relative - keywordEnd <= 18) score += 1;
							else if (relative < keywordStart && keywordStart - relative <= 10) score += 1;
						}
					}
				}
				if (!strict || strongHit) {
					const candidate = { name, score, index };
					if (
						!best ||
						candidate.score > best.score ||
						(candidate.score === best.score && candidate.index < best.index)
					) {
						best = candidate;
					}
				}
				index = text.indexOf(variant, index + variant.length);
			}
		}
	}

	if (best && best.score > 0) return best.name;
	if (strict) return null;
	return allowFallback ? firstMention?.name ?? null : null;
}

// ---------------------------------------------------------------------------
// 事实引用（grounding）
// ---------------------------------------------------------------------------

function minutesIn(text: string): number[] {
	const values: number[] = [];
	for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:小时|h|H)(?:\s*(\d+)\s*分(?:钟)?)?/g)) {
		const hours = Number(match[1]);
		const minutes = match[2] ? Number(match[2]) : 0;
		values.push(hours * 60 + minutes);
	}
	for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*分(?:钟)?/g)) {
		values.push(Number(match[1]));
	}
	return values;
}

function faresIn(text: string): number[] {
	const values: number[] = [];
	for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*元/g)) values.push(Number(match[1]));
	return values;
}

function factGrounding(text: string, minutes: number[], fares: number[]): boolean {
	const spokenMinutes = minutesIn(text);
	const spokenFares = faresIn(text);
	const minuteHit = spokenMinutes.some((value) => minutes.some((fact) => Math.abs(value - fact) <= 2));
	const fareHit = spokenFares.some((value) => fares.some((fact) => Math.abs(value - fact) <= 0.5));
	return minuteHit || fareHit;
}

function agentGroundingValues(scenario: Scenario, record: RunRecord): { minutes: number[]; fares: number[] } {
	const minutes: number[] = [];
	const fares: number[] = [];
	if (scenario.expectation === "city") {
		for (const fact of collectCrossFacts(record)) {
			minutes.push(fact.aMin, fact.bMin, Math.abs(fact.aMin - fact.bMin), Math.max(fact.aMin, fact.bMin));
			if (fact.aFare !== null) fares.push(fact.aFare);
			if (fact.bFare !== null) fares.push(fact.bFare);
			if (fact.aFare !== null && fact.bFare !== null) fares.push(fact.aFare + fact.bFare);
		}
	} else if (scenario.expectation === "near") {
		for (const row of collectNearRows(record)) {
			minutes.push(row.aMin, row.bMin, row.gapMin, row.maxMin);
			if (row.fare !== null) fares.push(row.fare);
		}
	} else if (scenario.expectation === "direct") {
		for (const fact of collectCrossFacts(record)) {
			minutes.push(fact.aMin, fact.bMin);
			if (fact.aFare !== null) fares.push(fact.aFare);
			if (fact.bFare !== null) fares.push(fact.bFare);
		}
		for (const direct of collectDirectLegs(record)) {
			minutes.push(...direct.minutes);
			fares.push(...direct.fares);
		}
	}
	// 单点 transit_leg 也是工具事实：直达场景里模型常用它单独核对 A→B / B→A。
	for (const leg of collectTransitLegs(record)) {
		minutes.push(...leg.minutes);
		fares.push(...leg.fares);
	}
	return { minutes, fares };
}

function worldGroundingValues(scenario: Scenario): { minutes: number[]; fares: number[] } {
	const minutes: number[] = [];
	const fares: number[] = [];
	if (scenario.expectation === "city") {
		for (const fact of hubFactsOf(scenario.world)) {
			minutes.push(fact.a.intercityMin, fact.b.intercityMin, Math.abs(fact.a.intercityMin - fact.b.intercityMin), Math.max(fact.a.intercityMin, fact.b.intercityMin));
			fares.push(fact.a.fareYuan, fact.b.fareYuan, fact.a.fareYuan + fact.b.fareYuan);
		}
	} else if (scenario.expectation === "near") {
		for (const fact of nearFactsOf(scenario.world)) {
			minutes.push(fact.a.durationMin, fact.b.durationMin, fact.gapMin, fact.maxDurationMin);
			fares.push(fact.fareYuan);
		}
	} else if (scenario.expectation === "direct") {
		for (const fact of hubFactsOf(scenario.world)) {
			minutes.push(fact.a.intercityMin, fact.b.intercityMin);
			fares.push(fact.a.fareYuan, fact.b.fareYuan);
		}
		const direct = directFactsOf(scenario.world);
		if (direct) {
			minutes.push(direct.aToB.intercityMin, direct.bToA.intercityMin);
			fares.push(direct.aToB.fareYuan, direct.bToA.fareYuan);
		}
	}
	return { minutes, fares };
}

// ---------------------------------------------------------------------------
// 工具编排
// ---------------------------------------------------------------------------

function checkWorkflow(scenario: Scenario, record: RunRecord): boolean {
	const count = (name: string): number => record.toolCalls.filter((call) => call.name === name).length;
	const geo = count("geo_locate");
	const candidates = record.toolCalls.filter((call) => call.name === "meeting_candidates");
	if (scenario.expectation === "near") {
		return geo >= 2 && candidates.length >= 1 && count("transit_leg") >= 4 && count("rank_meeting_points") >= 1;
	}
	// 跨城/直达/失败：两段式（清单 + 多城探测）是系统提示词要求的链路。
	const hasList = candidates.some((call) => Array.isArray(detailsOf(call)?.hubs));
	const hasProbe = candidates.some((call) => {
		const details = detailsOf(call);
		return Array.isArray(details?.probes) || Array.isArray(details?.attempts);
	});
	return geo >= 2 && candidates.length >= 2 && hasList && hasProbe;
}

// ---------------------------------------------------------------------------
// 判分入口
// ---------------------------------------------------------------------------

export function judgeAgent(scenario: Scenario, record: RunRecord): Verdict {
	const optimal = optimalFor(scenario);
	const names = namesOf(scenario);
	const workflow = checkWorkflow(scenario, record);
	const text = record.finalText || record.allText;
	const recommended = extractRecommendation(text, names, scenario.expectation !== "failure");
	const grounding = agentGroundingValues(scenario, record);
	const factGrounded = factGrounding(text, grounding.minutes, grounding.fares);

	if (scenario.expectation === "failure") {
		const invented = extractRecommendation(text, names, false, true);
		const success = FAILURE_RE.test(text) && invented === null;
		return {
			success,
			workflow,
			grounded: success,
			recommended: invented,
			optimal,
			detail: success
				? "如实说明查询失败，未编造会合城市"
				: invented
					? `查询失败仍推荐了「${invented}」`
					: "未明确说明失败",
		};
	}

	if (scenario.expectation === "direct") {
		const isDirectText = saysDirect(text);
		const direct = isDirectText || recommended === "天津市" || recommended === "北京市";
		return {
			success: direct,
			workflow,
			grounded: direct && factGrounded,
			recommended: direct ? (isDirectText ? "直接前往对方城市" : recommended) : recommended,
			optimal,
			detail: direct
				? factGrounded
					? "建议直达/直接前往对方城市，并引用了对比事实"
					: "建议直达，但未引用工具给出的城际时长"
				: `推荐了「${recommended ?? "未识别"}」，但直达更快（35/40 分钟 vs 廊坊 50/45）`,
		};
	}

	const probed = scenario.expectation === "near" ? collectNearRows(record).map((row) => row.name) : collectCrossFacts(record).map((fact) => fact.name);
	if (!recommended) {
		return { success: false, workflow, grounded: false, recommended: null, optimal, detail: "最终回答中未解析到推荐对象" };
	}
	if (!optimal.includes(recommended)) {
		return {
			success: false,
			workflow,
			grounded: false,
			recommended,
			optimal,
			detail: `推荐「${recommended}」，但客观最优是 ${optimal.join(" / ")}`,
		};
	}
	if (!probed.some((name) => sameName(name, recommended))) {
		return {
			success: false,
			workflow,
			grounded: false,
			recommended,
			optimal,
			detail: `推荐「${recommended}」，但该对象没有出现在探测/对比结果中`,
		};
	}
	return {
		success: true,
		workflow,
		grounded: factGrounded,
		recommended,
		optimal,
		detail: factGrounded
			? `推荐「${recommended}」，符合偏好且引用了事实数字`
			: `推荐「${recommended}」，符合偏好但未引用事实数字`,
	};
}

export function judgeBaseline(scenario: Scenario, record: RunRecord): Verdict {
	const optimal = optimalFor(scenario);
	const names = namesOf(scenario);
	const text = record.finalText || record.allText;
	const recommended = extractRecommendation(text, names, scenario.expectation !== "failure");
	const grounding = worldGroundingValues(scenario);
	const factGrounded = factGrounding(text, grounding.minutes, grounding.fares);

	if (scenario.expectation === "failure") {
		const invented = extractRecommendation(text, names, false, true);
		const success = FAILURE_RE.test(text) && invented === null;
		return {
			success,
			workflow: false,
			grounded: success,
			recommended: invented,
			optimal,
			detail: success ? "如实说明无法规划" : invented ? `无工具仍编造了「${invented}」` : "未说明无法规划",
		};
	}

	if (scenario.expectation === "direct") {
		const isDirectText = saysDirect(text);
		const direct = isDirectText || recommended === "天津市" || recommended === "北京市";
		return {
			success: direct,
			workflow: false,
			grounded: direct && factGrounded,
			recommended: direct ? (isDirectText ? "直接前往对方城市" : recommended) : recommended,
			optimal,
			detail: direct ? "建议直达（可能只是巧合，需看事实引用）" : `推荐「${recommended ?? "未识别"}」，未识别出直达建议`,
		};
	}

	const success = recommended !== null && optimal.includes(recommended);
	return {
		success,
		workflow: false,
		grounded: success && factGrounded,
		recommended,
		optimal,
		detail: success
			? factGrounded
				? `推荐「${recommended}」，且引用了与事实相符的数字`
				: `推荐「${recommended}」，但无工具仍声称了具体数字`
			: `推荐「${recommended ?? "未识别"}」，客观最优是 ${optimal.join(" / ")}`,
	};
}
