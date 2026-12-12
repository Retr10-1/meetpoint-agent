/**
 * 行政区划查询（v3 /v3/config/district）：一次性取回全国城市节点及中心坐标。
 *
 * 用途：跨城会合时自动挑选「候选会合城市」——高德公交只支持点对点查询，
 * 没有「沿线城市推荐」接口，这里用行政区划数据 + 纯几何排序来补足。
 *
 * 官方参数：subdistrict 控制子级层数（2 = 省 + 市），extensions=base 返回基本信息。
 * 响应结构：districts[0]（中国）→ districts（省/直辖市）→ districts（地级市）。
 */
import type { AmapHttpApi } from "./http.ts";
import { asArray, asRecord, firstString, parseLocation } from "./normalize.ts";
import { haversineMeters } from "./validate.ts";
import type { CityInfo, Coord } from "../domain/types.ts";

const cache = new WeakMap<AmapHttpApi, Promise<CityInfo[]>>();

function collect(district: Record<string, unknown>, out: CityInfo[]): void {
	const level = firstString(district.level);
	const citycode = firstString(district.citycode);
	const center = parseLocation(district.center);
	const name = firstString(district.name);
	// 普通省份的 citycode 为空；地级市（level=city）和直辖市（level=province 且有 citycode）才可用。
	if (name && citycode && center && (level === "city" || level === "province")) {
		out.push({
			name,
			citycode,
			adcode: firstString(district.adcode),
			center,
			level,
		});
	}
	for (const rawChild of asArray(district.districts)) {
		const child = asRecord(rawChild);
		if (child) collect(child, out);
	}
}

function parseCities(raw: unknown): CityInfo[] {
	const root = asRecord(raw);
	const cities: CityInfo[] = [];
	for (const rawDistrict of asArray(root?.districts)) {
		const district = asRecord(rawDistrict);
		if (district) collect(district, cities);
	}
	return cities;
}

async function requestCities(api: AmapHttpApi, signal?: AbortSignal): Promise<CityInfo[]> {
	const response = await api.get<Record<string, unknown>>(
		"/v3/config/district",
		{ subdistrict: 2, extensions: "base" },
		signal,
	);
	const cities = parseCities(response);
	if (cities.length === 0) {
		throw new Error("行政区划接口未返回任何城市节点");
	}
	return cities;
}

/** 带进程内缓存的全国城市列表（同一 api 实例只请求一次）。 */
export function fetchCities(api: AmapHttpApi, signal?: AbortSignal): Promise<CityInfo[]> {
	const cached = cache.get(api);
	if (cached) return cached;
	const promise = requestCities(api, signal).catch((err: unknown) => {
		cache.delete(api);
		throw err;
	});
	cache.set(api, promise);
	return promise;
}

/** 找到距离坐标最近的城市节点，用于推断某坐标所在城市的 citycode。 */
export function nearestCity(cities: CityInfo[], coord: Coord): CityInfo | null {
	let best: CityInfo | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const city of cities) {
		const distance = haversineMeters(coord, city.center);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = city;
		}
	}
	return best;
}
