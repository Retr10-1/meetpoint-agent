/**
 * Eval 用的确定性「高德模拟世界」。
 *
 * 为什么不用真实高德接口做评测：公交耗时/票价随时间波动，同一场景两次运行的事实不同，
 * 「模型是否选对」就无法用固定答案判断。这里用固定 fixture 实现 AmapHttpApi，
 * 让真实 LLM 在一个可复现的世界里做决策——评测的是 Agent 的工具编排与取舍判断，
 * 而不是高德接口本身（接口归一化已有离线冒烟测试覆盖）。
 *
 * 世界由「公交事实」描述：每条腿由若干乘车段组成，normalize 层会把它算成
 * 耗时/换乘/费用。评测的 ground truth 也从同一份事实推导，避免两处硬编码不一致。
 */
import { AmapError } from "../src/amap/http.ts";
import type { AmapHttpApi } from "../src/amap/http.ts";
import type { CityInfo, Coord } from "../src/domain/types.ts";

export interface RideSpec {
	mode: "subway" | "bus" | "rail";
	minutes: number;
	fareYuan: number;
	line: string;
	fromStop?: string;
	toStop?: string;
}

/** 一条公交腿的构造描述：总耗时 = 各乘车段之和 + 步行，换乘 = 乘车段数 - 1。 */
export interface LegSpec {
	rides: RideSpec[];
	walkMinutes?: number;
}

export interface EndpointSpec {
	name: string;
	address: string;
	location: Coord;
	city: CityInfo;
	district: string;
}

export interface HubFixture {
	city: CityInfo;
	fromA: LegSpec;
	fromB: LegSpec;
}

export interface NearCandidateFixture {
	id: string;
	name: string;
	location: Coord;
	district: string;
	fromA: LegSpec;
	fromB: LegSpec;
}

export interface WorldConfig {
	id: string;
	endpoints: { a: EndpointSpec; b: EndpointSpec };
	/** 行政区划接口返回的全部城市（含端点城市）。 */
	cities: CityInfo[];
	/** 跨城探测的候选城市事实。 */
	hubs: HubFixture[];
	/** 近距离（同城）候选点事实。 */
	near?: { candidates: NearCandidateFixture[] };
	/** 直达参考腿：A→B 所在城市 / B→A 所在城市。 */
	direct?: { aToB: LegSpec; bToA: LegSpec };
	/** 模拟公交接口全部失败（评测「不编造」）。 */
	failTransit?: boolean;
}

export interface World {
	config: WorldConfig;
	api: AmapHttpApi;
	calls: Array<{ path: string; params: Record<string, string | number | undefined> }>;
}

export interface LegFacts {
	durationMin: number;
	intercityMin: number;
	transfers: number;
	fareYuan: number;
}

function sum(values: number[]): number {
	return values.reduce((total, value) => total + value, 0);
}

/** 从构造描述推导归一化后的事实（与 normalize.ts 的口径一致）。 */
export function legFacts(spec: LegSpec): LegFacts {
	const railMinutes = sum(spec.rides.filter((ride) => ride.mode === "rail").map((ride) => ride.minutes));
	return {
		durationMin: sum(spec.rides.map((ride) => ride.minutes)) + (spec.walkMinutes ?? 0),
		intercityMin: railMinutes,
		transfers: Math.max(0, spec.rides.length - 1),
		fareYuan: sum(spec.rides.map((ride) => ride.fareYuan)),
	};
}

export interface HubFacts {
	city: CityInfo;
	a: LegFacts;
	b: LegFacts;
}

export interface NearFacts extends LegFacts {
	id: string;
	name: string;
	a: LegFacts;
	b: LegFacts;
	gapMin: number;
	maxDurationMin: number;
}

export interface DirectFacts {
	aToB: LegFacts;
	bToA: LegFacts;
}

/** 跨城探测城市的完整事实（与 meeting_candidates 返回的对比表同口径：时长取城际段）。 */
export function hubFactsOf(world: WorldConfig): HubFacts[] {
	return world.hubs.map((hub) => ({
		city: hub.city,
		a: legFacts(hub.fromA),
		b: legFacts(hub.fromB),
	}));
}

/** 近距离候选点的完整事实（同城，时长取全程）。 */
export function nearFactsOf(world: WorldConfig): NearFacts[] {
	return (world.near?.candidates ?? []).map((candidate) => {
		const a = legFacts(candidate.fromA);
		const b = legFacts(candidate.fromB);
		return {
			id: candidate.id,
			name: candidate.name,
			a,
			b,
			...a,
			gapMin: Math.abs(a.durationMin - b.durationMin),
			maxDurationMin: Math.max(a.durationMin, b.durationMin),
			transfers: a.transfers + b.transfers,
			fareYuan: a.fareYuan + b.fareYuan,
		};
	});
}

