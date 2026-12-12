/**
 * transit_leg：单条腿的点对点公交查询。
 *
 * 封装高德限制：一次只能一个起点、一个终点；官方 v5 要求 city1、city2 均传且只认 citycode。
 * 输出结构化的主方案摘要（duration_min / transfers / fare_yuan），供排序工具直接使用。
 * 跨城方案只显示城际部分：耗时取 rail 分段之和（剔除两端城市市内通勤，全程附在括号里，
 * 无法拆分时为全程）、线路只列铁路分段，市内通勤分段省略并在口径行说明；换乘与费用仍为全程口径。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AmapHttpApi } from "../amap/http.ts";
import { queryTransit } from "../amap/transit.ts";
import {
	assertCityCode,
	assertCoord,
	assertDistinctPoints,
	assertIntInRange,
	formatDuration,
	formatLngLat,
} from "../amap/validate.ts";
import type { LegSummary, TransitSegment } from "../domain/types.ts";
import { intercityDurationMin } from "../domain/rank.ts";
import { ToolInputError } from "../errors.ts";
import {
	CoordSchema,
	errorResult,
	errorToResult,
	formatDistance,
	formatFare,
	resolveApi,
	textResult,
} from "./common.ts";

const STRATEGY_LABELS: Record<number, string> = {
	0: "推荐（综合权重，默认）",
	1: "最经济（票价最低）",
	2: "最少换乘",
	3: "最少步行",
	4: "最舒适（优先空调车）",
	5: "不乘地铁",
	6: "地铁图模式（需要起终点都是地铁站 POI，本工具不支持）",
	7: "地铁优先（步行不超过 4km）",
	8: "时间最短",
};

const transitParams = Type.Object(
	{
		origin: CoordSchema,
		destination: CoordSchema,
		origin_citycode: Type.String({
			description: "起点城市 citycode（3~4 位数字），取自 geo_locate 或候选 POI，例如北京 010、杭州 0571",
		}),
		destination_citycode: Type.String({
			description: "终点城市 citycode（3~4 位数字）；同城时与 origin_citycode 相同",
		}),
		strategy: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 8,
				description: "官方换乘策略：0 推荐（默认）、1 最经济、2 最少换乘、3 最少步行、4 最舒适、5 不乘地铁、6 地铁图（不支持）、7 地铁优先、8 时间最短",
			}),
		),
	},
	{ additionalProperties: false },
);

function modeLabel(mode: TransitSegment["mode"]): string {
	switch (mode) {
		case "subway":
			return "地铁";
		case "bus":
			return "公交";
		case "rail":
			return "铁路";
		case "taxi":
			return "出租车";
		case "walk":
			return "步行";
		default:
			return "其他";
	}
}

/** 跨城方案且能拆出城际段（rail 分段之和小于全程）时，展示层只显示城际部分。 */
function intercityOnly(route: LegSummary): boolean {
	const intercity = intercityDurationMin(route);
	return intercity !== null && intercity < route.durationMin;
}

function describeRouteBody(route: LegSummary): string {
	// 跨城方案只显示城际部分：耗时取 rail 分段之和（全程附在括号里），线路只列铁路分段，
	// 市内通勤的步行/公交分段省略；换乘/费用仍为全程口径（由口径行说明）。
	// 同城方案或无 rail 分段（无法拆分）时显示全程门到门。
	const only = intercityOnly(route);
	const intercity = intercityDurationMin(route);
	const durationText = only
		? `城际 ${formatDuration(intercity ?? route.durationMin)}（全程 ${formatDuration(route.durationMin)}）`
		: `耗时 ${formatDuration(route.durationMin)}`;
	const lineNames = only
		? route.segments.filter((segment) => segment.mode === "rail").map((segment) => segment.lineName ?? "")
		: route.lineNames;
	const names = lineNames.filter((name) => name.length > 0);
	const lineText = names.length > 0 ? names.join(" → ") : "（接口未返回线路名）";
	const parts = [durationText, `换乘 ${route.transfers} 次`, `费用 ${formatFare(route.fareYuan)}`];
	// 仅铁路段（无市内接驳段）且步行未知时，不显示冗余的「步行 未知」。
	if (!only && !(intercity !== null && route.walkMeters === null)) {
		const walk = route.walkMeters === null ? "未知" : `${route.walkMeters} 米`;
		parts.push(`步行 ${walk}`);
	}
	parts.push(`线路：${lineText}`);
	return parts.join(" | ");
}

function describeRouteLine(route: LegSummary, index: number): string {
	return `${index}) ${describeRouteBody(route)}`;
}

function describeSegments(route: LegSummary, onlyIntercity: boolean): string[] {
	return route.segments
		.filter((segment) => (onlyIntercity ? segment.mode === "rail" : segment.mode !== "walk"))
		.map((segment) => {
			const stops =
				segment.fromStop && segment.toStop ? `：${segment.fromStop} → ${segment.toStop}` : "";
			const name = segment.lineName ? ` ${segment.lineName}` : "";
			return `  - ${modeLabel(segment.mode)}${name}${stops}`;
		});
}

