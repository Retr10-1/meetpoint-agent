/**
 * 跨城会合城市候选（纯函数，无网络）。
 *
 * 职责边界：几何数据（绕路比/失衡度）只用来判断「是否合理」，不生成、不排名候选城市；
 * 城市探测结果只产出事实结构（HubProbe），不打分、不排序——选城判断权在调用方 LLM
 * （tools/meeting-candidates.ts 负责构建对比表并交由模型结合用户偏好选城）。
 * - corridorCities —— 沿线城市事实清单：过滤绕路比超阈值的城市、排除 A/B 端点附近
 *   的城市，按 A→B 投影位置（地理顺序）返回事实字段；超过 limit 时均匀抽样
 *   （首尾必保，同段保留绕路比最小者），无评分、无排名语义。
 * - matchesCity —— 城市参数匹配（后缀剥离 + 前缀匹配）。
 * - HubProbe —— 多城探测的每城事实结构：双腿方案 + 到达站名 + 逐腿失败原因。
 */
import type { CityInfo, Coord, LegSummary } from "./types.ts";
import { haversineMeters } from "../amap/validate.ts";

/** 会合城市的事实字段（无评分语义）。 */
export interface HubCity {
	name: string;
	citycode: string;
	adcode: string;
	center: Coord;
	distanceToA: number;
	distanceToB: number;
	detourRatio: number;
	imbalance: number;
}

export interface CorridorOptions {
	/** 清单上限；超过时均匀抽样（首尾必保），默认 20。 */
	limit?: number;
	/** 允许的最大绕路比例，默认 0.4（40%）。 */
	maxDetourRatio?: number;
}

/** corridorCities 的返回：hubs 为抽样后清单，total 为过滤后总数，sampled 标记是否发生过抽样。 */
export interface CorridorResult {
	hubs: HubCity[];
	total: number;
	sampled: boolean;
}

const DEFAULT_CORRIDOR_LIMIT = 20;
const DEFAULT_MAX_DETOUR = 0.4;
/** 距 A 或 B 中心 50km 以内的城市不算会合枢纽（端点城市本身排除）。 */
const ENDPOINT_EXCLUSION_METERS = 50_000;

function factsOf(city: CityInfo, a: Coord, b: Coord, dAB: number): HubCity {
	const distanceToA = haversineMeters(a, city.center);
	const distanceToB = haversineMeters(b, city.center);
	const detourRatio = dAB <= 0 ? Number.POSITIVE_INFINITY : (distanceToA + distanceToB - dAB) / dAB;
	const imbalance = Math.abs(distanceToA - distanceToB) / Math.max(distanceToA, distanceToB, 1);
	return {
		name: city.name,
		citycode: city.citycode,
		adcode: city.adcode,
		center: city.center,
		distanceToA,
		distanceToB,
		detourRatio,
		imbalance,
	};
}

/** 由城市中心坐标计算相对 A/B 的距离事实（绕路比/失衡度），供单城反查与探测使用。 */
export function hubFacts(city: CityInfo, a: Coord, b: Coord): HubCity {
	return factsOf(city, a, b, haversineMeters(a, b));
}

/** 内部中间结构：HubCity 附加 A→B 投影位置 t（0 = A 端，1 = B 端）。 */
type CorridorCity = HubCity & { t: number };

function stripProjection(entry: CorridorCity): HubCity {
	const { t: _projection, ...hub } = entry;
	return hub;
}

/**
 * 截断时的均匀抽样：首城与末城必保，中间城市按投影 t 均分为 limit-2 个连续桶，
 * 每桶保留绕路比最小者（绕路更小 = 更贴近主干走廊 = 交通更方便的合理性代理）。
 * 这只是截断时的信息压缩，不产生推荐排名语义。仅限 limit ≥ 3 且已确认超限时调用。
 */
function sampleCorridor(corridor: CorridorCity[], limit: number): HubCity[] {
	const middle = corridor.slice(1, corridor.length - 1);
	const bucketCount = limit - 2;
	const picked: HubCity[] = [stripProjection(corridor[0]!)];
	for (let bucket = 0; bucket < bucketCount; bucket++) {
		const start = Math.floor((bucket * middle.length) / bucketCount);
		const end = Math.floor(((bucket + 1) * middle.length) / bucketCount);
		let best: CorridorCity | null = null;
		for (let index = start; index < end; index++) {
			const city = middle[index];
			if (city && (best === null || city.detourRatio < best.detourRatio)) best = city;
		}
		if (best) picked.push(stripProjection(best));
	}
	picked.push(stripProjection(corridor[corridor.length - 1]!));
	return picked;
}

/**
 * 沿线城市事实清单：绕路比 ≤ maxDetourRatio、距 A/B 中心 50km 以上的城市，
 * 按 A→B 投影位置 t = ((P−A)·(B−A)) / |B−A|²（0 = A 端，1 = B 端）升序排列。
 * 超过 limit 时均匀抽样：首城与末城必保，中间按 t 均分为 limit-2 个桶、每桶保留
 * 绕路比最小者（更贴近主干走廊）；只输出事实字段，不评分、不排名。
 */
