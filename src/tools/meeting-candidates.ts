/**
 * meeting_candidates：生成候选会合点。
 *
 * 模式划分（跨城以 A/B 直线距离 >100km 计）：
 * - 近距离（≤100km）且未传 city/center：默认以 A/B 中点为圆心做周边检索（半径上限 50km），默认关键词「地铁站」。
 * - 跨城 + 未传 city/center：返回沿线候选城市事实清单（绕路比 ≤0.4、按 A→B 位置排序，
 *   不评分不排名；超过 20 个时均匀抽样，首尾必保、同段保留绕路比最小者），零次公交探测、
 *   零次 POI 检索；候选圈定权在模型。
 * - 多城 city（逗号分隔 2~6 个，不论 A/B 距离）：先解析各城火车站（取距市中心最近的一条，无则回退城中心），
 *   逐城探测「A/B→火车站」的公交主方案（strategy=0），返回全量对比表后即结束——不打分、不排序、
 *   不自动选城，本轮也不生成候选点；对比表为城市（城际）口径——双腿时长/时间差/最长单程均取
 *   rail 分段之和（已剔除端点与会合城市市内通勤，无法拆分时为全程），另附换乘/费用与绕路比/失衡度参考，
 *   高绕路城市照常探测、仅标警示。同时并行探测 A→B 城、B→A 城两条直达腿，作为「直达参考」事实行
 *   （同为城际口径，括号附全程）。
 *   选城判断权在调用方 LLM：选定后以单城 city（如 city=徐州市）重调本工具获取该城候选参考清单
 *   ——跨城结论精确到城市级，清单仅供确定碰头位置参考，不逐候选算腿（同城候选的城际段相同，
 *   逐候选 transit_leg / rank 无信息增量）。近距离（≤100km）中点模式仍输出候选并走逐候选算腿。
 *   center 与多城 city 互斥。探测失败时逐腿给出原因（保留高德 code/message），限流类失败引导稍后重试。
 * - 单城 city：点名即用，直接用该城中心做周边检索；center 则直接指定检索中心。
 * - a_citycode/b_citycode：显式指定 A/B 所在城市（geo_locate 返回的 citycode），覆盖
 *   「按最近城市中心推断」的归属判断（A/B 紧邻大城市边界时最近中心推断会误判归属）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fetchCities, nearestCity } from "../amap/district.ts";
import { AmapError } from "../amap/http.ts";
import type { AmapHttpApi } from "../amap/http.ts";
import { MAX_AROUND_RADIUS_METERS, searchAround } from "../amap/poi.ts";
import { queryTransit } from "../amap/transit.ts";
import {
	assertCity,
	assertCityCode,
	assertCoord,
	assertDistinctPoints,
	assertIntInRange,
	formatDuration,
	formatLngLat,
	haversineMeters,
	midpoint,
	round1,
} from "../amap/validate.ts";
import { corridorCities, findMatchingCity, hubFacts } from "../domain/hubs.ts";
import type { HubCity, HubProbe } from "../domain/hubs.ts";
import { intercityDurationMin } from "../domain/rank.ts";
import type { CityInfo, Coord, LegSummary } from "../domain/types.ts";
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

/** 超过这个直线距离，中点就不再是合理的会合区域。 */
const AUTO_HUB_MIN_DISTANCE_METERS = 100_000;
/** 多城 city 提名的城市数上限。 */
const MAX_NOMINATED_CITIES = 6;
/** 沿线城市清单的展示上限（超出截断并注明）。 */
const HUB_LIST_LIMIT = 20;
/** 对比表中绕路比超过该值的城市行尾加「绕路明显」警示（仅提示，不拦截）。 */
const DETOUR_WARN_RATIO = 0.4;

function formatProbeLeg(leg: LegSummary | null, label: "A" | "B", error?: string | null): string {
	if (!leg) return `${label}→C 查询失败（${error || "无可用方案"}）`;
	// 对比口径为城市（城际段）：只取 rail 分段之和，剔除端点与会合城市的市内通勤；
	// 无法拆分（无 rail 分段）时回退全程时长。
	const intercity = intercityDurationMin(leg);
	return `${label}→C ${formatDuration(intercity ?? leg.durationMin)}/${leg.transfers} 换乘/${formatFare(leg.fareYuan)}`;
}

