/**
 * 跨城/同城公交路径规划（v5 transit/integrated）。
 *
 * 官方参数约束（路径规划 2.0）：
 * - city1 / city2 都是必填，且只接受 citycode（如 010/0571），不接受城市名或 adcode；
 * - city1 与 city2 相同代表同城，不同代表跨城；
 * - strategy 0~8，默认 0（推荐模式）；6 为地铁图模式，要求起终点都是地铁站 POI；
 * - AlternativeRoute 1~10，默认 5；本工具只要前几条用于对比，取 3。
 *
 * 高德的点对点约束在这里被固化：一次请求只有 origin / destination 两个坐标。
 * 批量候选必须由调用方循环调用。
 */
import type { Coord, LegSummary } from "../domain/types.ts";
import type { AmapHttpApi } from "./http.ts";
import { normalizeTransitResponse } from "./normalize.ts";
import { formatLngLat } from "./validate.ts";

/** 请求返回的方案条数（官方 AlternativeRoute 1~10）。 */
export const TRANSIT_ALTERNATIVE_ROUTES = 3;

export interface TransitQuery {
	origin: Coord;
	destination: Coord;
	/** 起点城市 citycode，例如北京 "010"。 */
	originCityCode: string;
	/** 终点城市 citycode；同城时与 originCityCode 相同。 */
	destinationCityCode: string;
	/** 0~8，官方换乘策略；6（地铁图模式）本工具不支持。 */
	strategy: number;
}

export interface TransitResult {
	routes: LegSummary[];
	distanceMeters: number | null;
	taxiCostYuan: number | null;
	crossCity: boolean;
}

export async function queryTransit(
	api: AmapHttpApi,
	query: TransitQuery,
	signal?: AbortSignal,
): Promise<TransitResult> {
	const crossCity = query.originCityCode !== query.destinationCityCode;
	const response = await api.get<Record<string, unknown>>(
		"/v5/direction/transit/integrated",
		{
			origin: formatLngLat(query.origin),
			destination: formatLngLat(query.destination),
			city1: query.originCityCode,
			// city2 是必填参数，同城也要传（官方示例 city1=010&city2=010）。
			city2: query.destinationCityCode,
			strategy: query.strategy,
			AlternativeRoute: TRANSIT_ALTERNATIVE_ROUTES,
			show_fields: "cost",
		},
		signal,
	);
	const normalized = normalizeTransitResponse(response);
	return { ...normalized, crossCity };
}
