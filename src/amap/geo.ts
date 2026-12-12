/** 地理编码：地址/地名 → 坐标 + 行政区域 + 匹配级别。 */
import type { GeocodeHit } from "../domain/types.ts";
import type { AmapHttpApi } from "./http.ts";
import { asArray, asRecord, firstString, parseLocation } from "./normalize.ts";

export async function geocodeAddress(
	api: AmapHttpApi,
	address: string,
	city?: string,
	signal?: AbortSignal,
): Promise<GeocodeHit[]> {
	const response = await api.get<Record<string, unknown>>(
		"/v3/geocode/geo",
		{ address, city },
		signal,
	);
	const hits: GeocodeHit[] = [];
	for (const raw of asArray(response.geocodes)) {
		const item = asRecord(raw);
		if (!item) continue;
		const location = parseLocation(item.location);
		if (!location) continue;
		const formattedAddress = firstString(item.formatted_address);
		hits.push({
			formattedAddress,
			province: firstString(item.province),
			city: firstString(item.city),
			citycode: firstString(item.citycode),
			district: firstString(item.district),
			adcode: firstString(item.adcode),
			level: firstString(item.level),
			location,
		});
	}
	return hits;
}