/** 绕路比/失衡度参考标注；绕路比超阈值时行尾加「绕路明显」警示。 */
function formatGeometryRef(hub: HubCity): string {
	const detourNote = hub.detourRatio > DETOUR_WARN_RATIO ? " ⚠ 绕路明显" : "";
	return `绕路比 ${hub.detourRatio.toFixed(2)} / 失衡 ${hub.imbalance.toFixed(2)}${detourNote}`;
}

/** 对比表的一行：城市名（火车站名）：A→C … | B→C … | 时间差/最长单程 | 绕路比/失衡度；无站点时只显示城名。 */
function formatComparisonRow(entry: HubProbe): string {
	const stationLabel = entry.stationName ? `（${entry.stationName}）` : "";
	// 双腿齐全时附时间差（公平性）与最长单程（体验下限）两个推导事实，同为城际口径；缺腿则不附。
	let pairFacts = "";
	if (entry.legA && entry.legB) {
		const aMin = intercityDurationMin(entry.legA) ?? entry.legA.durationMin;
		const bMin = intercityDurationMin(entry.legB) ?? entry.legB.durationMin;
		const gap = Math.abs(aMin - bMin);
		const maxDuration = Math.max(aMin, bMin);
		pairFacts = ` | 时间差 ${formatDuration(Math.round(gap))} / 最长单程 ${formatDuration(Math.round(maxDuration))}`;
	}
	return `${entry.hub.name}${stationLabel}：${[
		formatProbeLeg(entry.legA, "A", entry.legAError),
		formatProbeLeg(entry.legB, "B", entry.legBError),
		formatGeometryRef(entry.hub),
	].join(" | ")}${pairFacts}`;
}

/** 直达腿探测结果：leg 为查询到的方案（失败为 null），error 保留失败原因，stationName 为到达点火车站名（回退城中心时为 null）。 */
interface DirectLegProbe {
	leg: LegSummary | null;
	error: string | null;
	stationName: string | null;
}

/**
 * 直达参考事实行：一方直接前往对方所在城市的方案；失败也如实列出。快慢优劣由调用方与对比表自行比较。
 * 端点方案只取城际段：全程时长含两端城市的市内通勤（尤其到达端进站那段取决于见面位置），
 * 会稀释城际对比——rail 分段之和为城际在途时间，全程附在括号里作参考；无法拆分时保留全程。
 */
function formatDirectLegLine(direction: "A→B" | "B→A", probe: DirectLegProbe, toCity: CityInfo): string {
	const traveler = direction === "A→B" ? "A" : "B";
	if (!probe.leg) {
		return `- ${traveler}→${toCity.name} 查询失败（${probe.error || "无可用方案"}）`;
	}
	const stationLabel = probe.stationName ? `（${probe.stationName}）` : "";
	const intercity = intercityDurationMin(probe.leg);
	const durationText =
		intercity !== null && intercity < probe.leg.durationMin
			? `城际 ${formatDuration(intercity)}（全程 ${formatDuration(probe.leg.durationMin)}）`
			: formatDuration(probe.leg.durationMin);
	return `- ${traveler}→${toCity.name}${stationLabel} ${durationText}/${formatFare(probe.leg.fareYuan)}`;
}

/** 判定中断错误：用户已取消（Ctrl+C）时直接上抛，不再折叠成失败腿、不再发后续请求。 */
function isAbortError(err: unknown): boolean {
	if (err instanceof AmapError && err.code === "ABORTED") return true;
	return err instanceof Error && err.name === "AbortError";
}

/** 探测腿结果：leg 为查询到的方案；查询失败时 leg 为 null、error 保留失败原因（高德 code/message）。 */
interface ProbeLegOutcome {
	leg: LegSummary | null;
	error: string | null;
}

/** 探测「出发地 → 会合城市到达点（火车站，无站回退城中心）」的公交主方案；失败返回原因不抛出（中断除外）。 */
async function probeHubLeg(
	client: AmapHttpApi,
	from: Coord,
	fromCity: CityInfo,
	hub: CityInfo,
	destination: Coord,
	signal?: AbortSignal,
): Promise<ProbeLegOutcome> {
	try {
		const result = await queryTransit(
			client,
			{
				origin: from,
				destination,
				originCityCode: fromCity.citycode,
				destinationCityCode: hub.citycode,
				strategy: 0,
			},
			signal,
		);
		return { leg: result.routes[0] ?? null, error: null };
	} catch (err) {
		if (isAbortError(err)) throw err;
		const message = err instanceof Error && err.message ? err.message : String(err);
		return { leg: null, error: message };
	}
}

