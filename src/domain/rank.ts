/**
 * 会合点事实计算（纯函数，不发网络请求）。
 *
 * 工具只做事实计算与硬校验，不做打分、不做排序——判断权全在调用方 LLM：
 * 同一组事实面对「同时到达」「时间优先」「少换乘」「省钱」等不同偏好会得出
 * 不同选择，硬编码权重无法覆盖（也不应假装中立）。
 * 每个候选由两条腿推导四个事实维度：
 *   gap          A→C 与 B→C 耗时差（公平性，双方等待越少越好）
 *   maxDuration  两条腿里较长的耗时（体验下限）
 *   transfers    两条腿换乘次数之和
 *   fare         两条腿费用之和（任一腿费用未知则为 null）
 * 另附两个客观参考：帕累托支配标记（无代价更优集合）与阈值警示（flags）。
 */
import { ToolInputError } from "../errors.ts";
import { formatDuration } from "../amap/validate.ts";
import type { IncompletePoint, LegSummary, PointFact, RankPointInput, RankResult } from "./types.ts";

/**
 * 城际段时长：rail 分段耗时之和（跨城方案的市内通勤走 walk/bus/subway 分段，
 * 城际在途走 rail 分段）。无 rail 分段或分段缺耗时返回 null，调用方回退全程时长。
 */
export function intercityDurationMin(leg: LegSummary): number | null {
	let railMin = 0;
	for (const segment of leg.segments) {
		if (segment.mode !== "rail") continue;
		if (segment.durationMin === undefined) return null;
		railMin += segment.durationMin;
	}
	return railMin > 0 ? railMin : null;
}

/** 单个候选的完整事实行（内部）：四维由两条腿推导。 */
interface FactRow {
	id: string;
	name: string;
	aDurationMin: number;
	bDurationMin: number;
	gap: number;
	maxDuration: number;
	transfers: number;
	fare: number | null;
}

function round(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function validateLeg(leg: { durationMin: number; transfers: number; fareYuan: number | null }, label: string): void {
	if (!Number.isFinite(leg.durationMin) || leg.durationMin <= 0 || leg.durationMin > 1440) {
		throw new ToolInputError(`${label}.duration_min 必须是 1~1440 之间的数字`, "取 transit_leg 主方案的耗时，不要自己估算");
	}
	if (!Number.isInteger(leg.transfers) || leg.transfers < 0 || leg.transfers > 20) {
		throw new ToolInputError(`${label}.transfers 必须是 0~20 的整数`);
	}
	if (leg.fareYuan !== null && (!Number.isFinite(leg.fareYuan) || leg.fareYuan < 0)) {
		throw new ToolInputError(`${label}.fare_yuan 必须是非负数字或 null（未知填 null，不要估算）`);
	}
}

/** 阈值警示：只陈述越过事实阈值的事实，不产生推荐语义。 */
function buildFlags(row: FactRow): string[] {
	const flags: string[] = [];
	if (row.gap > 30) flags.push(`时间不均衡（相差 ${formatDuration(Math.round(row.gap))}）`);
	if (row.maxDuration > 90) flags.push("单程超过 90 分钟");
	if (row.transfers >= 4) flags.push(`换乘偏多（共 ${row.transfers} 次）`);
	if (row.fare === null) flags.push("费用未知");
	return flags;
}

/** 帕累托支配：x 在全部已知维度不劣于 y 且至少一维严格更优（null 维度跳过比较）。 */
function dominates(x: FactRow, y: FactRow): boolean {
	if (x.id === y.id) return false;
	const pairs: Array<[number | null, number | null]> = [
		[x.gap, y.gap],
		[x.maxDuration, y.maxDuration],
		[x.transfers, y.transfers],
		[x.fare, y.fare],
	];
	let strictlyBetter = false;
	for (const [xv, yv] of pairs) {
		if (xv === null || yv === null) continue;
		if (xv > yv + 1e-9) return false;
		if (xv < yv - 1e-9) strictlyBetter = true;
	}
	return strictlyBetter;
}

/**
 * 把每个候选的两条腿（A→C、B→C）汇总为事实表：按输入顺序输出四维事实
 * （时间差/最长单程/换乘合计/费用合计）、帕累托标记与阈值警示。
 * 不打分、不排序；两条腿不齐的候选列入 incomplete，不参与帕累托比较。
 */
export function rankMeetingPoints(points: RankPointInput[]): RankResult {
	if (points.length === 0) {
		throw new ToolInputError("points 不能为空，至少提供一个候选会合点");
	}
	if (points.length > 6) {
		throw new ToolInputError("points 最多 6 个候选会合点", "先缩小候选范围再对比，或分批对比");
	}

	const seen = new Set<string>();
	for (const point of points) {
		const id = point.id.trim();
		if (!id) throw new ToolInputError("每个候选会合点都需要非空 id");
		if (seen.has(id)) {
			throw new ToolInputError(`候选会合点 id 重复: ${id}`, "id 用于对齐 A→C 与 B→C 两条腿，必须唯一");
		}
		seen.add(id);
		if (point.a) validateLeg(point.a, `${id}.a`);
		if (point.b) validateLeg(point.b, `${id}.b`);
	}

	const complete: FactRow[] = [];
	const incomplete: IncompletePoint[] = [];

	for (const point of points) {
		if (!point.a || !point.b) {
			const reason =
				!point.a && !point.b
					? "A→C 与 B→C 线路均缺失"
					: !point.a
						? "缺少 A→C 线路数据"
						: "缺少 B→C 线路数据";
			incomplete.push({ id: point.id, name: point.name, reason });
			continue;
		}
		const fareKnown = point.a.fareYuan !== null && point.b.fareYuan !== null;
		complete.push({
			id: point.id,
			name: point.name,
			aDurationMin: point.a.durationMin,
			bDurationMin: point.b.durationMin,
			gap: Math.abs(point.a.durationMin - point.b.durationMin),
			maxDuration: Math.max(point.a.durationMin, point.b.durationMin),
			transfers: point.a.transfers + point.b.transfers,
			fare: fareKnown ? round((point.a.fareYuan ?? 0) + (point.b.fareYuan ?? 0), 2) : null,
		});
	}

	if (complete.length === 0) {
		throw new ToolInputError(
			"没有任何候选同时具备 A→C 与 B→C 两条线路数据，无法计算对比事实",
			"先对每个候选分别调用 transit_leg 两次，再把结果填入 points",
		);
	}

	const rows: PointFact[] = complete.map((row) => ({
		id: row.id,
		name: row.name,
		aDurationMin: Math.round(row.aDurationMin),
		bDurationMin: Math.round(row.bDurationMin),
		gapMin: Math.round(row.gap),
		maxDurationMin: Math.round(row.maxDuration),
		transfers: row.transfers,
		fareYuan: row.fare,
		pareto: !complete.some((other) => dominates(other, row)),
		flags: buildFlags(row),
	}));

	return { rows, incomplete };
}
