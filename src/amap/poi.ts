/**
 * 周边 POI 检索（v3 place/around）：用于生成候选会合点。
 *
 * 高德周边检索半径上限 50km，因此跨城场景必须由调用方显式指定检索中心。
 */
import type { Coord, PoiHit } from "../domain/types.ts";
import type { AmapHttpApi } from "./http.ts";
import { asArray, asRecord, firstString, parseLocation, toNumber } from "./normalize.ts";
import { formatLngLat } from "./validate.ts";

export const MAX_AROUND_RADIUS_METERS = 50_000;
export const MAX_AROUND_PAGE_SIZE = 25;

export interface AroundQuery {
	center: Coord;
	radiusMeters: number;
	keywords?: string;
	/** 多个类型码用英文竖线 "|" 分隔（官方规则，不是逗号）。 */
	types?: string;
	/** 限定城市：城市中文 / 中文全拼 / citycode / adcode。 */
	city?: string;
	/** 最终保留数量（1~6）；请求时多取一些用于去重。 */
	limit: number;
}

export async function searchAround(
	api: AmapHttpApi,
	query: AroundQuery,
	signal?: AbortSignal,
): Promise<PoiHit[]> {
	const response = await api.get<Record<string, unknown>>(
		"/v3/place/around",
		{
			location: formatLngLat(query.center),
			radius: Math.min(MAX_AROUND_RADIUS_METERS, Math.round(query.radiusMeters)),
			keywords: query.keywords,
			types: query.types,
			city: query.city,
			sortrule: "distance",
			offset: Math.min(MAX_AROUND_PAGE_SIZE, Math.max(query.limit * 2, 10)),
			page: 1,
			// citycode / adcode 只在 extensions=all 时返回，而 v5 公交必须用 citycode。
			extensions: "all",
		},
		signal,
	);

	const hits: PoiHit[] = [];
	for (const raw of asArray(response.pois)) {
		const item = asRecord(raw);
		if (!item) continue;
		const location = parseLocation(item.location);
		const name = firstString(item.name);
		if (!location || !name) continue;
		hits.push({
			id: firstString(item.id) || `${location.lng},${location.lat}`,
			name,
			address: firstString(item.address),
			city: firstString(item.cityname),
			citycode: firstString(item.citycode),
			district: firstString(item.adname),
			adcode: firstString(item.adcode),
			type: firstString(item.type),
			location,
			distanceMeters: toNumber(item.distance),
		});
	}
	return hits;
}