/**
 * 解析提名城市的枢纽火车站：searchAround 取距市中心最近的第一条
 * （around 按距离升序，通常为主站）；调用失败或无结果返回 null，探测目的地回退城中心。
 * limit 取 13 使请求参数 offset 映射为 25，与选城后的最终候选检索（默认 limit=5 → offset=10）
 * 在参数层面稳定区分（站点检索只需第一条，多取无副作用）。
 */
async function resolveHubStation(
	client: AmapHttpApi,
	hub: CityInfo,
	signal?: AbortSignal,
): Promise<{ name: string; location: Coord } | null> {
	try {
		const hits = await searchAround(
			client,
			{
				center: hub.center,
				radiusMeters: MAX_AROUND_RADIUS_METERS,
				// 类型码 150200 = 火车站（150400 是长途汽车站），比关键词「火车站」更稳（不依赖名称含“火车站”字样）。
				types: "150200",
				city: hub.name,
				limit: 13,
			},
			signal,
		);
		const first = hits[0];
		return first ? { name: first.name, location: first.location } : null;
	} catch (err) {
		if (isAbortError(err)) throw err;
		return null;
	}
}

/** city 参数解析：按中英文逗号分割、trim、逐个校验、去重；上限 6 城。 */
function parseCityNames(raw: string): string[] {
	const parts = raw
		.split(/[，,]/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.map((part) => assertCity(part, "city"));
	const unique = [...new Set(parts)];
	if (unique.length > MAX_NOMINATED_CITIES) {
		throw new ToolInputError(
			`city 最多支持 ${MAX_NOMINATED_CITIES} 个城市，收到 ${unique.length} 个`,
			"请挑出最合适的 2~6 个枢纽城市，用逗号分隔传回",
		);
	}
	return unique;
}

/**
 * 端点城市解析：显式 citycode 优先（行政区划反查全量信息），否则按「最近城市中心」推断。
 * A/B 紧邻大城市边界时最近中心推断会误判归属（如燕郊会被归到北京而非廊坊），调用方可用
 * a_citycode/b_citycode 显式纠正；行政区划中查不到该 citycode 时用坐标构造精简城市信息兜底。
 */
function resolveEndpointCity(cities: CityInfo[], coord: Coord, citycode: string | null, label: string): CityInfo {
	if (citycode !== null) {
		const matches = cities.filter((city) => city.citycode === citycode);
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) {
			// 多城共用 citycode（如长株潭 0731）时按坐标取最近城市。
			const closest = nearestCity(matches, coord);
			if (closest) return closest;
		}
		// 兜底城市没有真实城名：显示用坐标代替（直达参考行/details.toCity 不把 citycode 当城名输出）。
		return { name: `坐标 ${formatLngLat(coord)}`, citycode, adcode: "", center: coord, level: "city" };
	}
	const inferred = nearestCity(cities, coord);
	if (!inferred) {
		throw new ToolInputError(
			`无法从行政区划数据推断 ${label} 所在城市`,
			`请先用 geo_locate 解析 ${label} 拿到 citycode，再通过 a_citycode/b_citycode 显式传入`,
		);
	}
	return inferred;
}

const candidateParams = Type.Object(
	{
		a: CoordSchema,
		b: CoordSchema,
		keywords: Type.Optional(
			Type.String({
				maxLength: 30,
				description: "检索关键词；默认近距离用「地铁站」、跨城探测选城后用「火车站」",
			}),
		),
		types: Type.Optional(
			Type.String({
				description: "高德 POI 类型码，多个用英文竖线 | 分隔（官方规则），例如 150500（地铁站）；与 keywords 至少给一个",
			}),
		),
		city: Type.Optional(
			Type.String({
				description:
					"希望会合的城市：单个城市直接使用（点名即用）；逗号分隔 2~6 个城市（中英文逗号均可）则逐城探测真实公交方案并返回全量对比表（不打分不排序不选城，需再以单城 city 重调获取候选参考清单，不论 A/B 距离）；多城 city 与 center 互斥",
			}),
		),
		center: Type.Optional(CoordSchema),
		a_citycode: Type.Optional(
			Type.String({
				description:
					"A 所在城市的 citycode（3~4 位，如 010）；提供时覆盖「按最近城市中心推断」的出发城市归属（A 紧邻大城市边界时建议传）",
			}),
		),
		b_citycode: Type.Optional(
			Type.String({
				description:
					"B 所在城市的 citycode（3~4 位，如 021）；提供时覆盖「按最近城市中心推断」的出发城市归属（B 紧邻大城市边界时建议传）",
			}),
		),
		radius_m: Type.Optional(
			Type.Integer({
				minimum: 200,
				maximum: 50000,
				description: "检索半径（米），默认按 A/B 距离自动取一半（上限 50km）",
			}),
		),
		limit: Type.Optional(
			Type.Integer({ minimum: 1, maximum: 6, description: "候选数量，默认 5" }),
		),
	},
	{ additionalProperties: false },
);

