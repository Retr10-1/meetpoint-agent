/**
 * rank_meeting_points：把每个候选的两条腿（A→C、B→C）汇总为事实对比表。
 *
 * 工具只做事实计算（时间差/最长单程/换乘合计/费用合计）与硬校验，不打分、不排序；
 * 「同时到达」「时间优先」等偏好如何取舍由调用方 LLM 结合用户要求判断。
 * 输入只接受 transit_leg 产出的数字，缺数据填 null 而不是估算。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatDuration } from "../amap/validate.ts";
import { rankMeetingPoints } from "../domain/rank.ts";
import type { RankPointInput } from "../domain/types.ts";
import { errorToResult, formatFare, textResult } from "./common.ts";

const rankLegSchema = Type.Object(
	{
		duration_min: Type.Number({
			minimum: 1,
			maximum: 1440,
			description: "单程耗时（分钟），取 transit_leg 排序提示的 duration_min（跨城为城际口径）",
		}),
		transfers: Type.Integer({ minimum: 0, maximum: 20, description: "换乘次数，取主方案" }),
		fare_yuan: Type.Optional(
			Type.Union([Type.Number({ minimum: 0, maximum: 2000 }), Type.Null()], {
				description: "费用（元）；接口没给就填 null，禁止估算",
			}),
		),
	},
	{ additionalProperties: false },
);

const rankPointSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 40, description: "候选 id（如 C1），需唯一" }),
		name: Type.String({ minLength: 1, maxLength: 80, description: "候选名称" }),
		a: Type.Optional(Type.Union([rankLegSchema, Type.Null()])),
		b: Type.Optional(Type.Union([rankLegSchema, Type.Null()])),
	},
	{ additionalProperties: false },
);

const rankParams = Type.Object(
	{
		points: Type.Array(rankPointSchema, {
			minItems: 1,
			maxItems: 6,
			description: "候选会合点，每个包含 A→C 与 B→C 两条腿",
		}),
	},
	{ additionalProperties: false },
);

function mapLeg(leg: { duration_min: number; transfers: number; fare_yuan?: number | null }): RankPointInput["a"] {
	return {
		durationMin: leg.duration_min,
		transfers: leg.transfers,
		fareYuan: leg.fare_yuan ?? null,
	};
}

export function createRankPointsTool(): ToolDefinition<typeof rankParams> {
	return {
		name: "rank_meeting_points",
		label: "Rank Meeting Points",
		description:
			"汇总候选会合点的双向方案事实：时间差（公平性）、最长单程、换乘合计、费用合计，并标记帕累托最优与阈值警示。不做打分不排序，候选按输入顺序列出；结合用户偏好的取舍由调用方完成。输入只接受 transit_leg 产出的数字，缺数据填 null 而不是估算。",
		promptSnippet: "rank_meeting_points: 候选两条腿 → 事实对比表（时间差/最长单程/换乘/费用 + 帕累托标记），不打分不排序",
		promptGuidelines: [
			"points 里的数字必须原样来自 transit_leg 的排序提示（duration_min 跨城为城际口径），禁止编造或估算；费用未知填 null",
			"候选数量上限 6；如果某个候选只拿到一条腿，可把另一条填 null，工具会把它列为数据不全",
			"工具不打分不排序：请结合用户偏好（「同时到达」看时间差、「时间优先」看最长单程、少换乘/省钱看对应列）自行选点并说明取舍理由；◆帕累托行是「无代价更优」的客观参考",
		],
		parameters: rankParams,
		execute: async (_toolCallId, params) => {
			try {
				const points: RankPointInput[] = params.points.map((point) => ({
					id: point.id,
					name: point.name,
					a: point.a ? mapLeg(point.a) : null,
					b: point.b ? mapLeg(point.b) : null,
				}));
				const result = rankMeetingPoints(points);

				const rows = [
					"候选 | A→C | B→C | 时间差 | 最长单程 | 总换乘 | 总费用 | 标记",
					...result.rows.map((point) => {
						const marks = [point.pareto ? "◆帕累托" : "", ...point.flags]
							.filter((mark) => mark.length > 0)
							.join("；");
						return [
							`${point.id} ${point.name}`,
							formatDuration(point.aDurationMin),
							formatDuration(point.bDurationMin),
							formatDuration(point.gapMin),
							formatDuration(point.maxDurationMin),
							`${point.transfers}次`,
							formatFare(point.fareYuan),
							marks || "-",
						].join(" | ");
					}),
				];

				const incompleteLines =
					result.incomplete.length > 0
						? [
								"数据不全（未参与帕累托比较）：",
								...result.incomplete.map(
									(point) => `- ${point.id} ${point.name}：${point.reason}`,
								),
							]
						: [];

				const notes: string[] = [
					"工具只计算事实（时间差/最长单程/换乘/费用），不打分、不排序；候选按输入顺序列出。",
					"◆帕累托 = 没有其它候选在全部已知维度不劣于它且至少一维更优；「费用未知」等警示见标记列。",
					"请结合用户偏好（如同时到达、时间优先、少换乘、省钱）自行权衡选点，并在答复中说明取舍理由。",
				];

				const text = [...notes, "", ...rows, ...incompleteLines].join("\n");
				return textResult(text, {
					rows: result.rows,
					incomplete: result.incomplete,
				});
			} catch (err) {
				return errorToResult(err);
			}
		},
	};
}
