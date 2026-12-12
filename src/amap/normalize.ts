/**
 * 高德响应的防御式解析。
 *
 * 高德接口的字段类型不稳定（字符串/数字混用，缺省字段可能返回 []），
 * 这里只提取接口明确给出的值：耗时、换乘、费用、步行距离、线路名。
 * 任何缺失字段保持 null，绝不用估算值填充。
 */
import type { Coord, LegSummary, TransitSegment } from "../domain/types.ts";

export function toNumber(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string") {
		const cleaned = value.replace(/,/g, "").trim();
		if (!cleaned) return null;
		const parsed = Number(cleaned);
		return Number.isFinite(parsed) ? parsed : null;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			const parsed = toNumber(item);
			if (parsed !== null) return parsed;
		}
	}
	return null;
}

export function firstString(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const text = firstString(item);
			if (text) return text;
		}
	}
	return "";
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** "116.397,39.909" → Coord；非法或缺失返回 null。 */
export function parseLocation(value: unknown): Coord | null {
	const text = firstString(value);
	if (!text.includes(",")) return null;
	const [lngText, latText] = text.split(",");
	const lng = Number(lngText);
	const lat = Number(latText);
	if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
	return { lng, lat };
}

function pickNumber(values: unknown[]): number | null {
	for (const value of values) {
		const parsed = toNumber(value);
		if (parsed !== null) return parsed;
	}
	return null;
}

function stopName(value: unknown): string | undefined {
	const stop = asRecord(value);
	const name = stop ? firstString(stop.name) : "";
	return name || undefined;
}

function minutesFromSeconds(value: unknown): number | undefined {
	const seconds = toNumber(value);
	if (seconds === null || seconds < 0) return undefined;
	return Math.max(1, Math.round(seconds / 60));
}

function dedupe(values: string[]): string[] {
	return [...new Set(values.filter((value) => value.length > 0))];
}

/**
 * v5 公交的 transit_fee 只在 segments 下返回（官方说明），落在
 * segment.cost / segment.bus.cost / segment.railway.cost 上，这里逐层兼容。
 * buslines[].cost 官方只有 duration：同段多条备选线路不逐条汇总票价，
 * 否则备选线路会让同一段的费用被重复累计。
 */
function segmentTransitFee(segment: Record<string, unknown>): number | null {
	return pickNumber([
		asRecord(segment.cost)?.transit_fee,
		asRecord(asRecord(segment.bus)?.cost)?.transit_fee,
		asRecord(asRecord(segment.railway)?.cost)?.transit_fee,
	]);
}

export interface NormalizedTransit {
	routes: LegSummary[];
	distanceMeters: number | null;
	taxiCostYuan: number | null;
}

/** 解析 v5 transit/integrated（show_fields=cost）响应，按耗时升序返回最多 5 条方案。 */
export function normalizeTransitResponse(raw: unknown): NormalizedTransit {
	const root = asRecord(raw);
	const route = asRecord(root?.route);
	const routes: LegSummary[] = [];

	for (const rawTransit of asArray(route?.transits)) {
		const transit = asRecord(rawTransit);
		if (!transit) continue;
		const cost = asRecord(transit.cost);
		// 官方 cost.duration 单位是秒（方案总耗时，含等车时间）。v3 的 duration 同样是秒。
		const durationMin = minutesFromSeconds(cost?.duration ?? transit.duration);
		if (durationMin === undefined || durationMin <= 0) continue;

		// v3 的 cost 可能是数字（票价）；v5 的 cost 是对象，没有票价时用 segments 汇总。
		const legacyCostFee = cost ? null : toNumber(transit.cost);
		let segmentFeeTotal: number | null = null;

		const segments: TransitSegment[] = [];
		let rideCount = 0;
		let walkMeters = 0;

		for (const rawSegment of asArray(transit.segments)) {
			const segment = asRecord(rawSegment);
			if (!segment) continue;

			const fee = segmentTransitFee(segment);
			if (fee !== null) segmentFeeTotal = (segmentFeeTotal ?? 0) + fee;

			const walking = asRecord(segment.walking);
			if (walking) {
				const distance = toNumber(walking.distance);
				if (distance !== null) walkMeters += distance;
				if (distance !== null && distance > 0) {
					segments.push({
						mode: "walk",
						distanceMeters: Math.round(distance),
						// v5 真实返回 walking.cost.duration；旧字段 walking.duration 作兜底。
						durationMin: minutesFromSeconds(pickNumber([asRecord(walking.cost)?.duration, walking.duration])),
					});
				}
			}

			const bus = asRecord(segment.bus);
			const firstBus = asRecord(asArray(bus?.buslines)[0]);
			if (firstBus) {
				const lineName = firstString(firstBus.name);
				const type = firstString(firstBus.type);
				const mode = type.includes("地铁") || lineName.includes("号线") ? "subway" : "bus";
				segments.push({
					mode,
					lineName: lineName || undefined,
					fromStop: stopName(firstBus.departure_stop),
					toStop: stopName(firstBus.arrival_stop),
					// v5 真实返回 buslines[].cost.duration；旧字段 buslines[].duration 作兜底。
					durationMin: minutesFromSeconds(pickNumber([asRecord(firstBus.cost)?.duration, firstBus.duration])),
				});
				rideCount += 1;
			}

			const railway = asRecord(segment.railway);
			if (railway) {
				const lineName = firstString(railway.name);
				segments.push({
					mode: "rail",
					lineName: lineName || undefined,
					fromStop: stopName(railway.departure_stop),
					toStop: stopName(railway.arrival_stop),
					// v5 真实用 railway.time（秒）；旧字段 railway.duration 作兜底。
					durationMin: minutesFromSeconds(pickNumber([railway.time, railway.duration])),
				});
				rideCount += 1;
			}

			const taxi = asRecord(segment.taxi);
			if (taxi) {
				const distance = toNumber(taxi.distance);
				segments.push({
					mode: "taxi",
					distanceMeters: distance !== null ? Math.round(distance) : undefined,
					// 打车耗时字段是 drivetime，单位秒。
					durationMin: minutesFromSeconds(taxi.drivetime ?? taxi.duration),
				});
			}
		}

		if (walkMeters === 0) {
			const fallbackWalk = toNumber(transit.walking_distance);
			if (fallbackWalk !== null) walkMeters = fallbackWalk;
		}

		const fareYuan = pickNumber([cost?.transit_fee, segmentFeeTotal ?? undefined, legacyCostFee ?? undefined]);

		const lineNames = dedupe(
			segments
				.filter((segment) => segment.mode !== "walk" && segment.mode !== "taxi")
				.map((segment) => segment.lineName ?? ""),
		);

		routes.push({
			durationMin,
			transfers: Math.max(0, rideCount - 1),
			fareYuan,
			walkMeters: walkMeters > 0 ? Math.round(walkMeters) : null,
			lineNames,
			segments,
		});
	}

	routes.sort((a, b) => a.durationMin - b.durationMin);

	return {
		routes: routes.slice(0, 5),
		distanceMeters: toNumber(route?.distance),
		// v5 的出租车费用在 route.taxi_fee 中返回，v3 是 route.taxi_cost。
		taxiCostYuan: pickNumber([route?.taxi_cost, route?.taxi_fee]),
	};
}