export function directFactsOf(world: WorldConfig): DirectFacts | null {
	if (!world.direct) return null;
	return {
		aToB: legFacts(world.direct.aToB),
		bToA: legFacts(world.direct.bToA),
	};
}

// ---------------------------------------------------------------------------
// 假接口实现
// ---------------------------------------------------------------------------

function parseCoord(value: string): Coord | null {
	const [lngText, latText] = value.split(",");
	const lng = Number(lngText);
	const lat = Number(latText);
	if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
	return { lng, lat };
}

function distanceMeters(a: Coord, b: Coord): number {
	const dx = (a.lng - b.lng) * 111_320 * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
	const dy = (a.lat - b.lat) * 110_540;
	return Math.hypot(dx, dy);
}

function nearest<T>(items: T[], target: Coord, coordOf: (item: T) => Coord): T | null {
	let best: T | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const item of items) {
		const distance = distanceMeters(coordOf(item), target);
		if (distance < bestDistance) {
			best = item;
			bestDistance = distance;
		}
	}
	return best;
}

function stationOf(city: CityInfo): Coord {
	return { lng: city.center.lng + 0.01, lat: city.center.lat + 0.01 };
}

function coordText(coord: Coord): string {
	return `${coord.lng},${coord.lat}`;
}

function endpointHit(endpoint: EndpointSpec, address: string): { status: string; info: string; infocode: string; geocodes: unknown[] } {
	return {
		status: "1",
		info: "OK",
		infocode: "10000",
		geocodes: [
			{
				formatted_address: endpoint.address,
				province: endpoint.city.name,
				city: endpoint.city.name,
				citycode: endpoint.city.citycode,
				district: endpoint.district,
				adcode: endpoint.city.adcode,
				location: coordText(endpoint.location),
				level: "兴趣点",
			},
		],
	};
}

function poiOf(
	id: string,
	name: string,
	location: Coord,
	city: CityInfo,
	district: string,
	typecode: string,
	type: string,
): Record<string, unknown> {
	return {
		id,
		name,
		type,
		typecode,
		address: `${city.name}${district}${name}`,
		location: coordText(location),
		cityname: city.name,
		citycode: city.citycode,
		adname: district,
		adcode: city.adcode,
		distance: "300",
	};
}

function districtResponse(cities: CityInfo[]): Record<string, unknown> {
	const nodes = cities.map((city) => ({
		name: city.name,
		level: city.level,
		citycode: city.citycode,
		adcode: city.adcode,
		center: coordText(city.center),
		districts: [],
	}));
	return {
		status: "1",
		info: "OK",
		infocode: "10000",
		districts: [
			{
				name: "中华人民共和国",
				level: "country",
				citycode: "",
				adcode: "100000",
				center: "116.3683244,39.915085",
				districts: [
					{
						name: "评测省份",
						level: "province",
						citycode: "",
						adcode: "000000",
						center: "116.3683244,39.915085",
						districts: nodes,
					},
				],
			},
		],
	};
}

/** 把一条腿的构造描述渲染成高德 v5 transit/integrated 响应（show_fields=cost 形态）。 */
function transitResponse(spec: LegSpec): Record<string, unknown> {
	const facts = legFacts(spec);
	const walk = spec.walkMinutes ?? 0;
	const segments: unknown[] = [];
	if (walk > 0) {
		segments.push({ walking: { distance: "300", cost: { duration: String(walk * 60) } } });
	}
	for (const ride of spec.rides) {
		const stops = {
			departure_stop: { name: ride.fromStop ?? "起点站" },
			arrival_stop: { name: ride.toStop ?? "终点站" },
		};
		if (ride.mode === "rail") {
			segments.push({
				railway: {
					name: ride.line,
					...stops,
					time: String(ride.minutes * 60),
					cost: { transit_fee: String(ride.fareYuan) },
				},
			});
			continue;
		}
		segments.push({
			bus: {
				cost: { transit_fee: String(ride.fareYuan) },
				buslines: [
					{
						name: ride.line,
						type: ride.mode === "subway" ? "地铁" : "公交",
						...stops,
						cost: { duration: String(ride.minutes * 60) },
					},
				],
			},
		});
	}
	return {
		status: "1",
		info: "OK",
		infocode: "10000",
		route: {
			distance: "10000",
			taxi_fee: "30",
			transits: [
				{
					cost: { duration: String(facts.durationMin * 60), transit_fee: String(facts.fareYuan) },
					segments,
				},
			],
		},
	};
}

class FakeAmapWorld implements AmapHttpApi {
	readonly calls: World["calls"] = [];
	readonly #world: WorldConfig;

	constructor(world: WorldConfig) {
		this.#world = world;
	}

