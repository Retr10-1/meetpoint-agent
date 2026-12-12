/**
 * 工具层硬校验：把高德接口的隐含约束前移到工具入口。
 *
 * 高德公交是「点对点」接口：一次只接受单起点、单终点、单一城市组合。
 * 这里只承认 {lng,lat} 对象，遇到数组、字符串、多目标一律拒绝，
 * 避免把错误参数发到线上再拿到含糊的 20000/20800 错误。
 */
import { ToolInputError } from "../errors.ts";
import type { Coord } from "../domain/types.ts";

/** 中国范围（含港澳台）的粗边界，足以拦住经纬度反序与明显脏数据。 */
const LNG_MIN = 73;
const LNG_MAX = 136;
const LAT_MIN = 3;
const LAT_MAX = 54;

export function assertCoord(value: unknown, label: string): Coord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ToolInputError(
			`${label} 必须是 {lng,lat} 对象，收到 ${Array.isArray(value) ? "数组" : typeof value}`,
			'坐标统一传 { "lng": 116.397, "lat": 39.909 }；不接受数组、字符串或多目标',
		);
	}
	const record = value as Record<string, unknown>;
	const lng = record.lng;
	const lat = record.lat;
	if (typeof lng !== "number" || !Number.isFinite(lng) || typeof lat !== "number" || !Number.isFinite(lat)) {
		throw new ToolInputError(`${label} 的 lng/lat 必须是有限数字`);
	}
	if (lng === 0 && lat === 0) {
		throw new ToolInputError(`${label} 坐标是 (0,0)，不是有效地点`);
	}
	if (lat >= LNG_MIN && lat <= LNG_MAX && lng >= LAT_MIN && lng <= LAT_MAX) {
		throw new ToolInputError(
			`${label} 疑似经纬度反序（lng=${lng}, lat=${lat}）`,
			"高德要求经度在前、纬度在后：中国范围约 lng 73~136、lat 3~54",
		);
	}
	if (lng < LNG_MIN || lng > LNG_MAX || lat < LAT_MIN || lat > LAT_MAX) {
		throw new ToolInputError(
			`${label} 超出高德支持的中国范围（lng=${lng}, lat=${lat}）`,
			`经度应在 ${LNG_MIN}~${LNG_MAX}，纬度应在 ${LAT_MIN}~${LAT_MAX}`,
		);
	}
	return { lng, lat };
}

/**
 * v3 搜索/地理编码的 city 参数：官方支持「城市中文 / 中文全拼 / citycode / adcode」。
 * 例如北京可传 北京 / beijing / 010 / 110000。
 */
export function assertCity(value: unknown, label: string): string {
	if (typeof value !== "string") {
		throw new ToolInputError(`${label} 必须是城市名、全拼、citycode 或 6 位 adcode 字符串`);
	}
	const city = value.trim();
	if (!city) throw new ToolInputError(`${label} 不能为空`);
	if (/^\d+(\.\d+)?\s*,/.test(city)) {
		throw new ToolInputError(`${label} 看起来是坐标，不是城市`, "城市传「杭州市」/「hangzhou」/「0571」/「330100」");
	}
	const isChinese = /^[\u4e00-\u9fa5]{1,20}$/.test(city);
	const isPinyin = /^[A-Za-z][A-Za-z ]{0,19}$/.test(city);
	const isCityCode = /^\d{3,4}$/.test(city);
	const isAdCode = /^\d{6}$/.test(city);
	if (!isChinese && !isPinyin && !isCityCode && !isAdCode) {
		throw new ToolInputError(
			`${label} 格式非法: ${city}`,
			"官方 city 只接受城市中文（杭州市）、中文全拼（hangzhou）、citycode（0571，3~4 位）或 adcode（330100，6 位）；不要带逗号、空格或坐标",
		);
	}
	return city;
}

/**
 * v5 公交 city1/city2 只接受 citycode（3~4 位数字），传城市名会被高德拒绝。
 * 这里提前拦截并提示从 geo_locate / meeting_candidates 的返回值取 citycode。
 */
export function assertCityCode(value: unknown, label: string): string {
	if (typeof value !== "string") {
		throw new ToolInputError(`${label} 必须是 citycode 字符串，例如「010」「0571」`);
	}
	const code = value.trim();
	if (!code) throw new ToolInputError(`${label} 不能为空`);
	if (/^\d{3,4}$/.test(code)) return code;
	if (/^\d{6}$/.test(code)) {
		throw new ToolInputError(
			`${label} 收到 6 位 adcode「${code}」，v5 公交只认 citycode`,
			"adcode 是区县级编码；请改用 geo_locate / meeting_candidates 返回的 citycode（北京 010、杭州 0571）",
		);
	}
	if (/[\u4e00-\u9fa5A-Za-z]/.test(code)) {
		throw new ToolInputError(
			`${label} 收到城市名「${code}」，v5 公交只认 citycode`,
			"先调用 geo_locate（或看 meeting_candidates 返回的 citycode）拿到城市编码，再填 origin_citycode / destination_citycode",
		);
	}
	throw new ToolInputError(
		`${label} 格式非法: ${code}`,
		"v5 公交的 city1/city2 仅支持 3~4 位数字 citycode，例如北京 010、杭州 0571",
	);
}

export function assertIntInRange(value: unknown, label: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new ToolInputError(`${label} 必须是 ${min}~${max} 之间的整数，收到 ${String(value)}`);
	}
	return value;
}

export function assertTextLength(value: unknown, label: string, min: number, max: number): string {
	if (typeof value !== "string") throw new ToolInputError(`${label} 必须是字符串`);
	const text = value.trim();
	if (text.length < min) throw new ToolInputError(`${label} 至少 ${min} 个字符`);
	if (text.length > max) throw new ToolInputError(`${label} 超过 ${max} 个字符`);
	return text;
}

export function formatLngLat(coord: Coord): string {
	return `${coord.lng.toFixed(6)},${coord.lat.toFixed(6)}`;
}

/**
 * 用户可见时长的中文渲染：分钟 → 「N小时M分钟」。
 * <60 只给分钟（45分钟）；整点省略分钟（3小时）；0 → 0分钟；输入四舍五入取整。
 * 内部字段（durationMin/gapMin 等）单位保持分钟，仅在拼接展示文本时经过本函数。
 */
export function formatDuration(minutes: number): string {
	const total = Math.round(minutes);
	const hours = Math.floor(total / 60);
	const mins = total % 60;
	if (hours === 0) return `${mins}分钟`;
	if (mins === 0) return `${hours}小时`;
	return `${hours}小时${mins}分钟`;
}

export function haversineMeters(a: Coord, b: Coord): number {
	const earthRadius = 6_371_000;
	const toRad = (deg: number): number => (deg * Math.PI) / 180;
	const dLat = toRad(b.lat - a.lat);
	const dLng = toRad(b.lng - a.lng);
	const lat1 = toRad(a.lat);
	const lat2 = toRad(b.lat);
	const h =
		Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
	return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function midpoint(a: Coord, b: Coord): Coord {
	return { lng: (a.lng + b.lng) / 2, lat: (a.lat + b.lat) / 2 };
}

export function assertDistinctPoints(a: Coord, b: Coord, labelA: string, labelB: string): number {
	const distance = haversineMeters(a, b);
	if (distance < 150) {
		throw new ToolInputError(
			`${labelA} 与 ${labelB} 相距仅 ${Math.round(distance)} 米，公交规划没有意义`,
			"起终点至少相隔 150 米；若两点相同，直接步行即可",
		);
	}
	return distance;
}

export function round1(value: number): number {
	return Math.round(value * 10) / 10;
}