export function createTransitLegTool(api?: AmapHttpApi): ToolDefinition<typeof transitParams> {
	return {
		name: "transit_leg",
		label: "Transit Leg",
		description:
			"查询单条点对点公共交通方案（公交/地铁/城际铁路）。一次只能一个起点和一个终点；city1/city2 均必填且只接受 citycode（同城传相同值）。返回主方案的耗时、换乘、费用、步行距离与线路名；跨城方案只显示城际部分：耗时为城际口径（铁路分段之和，已剔除两端城市市内通勤，无法拆分时为全程）、线路只列铁路分段，换乘/费用仍为全程口径。",
		promptSnippet: "transit_leg: 单起点→单终点公交查询（点对点，citycode，禁止合并多候选）",
		promptGuidelines: [
			"高德公交接口是点对点的：每个候选会合点需要单独调用两次（A→C、B→C），不要把多个候选塞进一次调用",
			"origin_citycode / destination_citycode 必须是 3~4 位 citycode（如北京 010、杭州 0571），不是城市名也不是 6 位 adcode；同城传相同值，跨城各填各自 citycode",
			"strategy 使用官方语义：0 推荐、1 最经济、2 最少换乘、3 最少步行、4 最舒适、5 不乘地铁、7 地铁优先、8 时间最短；6 地铁图模式需要 POI 起终点，本工具不支持",
			"排序只使用主方案（返回的第一条）的 duration_min / transfers / fare_yuan；费用缺失时填 null，不要估算",
			"跨城方案的 duration_min 为城际段（铁路分段之和，已剔除两端城市市内通勤，无法拆分时为全程），候选对比用该值；方案要点只显示城际（铁路）分段、市内通勤段省略，换乘/费用仍为全程口径",
		],
		parameters: transitParams,
		execute: async (_toolCallId, params, signal) => {
			try {
				const origin = assertCoord(params.origin, "origin");
				const destination = assertCoord(params.destination, "destination");
				const originCityCode = assertCityCode(params.origin_citycode, "origin_citycode");
				const destinationCityCode = assertCityCode(
					params.destination_citycode,
					"destination_citycode",
				);
				const strategy =
					params.strategy === undefined ? 0 : assertIntInRange(params.strategy, "strategy", 0, 8);
				if (strategy === 6) {
					throw new ToolInputError(
						"strategy=6 是高德「地铁图模式」，要求起终点都是地铁站 POI（originpoi/destinationpoi）",
						"本工具只接受坐标，不传 POI ID；请改用 0（推荐）、2（最少换乘）或 7（地铁优先）",
					);
				}
				const distance = assertDistinctPoints(origin, destination, "origin", "destination");

				const result = await queryTransit(
					resolveApi(api),
					{ origin, destination, originCityCode, destinationCityCode, strategy },
					signal,
				);

				const cityLabel = result.crossCity
					? `${originCityCode} → ${destinationCityCode}`
					: originCityCode;
				if (result.routes.length === 0) {
					return errorResult(
						[
							`未找到 ${cityLabel} 的公共交通方案（直线距离 ${formatDistance(distance)}）。`,
							"可尝试：把起终点移到附近的地铁站/火车站；确认 origin_citycode / destination_citycode 与坐标所在城市一致；跨城距离过远时高德可能没有公交方案。",
						].join("\n"),
						{
							crossCity: result.crossCity,
							originCityCode,
							destinationCityCode,
							strategy,
							strategyLabel: STRATEGY_LABELS[strategy],
							origin,
							destination,
						},
					);
				}

				const primary = result.routes[0];
				if (!primary) {
					return errorResult("公交方案解析为空。", {});
				}
				const alternatives = result.routes.slice(1, 3);
				// 跨城方案的对比口径为城际段（rail 分段之和，剔除两端市内通勤）；无法拆分（无 rail
				// 分段）时回退全程。换乘/费用仍为全程口径。
				const primaryIntercity = intercityDurationMin(primary);
				const compareMin = primaryIntercity ?? primary.durationMin;
				const onlyIntercity = intercityOnly(primary);
				// 只显示城际部分时明确告诉 LLM：市内通勤分段未列出，换乘/费用是全程口径。
				const intercityNote = onlyIntercity
					? [
							`口径：跨城方案只显示城际部分——duration_min 为铁路分段之和（已剔除两端城市市内通勤，全程 ${formatDuration(primary.durationMin)}），市内通勤分段未列出；换乘/费用仍为全程口径。`,
						]
					: [];
				const header = result.crossCity
					? `公交方案（跨城：${originCityCode} → ${destinationCityCode}）`
					: `公交方案（同城：${originCityCode}）`;
				const text = [
					header,
					`策略：${strategy} ${STRATEGY_LABELS[strategy] ?? ""}`,
					`主方案：${describeRouteBody(primary)}`,
					...describeSegments(primary, onlyIntercity),
					alternatives.length > 0 ? "备选方案：" : "备选方案：无",
					...alternatives.map((route, index) => describeRouteLine(route, index + 2)),
					...intercityNote,
					`排序提示：主方案 duration_min=${compareMin}、transfers=${primary.transfers}、fare_yuan=${primary.fareYuan === null ? "null" : primary.fareYuan}`,
				].join("\n");

				return textResult(text, {
					crossCity: result.crossCity,
					originCityCode,
					destinationCityCode,
					strategy,
					strategyLabel: STRATEGY_LABELS[strategy],
					origin,
					destination,
					distanceMeters: result.distanceMeters,
					taxiCostYuan: result.taxiCostYuan,
					leg: primary,
					/** 城际段时长（rail 分段之和）；无法拆分（无 rail 分段）为 null。 */
					intercityDurationMin: primaryIntercity,
					alternatives,
				});
			} catch (err) {
				return errorToResult(err);
			}
		},
	};
}