	async get<T>(
		path: string,
		params: Record<string, string | number | undefined>,
		_signal?: AbortSignal,
	): Promise<T> {
		this.calls.push({ path, params });

		if (path === "/v3/geocode/geo") {
			const address = String(params.address ?? "");
			const endpoint = [this.#world.endpoints.a, this.#world.endpoints.b].find(
				(item) => address.includes(item.name) || item.address.includes(address) || address.includes(item.address),
			);
			return (endpoint ? endpointHit(endpoint, address) : {
				status: "1",
				info: "OK",
				infocode: "10000",
				geocodes: [],
			}) as T;
		}

		if (path === "/v3/config/district") {
			return districtResponse(this.#world.cities) as T;
		}

		if (path === "/v3/place/around") {
			const location = parseCoord(String(params.location ?? ""));
			// 站点检索固定 limit=13 → offset=25；候选检索 offset=10/12。
			if (String(params.offset) === "25" && location) {
				const cityName = String(params.city ?? "");
				const city = this.#world.cities.find((item) => item.name === cityName) ?? nearest(this.#world.cities, location, (item) => item.center);
				if (!city) return { status: "1", info: "OK", infocode: "10000", pois: [] } as T;
				return {
					status: "1",
					info: "OK",
					infocode: "10000",
					pois: [
						poiOf(
							`STATION-${city.citycode}`,
							`${city.name.replace(/市$/, "")}站`,
							stationOf(city),
							city,
							"城区",
							"150200",
							"交通设施服务;火车站;火车站",
						),
					],
				} as T;
			}
			if (this.#world.near && location) {
				const endpointCity = this.#world.endpoints.a.city;
				return {
					status: "1",
					info: "OK",
					infocode: "10000",
					pois: this.#world.near.candidates.map((candidate, index) =>
						poiOf(
							candidate.id,
							candidate.name,
							candidate.location,
							endpointCity,
							candidate.district,
							"150500",
							`交通设施服务;地铁站;地铁站${index}`,
						),
					),
				} as T;
			}
			const city = location
				? this.#world.cities.find((item) => item.name === String(params.city ?? "")) ?? nearest(this.#world.cities, location, (item) => item.center)
				: this.#world.cities[0];
			if (!city) return { status: "1", info: "OK", infocode: "10000", pois: [] } as T;
			return {
				status: "1",
				info: "OK",
				infocode: "10000",
				pois: [
					poiOf(`CAND-${city.citycode}-1`, `${city.name.replace(/市$/, "")}站前广场`, { lng: city.center.lng + 0.005, lat: city.center.lat + 0.005 }, city, "城区", "150700", "交通设施服务;公交车站;公交车站"),
					poiOf(`CAND-${city.citycode}-2`, `${city.name.replace(/市$/, "")}中心广场`, { lng: city.center.lng - 0.005, lat: city.center.lat - 0.005 }, city, "城区", "150500", "交通设施服务;地铁站;地铁站"),
				],
			} as T;
		}

		if (path === "/v5/direction/transit/integrated") {
			if (this.#world.failTransit) {
				throw new AmapError("模拟公交查询失败：该城市缺少公共交通覆盖", "20801");
			}
			const origin = parseCoord(String(params.origin ?? ""));
			const destination = parseCoord(String(params.destination ?? ""));
			if (!origin || !destination) {
				throw new AmapError("模拟世界无法解析坐标", "20000");
			}
			const { a, b } = this.#world.endpoints;
			const fromA = distanceMeters(origin, a.location) <= distanceMeters(origin, b.location);
			const toCity = nearest(this.#world.cities, destination, (item) => item.center);
			if (!toCity) throw new AmapError("模拟世界没有该城市", "20003");

			const otherEndpoint = fromA ? b : a;
			if (this.#world.direct && toCity.citycode === otherEndpoint.city.citycode) {
				return transitResponse(fromA ? this.#world.direct.aToB : this.#world.direct.bToA) as T;
			}

			const hub = this.#world.hubs.find((item) => item.city.citycode === toCity.citycode);
			if (hub) return transitResponse(fromA ? hub.fromA : hub.fromB) as T;

			if (this.#world.near) {
				const candidate = nearest(this.#world.near.candidates, destination, (item) => item.location);
				if (candidate && distanceMeters(candidate.location, destination) < 2_000) {
					return transitResponse(fromA ? candidate.fromA : candidate.fromB) as T;
				}
			}

			throw new AmapError(`模拟世界没有 ${toCity.name} 的公交事实`, "20801");
		}

		throw new Error(`unexpected path: ${path}`);
	}
}

export function createWorld(config: WorldConfig): World {
	const api = new FakeAmapWorld(config);
	return { config, api, calls: (api as FakeAmapWorld).calls };
}