export function corridorCities(
	cities: CityInfo[],
	a: Coord,
	b: Coord,
	options: CorridorOptions = {},
): CorridorResult {
	const dAB = haversineMeters(a, b);
	if (dAB <= 0) return { hubs: [], total: 0, sampled: false };
	const limit = options.limit ?? DEFAULT_CORRIDOR_LIMIT;
	const maxDetour = options.maxDetourRatio ?? DEFAULT_MAX_DETOUR;

	const cosLat = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
	const abLng = (b.lng - a.lng) * cosLat;
	const abLat = b.lat - a.lat;
	const abLengthSq = abLng * abLng + abLat * abLat;

	const seen = new Set<string>();
	const corridor: CorridorCity[] = [];
	for (const city of cities) {
		if (!city.citycode) continue;
		// 国内存在多城共用区号（如长株潭 0731、沈抚本铁 024、海南 0898），必须按 adcode 去重。
		const dedupeKey = city.adcode || `${city.citycode}:${city.name}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		const hub = factsOf(city, a, b, dAB);
		if (hub.detourRatio > maxDetour) continue;
		if (hub.distanceToA <= ENDPOINT_EXCLUSION_METERS || hub.distanceToB <= ENDPOINT_EXCLUSION_METERS) {
			continue;
		}
		const t =
			abLengthSq <= 0
				? 0
				: ((city.center.lng - a.lng) * cosLat * abLng + (city.center.lat - a.lat) * abLat) / abLengthSq;
		corridor.push({ ...hub, t });
	}

	corridor.sort((x, y) => x.t - y.t || x.adcode.localeCompare(y.adcode) || x.citycode.localeCompare(y.citycode));
	if (corridor.length <= limit) {
		return { hubs: corridor.map(stripProjection), total: corridor.length, sampled: false };
	}
	if (limit <= 1) {
		return {
			hubs: corridor.slice(0, Math.max(0, limit)).map(stripProjection),
			total: corridor.length,
			sampled: true,
		};
	}
	if (limit === 2) {
		return {
			hubs: [corridor[0]!, corridor[corridor.length - 1]!].map(stripProjection),
			total: corridor.length,
			sampled: true,
		};
	}
	return { hubs: sampleCorridor(corridor, limit), total: corridor.length, sampled: true };
}

/** 行政区划后缀（匹配时剥一层；长后缀在前避免「自治区」截断「特别行政区」类误剥）。 */
const ADMIN_SUFFIXES = ["特别行政区", "自治区", "自治州", "地区", "盟", "市"] as const;

function stripAdminSuffix(name: string): string {
	for (const suffix of ADMIN_SUFFIXES) {
		if (name.endsWith(suffix) && name.length > suffix.length) return name.slice(0, -suffix.length);
	}
	return name;
}

/**
 * 城市参数匹配：支持 citycode / adcode / 中文名，名字做后缀剥离 + 前缀匹配，
 * 使「恩施」「延边」「香港」等无「市」尾或带自治州全称的城市都能命中：
 * 「恩施」→ 剥「自治州」后的「恩施土家族苗」前缀；「恩施州」→ 再剥「州」后匹配。
 */
export function matchesCity(
	city: { name: string; citycode: string; adcode: string },
	wanted: string,
): boolean {
	if (city.citycode === wanted || city.adcode === wanted) return true;
	const target = stripAdminSuffix(wanted);
	if (!target) return false;
	const name = stripAdminSuffix(city.name);
	if (name === target) return true;
	if (target.length >= 2 && name.startsWith(target)) return true;
	// 「州」尾且 ≥3 字的目标（如「恩施州」）再剥「州」后匹配；2 字的「宿州」不剥，
	// 避免剥成「宿」误配「宿迁」。
	if (target.length >= 3 && target.endsWith("州")) {
		const base = target.slice(0, -1);
		if (name === base || (base.length >= 2 && name.startsWith(base))) return true;
	}
	return false;
}

/** 城市列表反查：优先精确匹配（citycode / adcode / 剥后缀后全名相等），未命中再走前缀兜底。 */
export function findMatchingCity<T extends { name: string; citycode: string; adcode: string }>(
	cities: T[],
	wanted: string,
): T | undefined {
	const target = stripAdminSuffix(wanted);
	const exact = cities.find(
		(city) =>
			city.citycode === wanted ||
			city.adcode === wanted ||
			(target.length > 0 && stripAdminSuffix(city.name) === target),
	);
	return exact ?? cities.find((city) => matchesCity(city, wanted));
}

/** 一个预筛城市的真实方案探测结果：任一条腿查询失败即为 null；stationName 为到达点火车站名（回退城中心时为 null）。 */
export interface HubProbe {
	hub: HubCity;
	legA: LegSummary | null;
	legB: LegSummary | null;
	/** 腿查询失败的原因（保留高德 code/message）；成功时为 null。 */
	legAError?: string | null;
	legBError?: string | null;
	stationName: string | null;
}