export function createMeetingCandidatesTool(api?: AmapHttpApi): ToolDefinition<typeof candidateParams> {
	return {
		name: "meeting_candidates",
		label: "Meeting Candidates",
		description:
			"生成候选会合点（POI），返回名称、城市、citycode、区县、坐标及到 A/B 的直线距离。A/B 超过 100km 且未传 city/center 时返回沿线候选城市事实清单（绕路比 ≤0.4，按 A→B 位置排序，超上限均匀抽样）；用 city 逗号分隔传回 2~6 个城市（不论 A/B 距离）则逐城探测 A/B→各城火车站的公交主方案，返回全量对比表（不打分不排序不选城，本轮不生成候选点），选定城市后再以单城 city 重调获取候选参考清单（跨城结论精确到城市级，不逐候选算腿），多城 city 与 center 互斥；单城 city 点名即用，center 直接指定检索中心。可选 a_citycode/b_citycode 显式指定 A/B 所在城市（覆盖按坐标最近城市的推断）。",
		promptSnippet:
			"meeting_candidates: A/B 坐标 → 跨城先不传 city 拿沿线城市清单 → 多城 city 回传探测拿对比表 → 结合用户偏好选城后以单城 city 重调 → 候选参考清单（结论到城市级，不逐候选算腿）",
		promptGuidelines: [
			"跨城（直线距离 >100km）两段式：第一次不传 city/center 调用，拿到沿线候选城市事实清单（含距A/距B、绕路比、失衡度，按 A→B 位置排序；超过 20 个时均匀抽样，同段优先保留绕路比更小、更贴近主干走廊的城市）；绕路比/失衡度仅作合理性参考，圈定权在你；绕路比未考虑铁路网走向，重要枢纽即使偏线也值得圈定",
			"从清单中挑选或补充你地理知识中的枢纽城市（2~6 个，可含清单外城市），用 city 逗号分隔（中英文逗号均可）重调本工具：逐城探测 A/B→各城火车站（找不到火车站的城市回退市中心）的真实公交主方案，返回全量对比表（双腿城际时长/换乘/费用 + 时间差/最长单程 + 绕路比/失衡度参考，时长均为城际段、已剔除端点与市内通勤）与 A/B 直达对方城市的「直达参考」事实行（同为城际口径）；本轮不生成候选点",
			"对比表不打分不排序、不自动选城：会合城市由你结合用户偏好判断（如「同时到达」看时间差、「时间优先」看最长单程、「少换乘」「省钱」看对应列），选定后以单城 city（如 city=徐州市）重调本工具获取该城候选参考清单——跨城结论精确到城市级，清单仅供确定碰头位置参考，无需逐候选调用 transit_leg 或 rank_meeting_points",
			"「直达参考」行是一方直接前往对方所在城市的方案事实（时长为城际段，已剔除两端城市市内通勤，括号内附全程）：若综合对比后直达更快更省（尤其用户在意总耗时），可优先建议「直接前往对方城市」，无需强设中间会合点",
			"用户明确点名单一会合城市时直接传 city（如「徐州市」），点名即用不探测；想精确控制区域就传 center",
			"返回的 citycode（如 010）要原样用于 transit_leg 的 destination_citycode；若某个候选没给 citycode，先用 geo_locate 确认城市再规划",
			"A/B 位于大城市边界附近时，「按最近城市中心推断归属」可能出错；若 geo_locate 已返回 A/B 的 citycode，可传 a_citycode/b_citycode 显式指定所在城市",
			"默认关键词：近距离「地铁站」、跨城「火车站」。keywords / types 仅作用于候选会合点检索（多城探测固定「A/B→各城火车站」口径，不使用）；types 多个类型码用英文竖线 | 分隔",
		],
		parameters: candidateParams,
		execute: async (_toolCallId, params, signal) => {
			try {
				const a = assertCoord(params.a, "a");
				const b = assertCoord(params.b, "b");
				const distanceAB = assertDistinctPoints(a, b, "a", "b");

				let keywords = params.keywords?.trim() ?? "";
				const types = params.types?.trim() ?? "";
				if (keywords.length > 30) throw new ToolInputError("keywords 超过 30 个字符");
				if (types && !/^\d{6}(\|\d{6})*$/.test(types)) {
					throw new ToolInputError(
						"types 必须是高德 POI 类型码（6 位数字，多个用英文竖线 | 分隔）",
						"官方规则是 150500|150700 这种竖线分隔；例如地铁站用 150500；不确定就改用 keywords",
					);
				}
				const parsedCityNames = params.city === undefined ? null : parseCityNames(params.city);
				const cityNames = parsedCityNames !== null && parsedCityNames.length > 0 ? parsedCityNames : null;
				const aCityCode =
					params.a_citycode === undefined ? null : assertCityCode(params.a_citycode, "a_citycode");
				const bCityCode =
					params.b_citycode === undefined ? null : assertCityCode(params.b_citycode, "b_citycode");

				let center = params.center === undefined ? null : assertCoord(params.center, "center");
				let city: string | undefined = cityNames !== null && cityNames.length === 1 ? cityNames[0] : undefined;
				let autoHub: HubCity | null = null;
				const unmatchedCities: string[] = [];

				const multiCity = cityNames !== null && cityNames.length >= 2;
				if (multiCity && center !== null) {
					throw new ToolInputError(
						"center 与多城 city 互斥：多城 city 走逐城探测对比，检索中心由选定的会合城市决定",
						"要么只传多城 city（推荐），要么只传 center（或单城 city + center）精确控制检索区域",
					);
				}
				// 多城提名不论 A/B 距离都进入探测对比（此前近距离时会被静默丢弃、退回中点模式）。
				const needHub = multiCity || (center === null && distanceAB > AUTO_HUB_MIN_DISTANCE_METERS);
				if (needHub) {
					const client = resolveApi(api);
					const cities = await fetchCities(client, signal);

					if (cityNames === null) {
						// 沿线城市事实清单：几何仅判合理性，圈定交给模型；零探测、零 POI 检索。
						const { hubs, total, sampled } = corridorCities(cities, a, b, { limit: HUB_LIST_LIMIT });
						if (hubs.length === 0) {
							throw new ToolInputError(
								`A/B 相距 ${formatDistance(distanceAB)}，但沿线 40% 绕路范围内没有可用城市`,
								"可用 city 显式指定会合城市（支持逗号分隔 2~6 个），或传 center 指定会合区域坐标",
							);
						}
						const lines = hubs.map((hub) =>
							[
								`[${hub.citycode}] ${hub.name}`,
								`中心 ${formatLngLat(hub.center)}`,
								`距A ${formatDistance(hub.distanceToA)} / 距B ${formatDistance(hub.distanceToB)}`,
								`绕路比 ${hub.detourRatio.toFixed(2)} / 失衡 ${hub.imbalance.toFixed(2)}`,
							].join(" | "),
						);
						const text = [
							`A→B 沿线候选城市（绕路比 ≤0.4，按 A→B 位置排序，共 ${hubs.length} 个）`,
							...lines,
							sampled
								? `注意：沿线候选城市共 ${total} 个，超过展示上限已均匀抽样为 ${hubs.length} 个（同段内优先保留绕路比更小、更贴近主干走廊的城市）。`
								: "",
							"请从中挑选或补充你知识中的枢纽城市（2~6 个），用 city 参数逗号分隔传回，本工具将逐城探测 A/B→各城火车站（找不到火车站的城市回退市中心）的真实公交主方案并返回全量对比表（不打分不排序，选城权在你）；选定后以单城 city 重调本工具获取候选参考清单（跨城结论精确到城市级）。绕路比/失衡度仅作合理性参考；绕路比只反映直线偏离、未考虑铁路网走向，绕路偏大但铁路地位重要的枢纽城市同样值得圈定。",
						]
							.filter((part) => part.length > 0)
							.join("\n");
						return textResult(text, {
							distanceAB: round1(distanceAB),
							hubs,
							total,
							sampled,
						});
					}

					// 提名城市反查：全量行政区划，不限绕路比（模型提名不受几何过滤）；
					// 按 adcode 去重（兼容长株潭等共用 citycode 的不同城市，同时避免「徐州,徐州市」别名重复探测）。
					const matchedCities: CityInfo[] = [];
					const matchedKeys = new Set<string>();
					for (const wanted of cityNames) {
						const found = findMatchingCity(cities, wanted);
						if (!found) {
							unmatchedCities.push(wanted);
							continue;
						}
						const dedupeKey = found.adcode || `${found.citycode}:${found.name}`;
						if (matchedKeys.has(dedupeKey)) continue;
						matchedKeys.add(dedupeKey);
						matchedCities.push(found);
					}
					if (matchedCities.length === 0) {
						throw new ToolInputError(
							`行政区划数据中找不到城市「${unmatchedCities.join("、")}」`,
							"可改用 citycode（如 0516）或 6 位 adcode；也可以直接传 center 坐标",
						);
					}

					if (matchedCities.length === 1) {
						// 仅剩 1 城有效（含单城点名）：显式单城语义，点名即用，不探测。
						const matched = matchedCities[0];
						if (!matched) throw new ToolInputError("城市反查结果为空");
						autoHub = hubFacts(matched, a, b);
						center = matched.center;
						city = matched.name;
					} else {
						// 多城探测：每城 1 次站点检索 + 2 次 /v5（strategy=0），单腿失败记录原因不抛出（中断除外）。
						// 探测目的地用该城火车站（无站回退城中心）；各城的站点检索与探测腿跨城并行。
						// 同时并行探测两条直达腿（A→B 城、B→A 城，共 2 次站点检索 + 2 次 /v5），
						// 作为「直达参考」事实行随对比表一起返回（是否更优由调用方判断）。
						// 端点城市：显式 a_citycode/b_citycode 优先，否则按最近城市中心推断。
						const aCity = resolveEndpointCity(cities, a, aCityCode, "A");
						const bCity = resolveEndpointCity(cities, b, bCityCode, "B");
						const sameEndpointCity = aCity.citycode === bCity.citycode;
						// 直达腿：目的地 = 对方城市火车站（无站回退城中心），失败返回 null 不抛出。
						const probeDirectLeg = async (
							from: Coord,
							fromCity: CityInfo,
							toCity: CityInfo,
						): Promise<DirectLegProbe> => {
							const station = await resolveHubStation(client, toCity, signal);
							const destination = station?.location ?? toCity.center;
							const outcome = await probeHubLeg(client, from, fromCity, toCity, destination, signal);
							return { leg: outcome.leg, error: outcome.error, stationName: station?.name ?? null };
						};
						const [probes, directProbes] = await Promise.all([
							Promise.all(
								matchedCities.map(async (hubCity) => {
									const station = await resolveHubStation(client, hubCity, signal);
									const destination = station?.location ?? hubCity.center;
									const [legA, legB] = await Promise.all([
										probeHubLeg(client, a, aCity, hubCity, destination, signal),
										probeHubLeg(client, b, bCity, hubCity, destination, signal),
									]);
									return {
										hub: hubFacts(hubCity, a, b),
										legA: legA.leg,
										legB: legB.leg,
										legAError: legA.error,
										legBError: legB.error,
										stationName: station?.name ?? null,
									};
								}),
							),
							// A/B 端点同城时跳过直达探测（同城本就无需会合点规划）。
							sameEndpointCity
								? Promise.resolve(null)
								: Promise.all([probeDirectLeg(a, aCity, bCity), probeDirectLeg(b, bCity, aCity)]),
						]);
						const directAB = directProbes?.[0] ?? null;
						const directBA = directProbes?.[1] ?? null;
						// 多城探测只做事实对比：全量城市行（含失败行）按提名顺序列出，不打分、不排序、
						// 不自动选城，本轮也不生成候选点——选城判断权在调用方 LLM，选定后以单城 city 重调。
						const scorable = probes.filter((probe) => probe.legA && probe.legB);
						const directLines =
							directAB || directBA
								? [
										"直达参考（一方直接前往对方所在城市，不经会合城市；时长为城际段、已剔除端点城市市内通勤，快慢请与上表对比）：",
										directAB ? formatDirectLegLine("A→B", directAB, bCity) : "",
										directBA ? formatDirectLegLine("B→A", directBA, aCity) : "",
									].filter((part) => part.length > 0)
								: [];
						if (scorable.length === 0) {
							// 全部提名城市的方案查询失败：列出每城每腿的失败原因，不做几何回退；
							// 失败原因是限流/超限时引导「稍后重试」——改提名城市解决不了调用频率问题。
							const rateLimited = probes.some((probe) =>
								[probe.legAError, probe.legBError].some(
									(reason) => typeof reason === "string" && /限流|超限/.test(reason),
								),
							);
							return errorResult(
								[
									"所有提名城市的公交方案查询均失败，无法生成对比表：",
									...probes.map(
										(probe) =>
											`${probe.hub.name}：${formatProbeLeg(probe.legA, "A", probe.legAError)} / ${formatProbeLeg(probe.legB, "B", probe.legBError)}`,
									),
									...directLines,
									rateLimited
										? "失败原因包含「限流/超限」，属于调用频率问题：请稍后用相同 city 重试即可，不必改提名城市。"
										: "请改提名其他沿线枢纽城市（city 逗号分隔 2~6 个）重试，或传 center 指定会合区域坐标。",
								]
									.filter((part) => part.length > 0)
									.join("\n"),
								{
									unmatchedCities,
									attempts: probes.map((probe) => ({
										name: probe.hub.name,
										citycode: probe.hub.citycode,
										legA: probe.legA,
										legB: probe.legB,
										legAError: probe.legAError ?? null,
										legBError: probe.legBError ?? null,
									})),
								},
							);
						}
						const text = [
							"会合城市探测（A/B→各城火车站主方案，strategy=0；未解析到火车站的城市回退市中心；时长为城际段，已剔除端点与会合城市的市内通勤，无法拆分时为全程）：",
							// keywords/types 只作用于候选检索；探测固定「A/B→各城火车站」口径，传了不能静默忽略。
							...(keywords.length > 0 || types.length > 0
								? [
										"注意：多城探测固定按「A/B→各城火车站主方案」口径对比，keywords/types 不参与探测（仅选定城市后的候选检索使用），本次传入已被忽略。",
									]
								: []),
							...probes.map(formatComparisonRow),
							...directLines,
							"工具不打分、不排序、不自动选城：请结合用户偏好（如「同时到达」看时间差、「时间优先」看最长单程、少换乘/省钱看对应列）选定会合城市；绕路比/失衡度仅作合理性参考。",
							"选定后请以单城 city 重调本工具（如 city=徐州市），即可获得该城的候选会合点参考清单（跨城结论精确到城市级）。",
						].join("\n");
						return textResult(text, {
							unmatchedCities,
							probes: probes.map((probe) => ({
								name: probe.hub.name,
								citycode: probe.hub.citycode,
								stationName: probe.stationName,
								legA: probe.legA,
								legB: probe.legB,
								/** 城际段时长（rail 分段之和）；无法拆分（无 rail 分段）为 null。 */
								legAIntercityMin: probe.legA ? intercityDurationMin(probe.legA) : null,
								legBIntercityMin: probe.legB ? intercityDurationMin(probe.legB) : null,
								legAError: probe.legAError ?? null,
								legBError: probe.legBError ?? null,
								detourRatio: probe.hub.detourRatio,
								imbalance: probe.hub.imbalance,
							})),
							directLegs: {
								aToB: directAB
									? {
											toCity: bCity.name,
											citycode: bCity.citycode,
											stationName: directAB.stationName,
											leg: directAB.leg,
											/** 城际段时长（rail 分段之和）；无法拆分（无 rail 分段）为 null。 */
											intercityDurationMin: directAB.leg ? intercityDurationMin(directAB.leg) : null,
											error: directAB.error,
										}
									: null,
								bToA: directBA
									? {
											toCity: aCity.name,
											citycode: aCity.citycode,
											stationName: directBA.stationName,
											leg: directBA.leg,
											intercityDurationMin: directBA.leg ? intercityDurationMin(directBA.leg) : null,
											error: directBA.error,
										}
									: null,
							},
						});
					}
				}

				if (!center) center = midpoint(a, b);
				// 默认关键词在检索中心确定后统一给出：跨城（>100km）的到达点是枢纽站用「火车站」，
				// 近距离会合用「地铁站」；显式传 keywords/types 时不覆盖。
				if (!keywords && !types) {
					keywords = distanceAB > AUTO_HUB_MIN_DISTANCE_METERS ? "火车站" : "地铁站";
				}

				const limit = params.limit === undefined ? 5 : assertIntInRange(params.limit, "limit", 1, 6);
				const radiusMeters =
					params.radius_m === undefined
						? Math.min(MAX_AROUND_RADIUS_METERS, Math.max(1500, Math.ceil(distanceAB / 2)))
						: assertIntInRange(params.radius_m, "radius_m", 200, MAX_AROUND_RADIUS_METERS);

				const distanceToA = haversineMeters(center, a);
				const distanceToB = haversineMeters(center, b);
				const coverageWarnings: string[] = [];
				if (!autoHub) {
					if (distanceToA > radiusMeters) {
						coverageWarnings.push(`检索圆未覆盖 A（A 距中心 ${formatDistance(distanceToA)}）`);
					}
					if (distanceToB > radiusMeters) {
						coverageWarnings.push(`检索圆未覆盖 B（B 距中心 ${formatDistance(distanceToB)}）`);
					}
				}

				const pois = await searchAround(
					resolveApi(api),
					{
						center,
						radiusMeters,
						keywords: keywords || undefined,
						types: types || undefined,
						city,
						limit,
					},
					signal,
				);

				const seen = new Set<string>();
				const picked: Array<{
					id: string;
					name: string;
					address: string;
					city: string;
					citycode: string;
					district: string;
					adcode: string;
					type: string;
					location: { lng: number; lat: number };
					distanceToA: number;
					distanceToB: number;
					poiId: string;
				}> = [];
				for (const poi of pois) {
					if (seen.has(poi.id)) continue;
					seen.add(poi.id);
					picked.push({
						id: `C${picked.length + 1}`,
						name: poi.name,
						address: poi.address,
						city: poi.city,
						citycode: poi.citycode,
						district: poi.district,
						adcode: poi.adcode,
						type: poi.type,
						location: poi.location,
						distanceToA: round1(haversineMeters(poi.location, a)),
						distanceToB: round1(haversineMeters(poi.location, b)),
						poiId: poi.id,
					});
					if (picked.length >= limit) break;
				}

				if (picked.length === 0) {
					return errorResult(
						[
							`检索中心 ${formatLngLat(center)} 半径 ${radiusMeters} 米内没有找到「${keywords || types}」类地点。`,
							"可尝试：扩大 radius_m、换 keywords（如「地铁站」「火车站」「商场」）、或把 city/center 换到更靠近双方的枢纽。",
						].join("\n"),
						{
							center,
							radiusMeters,
							keywords,
							types,
							city: city ?? null,
							autoCity: autoHub,
						},
					);
				}

				const lines = picked.map((candidate) => {
					const area = [candidate.city, candidate.district].filter((part) => part.length > 0).join(" ");
					return [
						`[${candidate.id}] ${candidate.name}${area ? `（${area}）` : ""}`,
						candidate.address ? `地址：${candidate.address}` : "",
						`距A ${formatDistance(candidate.distanceToA)} / 距B ${formatDistance(candidate.distanceToB)}`,
						`坐标：${formatLngLat(candidate.location)}`,
						`citycode：${candidate.citycode || "未知（先 geo_locate 确认城市）"}`,
					]
						.filter((part) => part.length > 0)
						.join(" | ");
				});

				const headerLines = [
					`候选会合点（${picked.length} 个）`,
					autoHub ? `会合城市：${autoHub.name}（citycode ${autoHub.citycode}）` : "",
				];
				if (unmatchedCities.length > 0) {
					headerLines.push(`注意：城市「${unmatchedCities.join("、")}」在行政区划数据中找不到，已跳过`);
				}
				headerLines.push(
					`检索中心：${formatLngLat(center)} | 半径：${radiusMeters} 米 | A/B 相距：${formatDistance(distanceAB)}`,
				);
				const text = [
					...headerLines,
					coverageWarnings.length > 0 ? `注意：${coverageWarnings.join("；")}` : "",
					...lines,
					// 跨城（>100km）结论精确到城市级：同城候选的城际段相同，逐候选算腿无信息增量，
					// 清单只作碰头位置参考；近距离（≤100km）没有城际段，会合点本身就是交付物，
					// 仍走逐候选 transit_leg + rank。
					distanceAB > AUTO_HUB_MIN_DISTANCE_METERS
						? "参考清单：跨城结论精确到城市级——会合城市由对比表事实选定即可，以上候选仅供确定碰头位置参考，无需逐候选调用 transit_leg 或 rank_meeting_points。"
						: "下一步：对每个候选分别调用 transit_leg 两次（A→C、B→C），destination_citycode 用上面「citycode」；跨城方案只显示城际部分（时长为铁路分段之和、方案要点只列铁路分段，已剔除两端市内通勤），换乘/费用仍为全程口径。",
				]
					.filter((part) => part.length > 0)
					.join("\n");

				return textResult(text, {
					search: {
						center,
						radiusMeters,
						keywords: keywords || null,
						types: types || null,
						city: city ?? null,
						distanceAB: round1(distanceAB),
						coverageWarnings,
					},
					unmatchedCities,
					autoCity: autoHub,
					candidates: picked,
				});
			} catch (err) {
				return errorToResult(err);
			}
		},
	};
}
