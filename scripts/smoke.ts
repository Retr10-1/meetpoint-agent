/**
 * 离线冒烟测试：不需要 AMAP_KEY，也不调用真实高德接口。
 *
 * 覆盖：参数硬校验、响应归一化、会合点事实计算、四个工具的端到端（注入 fake client）、
 * 缺 Key 的报错路径、HTTP 错误码映射。
 */
import assert from "node:assert/strict";
import { AmapHttp, AmapError } from "../src/amap/http.ts";
import type { AmapHttpApi } from "../src/amap/http.ts";
import { normalizeTransitResponse } from "../src/amap/normalize.ts";
import {
	assertCity,
	assertCityCode,
	assertCoord,
	haversineMeters,
} from "../src/amap/validate.ts";
import { corridorCities, findMatchingCity, matchesCity } from "../src/domain/hubs.ts";
import type { CityInfo } from "../src/domain/types.ts";
import { rankMeetingPoints } from "../src/domain/rank.ts";
import type { ToolTextResult } from "../src/tools/common.ts";
import { createGeoLocateTool } from "../src/tools/geo-locate.ts";
import { createMeetingCandidatesTool } from "../src/tools/meeting-candidates.ts";
import { createRankPointsTool } from "../src/tools/rank-points.ts";
import { createTransitLegTool } from "../src/tools/transit-leg.ts";

const geoFixture = {
	status: "1",
	info: "OK",
	infocode: "10000",
	geocodes: [
		{
			formatted_address: "北京市海淀区中关村大街",
			province: "北京市",
			city: "北京市",
			citycode: "010",
			district: "海淀区",
			adcode: "110108",
			location: "116.316833,39.983872",
			level: "兴趣点",
		},
	],
};

const poiFixture = {
	status: "1",
	info: "OK",
	infocode: "10000",
	pois: [
		{
			id: "B000A83M61",
			name: "中关村地铁站",
			type: "交通设施服务;地铁站;地铁站",
			typecode: "150500",
			address: "4号线大兴线",
			location: "116.316833,39.983872",
			cityname: "北京市",
			citycode: "010",
			adname: "海淀区",
			adcode: "110108",
			distance: "120",
		},
	],
};

const districtFixture = {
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
					name: "北京市",
					level: "province",
					citycode: "010",
					adcode: "110000",
					center: "116.407526,39.904030",
					districts: [],
				},
				{
					name: "江苏省",
					level: "province",
					citycode: "",
					adcode: "320000",
					center: "118.763201,32.061265",
					districts: [
						{ name: "徐州市", level: "city", citycode: "0516", adcode: "320300", center: "117.184811,34.261792", districts: [] },
						{ name: "南京市", level: "city", citycode: "025", adcode: "320100", center: "118.796877,32.060255", districts: [] },
						{ name: "苏州市", level: "city", citycode: "0512", adcode: "320500", center: "120.585316,31.298886", districts: [] },
					],
				},
				{
					name: "山东省",
					level: "province",
					citycode: "",
					adcode: "370000",
					center: "117.020359,36.668530",
					districts: [
						{ name: "济南市", level: "city", citycode: "0531", adcode: "370100", center: "117.120128,36.652069", districts: [] },
					],
				},
				{
					name: "上海市",
					level: "province",
					citycode: "021",
					adcode: "310000",
					center: "121.473701,31.230416",
					districts: [],
				},
				{
					name: "陕西省",
					level: "province",
					citycode: "",
					adcode: "610000",
					center: "108.948024,34.263161",
					districts: [
						{ name: "西安市", level: "city", citycode: "029", adcode: "610100", center: "108.940000,34.341000", districts: [] },
					],
				},
				{
					name: "湖南省",
					level: "province",
					citycode: "",
					adcode: "430000",
					center: "112.98381,28.112444",
					districts: [
						{ name: "长沙市", level: "city", citycode: "0731", adcode: "430100", center: "112.938814,28.228209", districts: [] },
						{ name: "株洲市", level: "city", citycode: "0731", adcode: "430200", center: "113.133775,27.827802", districts: [] },
					],
				},
			],
		},
	],
};

const cityList: CityInfo[] = [
	{ name: "北京市", citycode: "010", adcode: "110000", center: { lng: 116.407526, lat: 39.90403 }, level: "province" },
	{ name: "上海市", citycode: "021", adcode: "310000", center: { lng: 121.473701, lat: 31.230416 }, level: "province" },
	{ name: "徐州市", citycode: "0516", adcode: "320300", center: { lng: 117.184811, lat: 34.261792 }, level: "city" },
	{ name: "南京市", citycode: "025", adcode: "320100", center: { lng: 118.796877, lat: 32.060255 }, level: "city" },
	{ name: "济南市", citycode: "0531", adcode: "370100", center: { lng: 117.120128, lat: 36.652069 }, level: "city" },
	{ name: "苏州市", citycode: "0512", adcode: "320500", center: { lng: 120.585316, lat: 31.298886 }, level: "city" },
	{ name: "西安市", citycode: "029", adcode: "610100", center: { lng: 108.94, lat: 34.341 }, level: "city" },
	{ name: "长沙市", citycode: "0731", adcode: "430100", center: { lng: 112.938814, lat: 28.228209 }, level: "city" },
	{ name: "株洲市", citycode: "0731", adcode: "430200", center: { lng: 113.133775, lat: 27.827802 }, level: "city" },
];

const transitFixture = {
	status: "1",
	info: "OK",
	infocode: "10000",
	route: {
		distance: "12000",
		taxi_fee: "38",
		transits: [
			{
				// 官方：cost.duration 单位是秒，1920s = 32min。
				cost: { duration: "1920" },
				segments: [
					{
						walking: { distance: "200", duration: "180" },
						bus: {
							// 真实 v5：transit_fee 在 segment.cost 或 segment.bus.cost（段级），
							// buslines[].cost 只有 duration。
							cost: { transit_fee: "2.0" },
							buslines: [
								{
									name: "地铁4号线大兴线(天宫院--安河桥北)",
									type: "地铁",
									departure_stop: { name: "中关村" },
									arrival_stop: { name: "西直门" },
									duration: "600",
									cost: { duration: "600" },
								},
							],
						},
					},
					{
						walking: { distance: "150" },
						bus: {
							cost: { transit_fee: "3.0" },
							buslines: [
								{
									name: "地铁2号线(西直门--复兴门)",
									type: "地铁",
									departure_stop: { name: "西直门" },
									arrival_stop: { name: "复兴门" },
								},
							],
						},
					},
				],
			},
			{
				cost: { duration: "2700", transit_fee: "4.0" },
				segments: [
					{
						bus: {
							buslines: [{ name: "公交1路", type: "公交" }],
						},
					},
				],
			},
			{
				cost: { duration: "3600" },
				segments: [],
			},
		],
	},
};

/** 构造一个「端点市内地铁 + 高铁段」的跨城公交 fixture：总时长 = 市内（铁路段之外的差值）+ 城际，
 * 用于会合城市方案探测——验证对比表只取城际段（rail 分段之和）。 */
function hubFixture(seconds: number, railways: Array<{ name: string; duration: string; fee: string }>) {
	const railSeconds = railways.reduce((sum, railway) => sum + Number(railway.duration), 0);
	const intraSeconds = seconds - railSeconds;
	const intraSegments =
		intraSeconds > 0
			? [
					{
						bus: {
							buslines: [
								{
									name: "地铁1号线",
									type: "地铁",
									departure_stop: { name: "端点市内站" },
									arrival_stop: { name: "火车站" },
									cost: { duration: String(intraSeconds) },
								},
							],
						},
					},
				]
			: [];
	return {
		status: "1",
		info: "OK",
		infocode: "10000",
		route: {
			transits: [
				{
					cost: { duration: String(seconds) },
					segments: [
						...intraSegments,
						...railways.map((railway) => ({
							railway: {
								name: railway.name,
								departure_stop: { name: "出发站" },
								arrival_stop: { name: "到达站" },
								duration: railway.duration,
								cost: { transit_fee: railway.fee },
							},
						})),
					],
				},
			],
		},
	};
}

// 会合城市探测 fixtures（总时长 = 端点市内 10 分钟 + 城际）：徐州均衡（城际 180/150），
// 济南失衡（城际 120/300），南京居中且多换乘，西安高绕路（城际 360/390，LLM 提名时也应照常探测）。
const hubXuzhouA = hubFixture(11_400, [{ name: "京沪高铁", duration: "10800", fee: "319" }]);
const hubXuzhouB = hubFixture(9_600, [{ name: "京沪高铁", duration: "9000", fee: "279" }]);
const hubJinanA = hubFixture(7_800, [{ name: "京沪高铁", duration: "7200", fee: "184" }]);
const hubJinanB = hubFixture(18_600, [{ name: "京沪高铁", duration: "18000", fee: "419" }]);
const hubNanjingA = hubFixture(15_000, [
	{ name: "京沪高铁", duration: "7200", fee: "223" },
	{ name: "宁启铁路", duration: "7200", fee: "56" },
]);
const hubNanjingB = hubFixture(13_200, [{ name: "京沪高铁", duration: "12600", fee: "239" }]);
const hubXiAnA = hubFixture(22_200, [{ name: "徐兰高铁", duration: "21600", fee: "400" }]);
const hubXiAnB = hubFixture(24_000, [{ name: "徐兰高铁", duration: "23400", fee: "430" }]);

// 直达腿 fixtures（多城探测的直达分支，仅 from A/B 且 city2 为对方城市时命中）：
// 总时长含一段端点市内地铁 + 铁路城际段，验证直达参考行只取城际段、全程附在括号里：
// A→上海 全程 50 = 市内 10 + 城际 40；B→北京 全程 600 = 市内 10 + 城际 590；
// directABSlow 全程 500 = 市内 10 + 城际 490（慢车，用于验证城际口径照常输出）。
const directABFixture = hubFixture(3_000, [{ name: "京沪高铁", duration: "2400", fee: "140" }]);
const directABSlowFixture = hubFixture(30_000, [{ name: "京沪高铁", duration: "29400", fee: "140" }]);
const directBAFixture = hubFixture(36_000, [{ name: "京沪高铁", duration: "35400", fee: "560" }]);

class FakeAmap implements AmapHttpApi {
	readonly calls: Array<{ path: string; params: Record<string, string | number | undefined> }> = [];
	readonly failTransit: boolean;
	/** 直达腿 A→上海是否改用慢车 fixture（验证直达不合格路径）。 */
	readonly directABSlow: boolean;

	constructor(options: { failTransit?: boolean; directABSlow?: boolean } = {}) {
		this.failTransit = options.failTransit ?? false;
		this.directABSlow = options.directABSlow ?? false;
	}

	async get<T>(
		path: string,
		params: Record<string, string | number | undefined>,
		_signal?: AbortSignal,
	): Promise<T> {
		this.calls.push({ path, params });
		if (path === "/v3/geocode/geo") return geoFixture as unknown as T;
		if (path === "/v3/place/around") {
			// 站点检索（多城探测的火车站解析，limit=13 → offset=25）与最终候选检索
			//（默认 limit=5 → offset=10）按 offset 参数稳定分流，不依赖调用顺序。
			if (String(params.offset) === "25") {
				const cityName = String(params.city ?? "");
				return {
					status: "1",
					info: "OK",
					infocode: "10000",
					pois: [
						{
							id: "B000STATION",
							name: `${cityName.replace(/市$/, "")}站`,
							type: "交通设施服务;火车站;火车站",
							typecode: "150200",
							address: "站前路1号",
							location: String(params.location ?? "116.407526,39.904030"),
							cityname: cityName,
							citycode: "000",
							adname: "城区",
							adcode: "000000",
							distance: "500",
						},
					],
				} as unknown as T;
			}
			return poiFixture as unknown as T;
		}
		if (path === "/v3/config/district") return districtFixture as unknown as T;
		if (path === "/v5/direction/transit/integrated") {
			if (this.failTransit) throw new Error("模拟公交查询失败");
			const city2 = String(params.city2 ?? "");
			// formatLngLat 输出固定 6 位小数：A=北京 116.407000,39.904000；B=上海 121.473000,31.230000。
			const fromA = String(params.origin ?? "").startsWith("116.407");
			const fromB = String(params.origin ?? "").startsWith("121.473");
			// 直达腿分支：A→上海（city2=021）、B→北京（city2=010），多城探测的直达分支与
			// 跨城 transit_leg（t2 用 bjCoord/shCoord）都会以这两组参数命中；
			// 近距离/同城 transit_leg 调用的 origin 前缀不同，不会误命中。
			if (fromA && city2 === "021") {
				return (this.directABSlow ? directABSlowFixture : directABFixture) as unknown as T;
			}
			if (fromB && city2 === "010") return directBAFixture as unknown as T;
			if (city2 === "0516") return (fromA ? hubXuzhouA : hubXuzhouB) as unknown as T;
			if (city2 === "0531") return (fromA ? hubJinanA : hubJinanB) as unknown as T;
			if (city2 === "025") return (fromA ? hubNanjingA : hubNanjingB) as unknown as T;
			if (city2 === "029") return (fromA ? hubXiAnA : hubXiAnB) as unknown as T;
			return transitFixture as unknown as T;
		}
		throw new Error(`unexpected path: ${path}`);
	}
}

/** /v5 全部返回 10021 并发超限的 fake：验证限流失败时的指引方向（稍后重试，而非改提名城市）。 */
class RateLimitFake extends FakeAmap {
	override async get<T>(
		path: string,
		params: Record<string, string | number | undefined>,
		signal?: AbortSignal,
	): Promise<T> {
		if (path === "/v5/direction/transit/integrated") {
			throw new AmapError("高德接口错误 10021: CUQPS_HAS_EXCEEDED_THE_LIMIT（并发请求超限）", "10021");
		}
		return super.get<T>(path, params, signal);
	}
}

function textOf(result: ToolTextResult): string {
	return result.content[0]?.text ?? "";
}

function resultOf(value: unknown): ToolTextResult {
	return value as ToolTextResult;
}

function passed(name: string): void {
	console.log(`  ✓ ${name}`);
}

// 1) 参数硬校验 ------------------------------------------------------------
assert.throws(() => assertCoord([116, 39], "a"), /对象/);
assert.throws(() => assertCoord({ lng: 39.9, lat: 116.4 }, "a"), /反序/);
assert.throws(() => assertCoord({ lng: 200, lat: 39 }, "a"), /范围/);
assert.equal(assertCoord({ lng: 116.4, lat: 39.9 }, "a").lng, 116.4);
assert.throws(() => assertCity("116.39,39.9", "city"), /坐标/);
assert.equal(assertCity(" 杭州市 ", "city"), "杭州市");
assert.equal(assertCity("hangzhou", "city"), "hangzhou");
assert.equal(assertCity("0571", "city"), "0571");
assert.equal(assertCity("330100", "city"), "330100");
assert.throws(() => assertCity("杭州市,西湖区", "city"), /格式非法/);
assert.equal(assertCityCode("010", "citycode"), "010");
assert.equal(assertCityCode(" 0571 ", "citycode"), "0571");
assert.throws(() => assertCityCode("北京市", "citycode"), /只认 citycode/);
assert.throws(() => assertCityCode("110108", "citycode"), /6 位 adcode/);
assert.throws(() => assertCityCode("1", "citycode"), /格式非法/);
const distanceBJSH = haversineMeters(
	{ lng: 116.407, lat: 39.904 },
	{ lng: 121.473, lat: 31.23 },
);
assert.ok(distanceBJSH > 1_050_000 && distanceBJSH < 1_100_000, `京沪距离异常: ${distanceBJSH}`);
passed("参数硬校验：数组/反序/越界/城市格式/距离计算");

// 2) 响应归一化 ------------------------------------------------------------
const normalized = normalizeTransitResponse(transitFixture);
assert.equal(normalized.routes.length, 3);
const primary = normalized.routes[0];
assert.ok(primary);
assert.equal(primary.durationMin, 32);
assert.equal(primary.transfers, 1);
assert.equal(primary.fareYuan, 5);
assert.equal(primary.walkMeters, 350);
assert.equal(primary.lineNames.length, 2);
assert.ok(primary.lineNames[0]?.includes("4号线"));
assert.equal(normalized.distanceMeters, 12000);
// v5 的出租车费用在 route.taxi_fee 中返回。
assert.equal(normalized.taxiCostYuan, 38);
assert.equal(normalized.routes[1]?.durationMin, 45);
assert.equal(normalized.routes[1]?.fareYuan, 4);
assert.equal(normalized.routes[2]?.durationMin, 60);
assert.equal(normalized.routes[2]?.fareYuan, null);
passed("响应归一化：秒→分钟、segments 票价汇总、缺失字段保持 null");

// 2.5) 真实 v5 字段形态：walking.cost.duration / buslines[].cost.duration / railway.time ----------
const realShapeFixture = {
	status: "1",
	info: "OK",
	infocode: "10000",
	route: {
		transits: [
			{
				cost: { duration: "5400" },
				segments: [
					{ walking: { distance: "300", cost: { duration: "240" } } },
					{
						bus: {
							// 真实 v5：段级票价在 bus.cost，buslines[].cost 只有 duration。
							cost: { transit_fee: "4.0" },
							buslines: [
								{
									name: "地铁1号线",
									type: "地铁",
									departure_stop: { name: "甲站" },
									arrival_stop: { name: "乙站" },
									cost: { duration: "1800" },
								},
							],
						},
					},
					{
						railway: {
							name: "京沪高铁",
							departure_stop: { name: "北京南" },
							arrival_stop: { name: "徐州东" },
							time: "10800",
							cost: { transit_fee: "319" },
						},
					},
				],
			},
		],
	},
};
const realShape = normalizeTransitResponse(realShapeFixture);
assert.equal(realShape.routes.length, 1);
const realRoute = realShape.routes[0];
assert.ok(realRoute);
assert.equal(realRoute.durationMin, 90);
assert.equal(realRoute.transfers, 1);
assert.equal(realRoute.segments[0]?.durationMin, 4, "步行分段时长应读 walking.cost.duration");
assert.equal(realRoute.segments[1]?.durationMin, 30, "公交分段时长应读 buslines[].cost.duration");
assert.equal(realRoute.segments[2]?.durationMin, 180, "铁路分段时长应读 railway.time");
assert.equal(realRoute.segments[2]?.mode, "rail");
assert.equal(realRoute.fareYuan, 323);
passed("响应归一化（真实 v5 字段形态）：walking.cost.duration / buslines[].cost.duration / railway.time 逐段解析");

// 3) 会合点事实计算（不打分不排序，按输入顺序） --------------------------------
const facts = rankMeetingPoints([
	{ id: "P1", name: "人民广场", a: { durationMin: 30, transfers: 1, fareYuan: 4 }, b: { durationMin: 28, transfers: 1, fareYuan: 4 } },
	{ id: "P2", name: "虹桥站", a: { durationMin: 50, transfers: 0, fareYuan: 6 }, b: { durationMin: 15, transfers: 0, fareYuan: 6 } },
	{ id: "P3", name: "东站", a: { durationMin: 40, transfers: 2, fareYuan: null }, b: { durationMin: 40, transfers: 2, fareYuan: null } },
	{ id: "P4", name: "西站", a: { durationMin: 50, transfers: 1, fareYuan: 8 }, b: { durationMin: 46, transfers: 1, fareYuan: 8 } },
]);
// 按输入顺序输出事实行，不含 rank/score 字段。
assert.deepEqual(facts.rows.map((row) => row.id), ["P1", "P2", "P3", "P4"]);
const p1Fact = facts.rows[0]!;
assert.equal(p1Fact.gapMin, 2);
assert.equal(p1Fact.maxDurationMin, 30);
assert.equal(p1Fact.transfers, 2);
assert.equal(p1Fact.fareYuan, 8);
assert.equal("score" in p1Fact, false, "事实行不应有 score 字段");
// 帕累托：P1 在时间差/最长单程/费用上全面优于 P4（换乘持平）→ P4 被支配；其余均非劣。
for (const row of facts.rows) {
	assert.equal(row.pareto, row.id !== "P4", `帕累托标记错误: ${row.id}`);
}
// 阈值警示：P2 时间差 35 分钟触发不均衡；P3 换乘 4 次且费用未知。
const p2Fact = facts.rows[1]!;
assert.ok(p2Fact.flags.some((flag) => flag.includes("时间不均衡")), `P2 应有时间差警示: ${p2Fact.flags.join("；")}`);
const p3Fact = facts.rows[2]!;
assert.ok(p3Fact.flags.includes("费用未知"));
assert.ok(p3Fact.flags.some((flag) => flag.includes("换乘偏多")));
assert.throws(
	() =>
		rankMeetingPoints([
			{ id: "D", name: "A", a: { durationMin: 10, transfers: 0, fareYuan: 1 }, b: { durationMin: 10, transfers: 0, fareYuan: 1 } },
			{ id: "D", name: "B", a: { durationMin: 10, transfers: 0, fareYuan: 1 }, b: { durationMin: 10, transfers: 0, fareYuan: 1 } },
		]),
	/id 重复/,
);
const partial = rankMeetingPoints([
	{ id: "P1", name: "人民广场", a: { durationMin: 30, transfers: 1, fareYuan: 4 }, b: { durationMin: 28, transfers: 1, fareYuan: 4 } },
	{ id: "P2", name: "无数据", a: { durationMin: 20, transfers: 0, fareYuan: 2 }, b: null },
]);
assert.equal(partial.incomplete.length, 1);
assert.equal(partial.rows.length, 1);
passed("会合点事实计算：四维事实按输入序、帕累托标记、阈值警示、id 去重、数据不全");

// 3.5) 沿线走廊城市清单（纯函数，几何仅判合理性） --------------------------------
const bjCoord = { lng: 116.407, lat: 39.904 };
const shCoord = { lng: 121.473, lat: 31.23 };
const corridor = corridorCities(cityList, bjCoord, shCoord);
const corridorNames = corridor.hubs.map((hub) => hub.name);
// 京沪沿线含济南/徐州/南京/苏州。
for (const expected of ["济南市", "徐州市", "南京市", "苏州市"]) {
	assert.ok(corridorNames.includes(expected), `清单应含${expected}: ${corridorNames.join("、")}`);
}
// 端点城市（距 A/B 中心 50km 内）与高绕路城市（西安）不在清单中。
assert.ok(!corridorNames.includes("北京市") && !corridorNames.includes("上海市"));
assert.ok(!corridorNames.includes("西安市"));
// 按 A→B 投影位置升序（地理顺序，非合理性排名）。
assert.ok(corridorNames.indexOf("济南市") < corridorNames.indexOf("徐州市"));
assert.ok(corridorNames.indexOf("徐州市") < corridorNames.indexOf("南京市"));
// 未超上限时不抽样，返回结构带 total/sampled 元信息；只有事实字段、无评分。
assert.equal(corridor.sampled, false);
assert.equal(corridor.total, corridor.hubs.length);
assert.ok(corridor.hubs.every((hub) => hub.detourRatio <= 0.4));
for (const hub of corridor.hubs) {
	assert.equal("score" in hub, false, "清单城市不应带 score 评分字段");
}
// limit=2 截断改为首尾必保：A→B 顺序的首城（济南）与末城（苏州）保留。
const limited = corridorCities(cityList, bjCoord, shCoord, { limit: 2 });
assert.equal(limited.sampled, true);
assert.equal(limited.total, 4);
assert.equal(limited.hubs.length, 2);
assert.equal(limited.hubs[0]?.name, "济南市");
assert.equal(limited.hubs[1]?.name, "苏州市");
assert.ok(matchesCity(corridor.hubs[0]!, "济南"));
assert.ok(matchesCity(corridor.hubs[0]!, "0531"));
// matchesCity 无「市」尾/自治州城市：后缀剥离 + 前缀匹配 + 「州」尾 ≥3 字再剥一层。
assert.ok(matchesCity({ name: "恩施土家族苗族自治州", citycode: "0718", adcode: "422800" }, "恩施"));
assert.ok(matchesCity({ name: "恩施土家族苗族自治州", citycode: "0718", adcode: "422800" }, "恩施州"));
assert.ok(matchesCity({ name: "延边朝鲜族自治州", citycode: "0433", adcode: "222400" }, "延边"));
assert.ok(matchesCity({ name: "香港特别行政区", citycode: "0852", adcode: "810000" }, "香港"));
assert.ok(matchesCity({ name: "徐州市", citycode: "0516", adcode: "320300" }, "徐州市"));
// 2 字「州」尾城市不剥「州」：宿州不得误配宿迁。
assert.ok(!matchesCity({ name: "宿迁市", citycode: "0527", adcode: "321300" }, "宿州"));
assert.ok(matchesCity({ name: "宿州市", citycode: "0550", adcode: "341300" }, "宿州"));
// 精确匹配优先于前缀匹配；共用 citycode（长株潭 0731）按 adcode 去重均保留。
assert.equal(
	findMatchingCity(
		[
			{ name: "海南藏族自治州", citycode: "0974", adcode: "632500" },
			{ name: "海南市", citycode: "0999", adcode: "999900" },
		],
		"海南",
	)?.adcode,
	"999900",
);
const sharedCodeCorridor = corridorCities(
	cityList,
	{ lng: 112.5, lat: 28.8 },
	{ lng: 113.6, lat: 27.2 },
);
assert.ok(
	sharedCodeCorridor.hubs.some((hub) => hub.name === "长沙市") &&
		sharedCodeCorridor.hubs.some((hub) => hub.name === "株洲市"),
	"共用 citycode 的城市按 adcode 去重，沿线不应漏城",
);

// 均匀抽样：11 个沿线合成城市（t 递增；高绕路城市沿走廊法向偏移 0.9 度坐标、
// 不改变 A→B 投影 t），limit=5 → 首尾必保 + 中间 9 城按 t 均分 3 桶、每桶保留绕路比最小者。
// 高绕路城市索引（0 基）：廊2/廊4/廊6/廊7/廊8/廊10 → 桶1=[廊2,廊3,廊4] 选廊3，
// 桶2=[廊5,廊6,廊7] 选廊5，桶3=[廊8,廊9,廊10] 选廊9。
const abLng = shCoord.lng - bjCoord.lng;
const abLat = shCoord.lat - bjCoord.lat;
const abLen = Math.hypot(abLng, abLat);
const perpUnit = { lng: -abLat / abLen, lat: abLng / abLen };
const sampleTs = [0.06, 0.15, 0.24, 0.33, 0.42, 0.51, 0.6, 0.69, 0.78, 0.87, 0.94];
const highDetourIndexes = new Set([1, 3, 5, 6, 7, 9]);
const sampledList: CityInfo[] = sampleTs.map((t, index) => {
	const offsetDeg = highDetourIndexes.has(index) ? 0.9 : 0.001;
	return {
		name: `廊${index + 1}城`,
		citycode: String(900 + index),
		adcode: `9900${String(index).padStart(2, "0")}`,
		center: {
			lng: bjCoord.lng + abLng * t + perpUnit.lng * offsetDeg,
			lat: bjCoord.lat + abLat * t + perpUnit.lat * offsetDeg,
		},
		level: "city",
	};
});
const sampling = corridorCities(sampledList, bjCoord, shCoord, { limit: 5 });
assert.equal(sampling.total, 11);
assert.equal(sampling.sampled, true);
assert.equal(sampling.hubs.length, 5, "抽样后总数应等于 limit");
const sampledNames = sampling.hubs.map((hub) => hub.name);
assert.equal(sampledNames[0], "廊1城", "首城必保");
assert.equal(sampledNames[sampledNames.length - 1], "廊11城", "末城必保");
assert.ok(sampledNames.includes("廊3城"), `桶1 应保留绕路比最小的廊3城: ${sampledNames.join("、")}`);
assert.ok(!sampledNames.includes("廊2城") && !sampledNames.includes("廊4城"), "同桶高绕路城市应被抽样掉");
assert.ok(
	sampledNames.includes("廊5城") && !sampledNames.includes("廊6城") && !sampledNames.includes("廊7城"),
);
assert.ok(
	sampledNames.includes("廊9城") && !sampledNames.includes("廊8城") && !sampledNames.includes("廊10城"),
);
passed("沿线走廊城市：绕路比过滤 + 端点排除 + A→B 投影升序 + 超限均匀抽样（首尾必保、桶内绕路比最小者入选），无评分语义");

// 4) 工具端到端（注入 fake client） ----------------------------------------
const fake = new FakeAmap();
const ctx = {} as never;
const a = { lng: 116.316833, lat: 39.983872 };
const b = { lng: 116.367, lat: 39.933 };

const geoResult = resultOf(
	await createGeoLocateTool(fake).execute("g1", { address: "北京市海淀区中关村大街1号" }, undefined, undefined, ctx),
);
assert.equal(geoResult.isError, undefined);
assert.match(textOf(geoResult), /116\.316833,39\.983872/);
assert.match(textOf(geoResult), /citycode：010/);
assert.equal((geoResult.details.hits as unknown[]).length, 1);
assert.equal((geoResult.details.hits as Array<{ citycode: string }>)[0]?.citycode, "010");

const candidatesResult = resultOf(
	await createMeetingCandidatesTool(fake).execute("c1", { a, b }, undefined, undefined, ctx),
);
assert.equal(candidatesResult.isError, undefined);
assert.match(textOf(candidatesResult), /\[C1\] 中关村地铁站/);
assert.match(textOf(candidatesResult), /citycode：010/);
const aroundCall = fake.calls.find((call) => call.path === "/v3/place/around");
assert.equal(aroundCall?.params.extensions, "all");

const badTypes = resultOf(
	await createMeetingCandidatesTool(fake).execute(
		"c4",
		{ a, b, types: "150500,150700" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(badTypes.isError, true);
assert.match(textOf(badTypes), /竖线/);

const badCoord = resultOf(
	await createMeetingCandidatesTool(fake).execute(
		"c2",
		{ a: [116, 39], b } as never,
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(badCoord.isError, true);
assert.match(textOf(badCoord), /必须是 \{lng,lat\} 对象/);

// 清单模式：跨城 + 未传 city/center → 沿线城市事实清单，零 /v5、零 POI 检索。
const listFake = new FakeAmap();
const listResult = resultOf(
	await createMeetingCandidatesTool(listFake).execute(
		"c6",
		{ a: bjCoord, b: shCoord },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(listResult.isError, undefined);
const listText = textOf(listResult);
assert.match(listText, /A→B 沿线候选城市（绕路比 ≤0\.4，按 A→B 位置排序，共 4 个）/);
assert.match(listText, /徐州市/);
assert.match(listText, /绕路比/);
assert.match(listText, /挑选或补充你知识中的枢纽城市（2~6 个）/);
assert.match(listText, /绕路比\/失衡度仅作合理性参考/);
assert.match(listText, /不打分不排序/);
assert.equal(
	listFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	0,
	"清单模式不应发起 /v5 探测",
);
assert.equal(
	listFake.calls.filter((call) => call.path === "/v3/place/around").length,
	0,
	"清单模式不应发起 POI 检索",
);
const listHubs = listResult.details.hubs as Array<{
	name: string;
	citycode: string;
	detourRatio: number;
	imbalance: number;
	center: { lng: number };
}>;
assert.ok(Array.isArray(listHubs) && listHubs.length === 4);
assert.equal(listResult.details.sampled, false);
assert.equal(listResult.details.total, 4);
assert.equal(listHubs[0]?.name, "济南市");
const listNames = listHubs.map((hub) => hub.name);
assert.ok(listNames.indexOf("济南市") < listNames.indexOf("徐州市"));
assert.ok(listNames.indexOf("徐州市") < listNames.indexOf("南京市"));
assert.ok(!listNames.includes("西安市"));
assert.ok(listHubs.every((hub) => hub.detourRatio <= 0.4));
passed("跨城清单模式：不传 city 返回沿线事实清单，零探测零 POI，含圈定指引");

// 多城探测：city 逗号分隔 2 城 → 每城 2 次 /v5 + 直达腿 2 次 /v5，返回全量对比表——
// 不打分、不排序、不自动选城，本轮不生成候选点；附「直达参考」事实行。
const probeFake = new FakeAmap();
const multiResult = resultOf(
	await createMeetingCandidatesTool(probeFake).execute(
		"c7",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(multiResult.isError, undefined);
const multiText = textOf(multiResult);
assert.equal(
	probeFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	6,
	"2 城探测 4 次 /v5 + 直达腿 2 次 /v5 = 6 次",
);
// 全量对比表：按提名顺序（徐州在济南前）列出，含时间差/最长单程事实列与绕路比参考；
// 时长为城际段口径（表头注明）。
assert.match(multiText, /会合城市探测/);
assert.match(multiText, /时长为城际段/);
assert.match(multiText, /徐州市（徐州站）：/);
assert.match(multiText, /济南市（济南站）：/);
assert.ok(
	multiText.indexOf("徐州市（徐州站）：") < multiText.indexOf("济南市（济南站）："),
	"对比表应按提名顺序排列（不打分不排序）",
);
assert.ok(!multiText.includes("（已选）"), "不打分不选城：不应有「（已选）」标记");
assert.ok(!multiText.includes("★"), "不应有推荐/直达评判类标记");
// 徐州 180/150 → 时间差 30 分钟、最长单程 3 小时；济南 120/300 → 时间差 3 小时、最长单程 5 小时。
assert.match(multiText, /徐州市（徐州站）：.*时间差 30分钟 \/ 最长单程 3小时/);
assert.match(multiText, /济南市（济南站）：.*时间差 3小时 \/ 最长单程 5小时/);
assert.match(multiText, /绕路比/);
// 直达参考：两条腿都如实列出，时长取城际段（rail 分段之和）、全程附在括号里；
// 快慢由 LLM 与对比表自行判断。
assert.match(multiText, /直达参考/);
assert.match(multiText, /A→上海市（上海站） 城际 40分钟（全程 50分钟）\/¥140\.0/);
assert.match(multiText, /B→北京市（北京站） 城际 9小时50分钟（全程 10小时）\/¥560\.0/);
// 指引：不打分不选城，选定后以单城 city 重调。
assert.match(multiText, /不打分、不排序、不自动选城/);
assert.match(multiText, /以单城 city 重调本工具/);
// 本轮不生成候选点：除站点检索（offset=25）外无 POI 检索。
assert.equal(
	probeFake.calls.filter((call) => call.path === "/v3/place/around" && String(call.params.offset) !== "25").length,
	0,
	"多城探测只返回对比表，不应发起最终候选点 POI 检索",
);
// 站点检索（offset=25 分流）：两座提名城市 + 直达腿两端城市各 1 次，types=150400（火车站类型码）、radius=50000。
const stationCalls = probeFake.calls.filter(
	(call) => call.path === "/v3/place/around" && String(call.params.offset) === "25",
);
assert.equal(stationCalls.length, 4, "两座提名城市 + 直达腿两端城市应各发起 1 次火车站检索");
assert.deepEqual(
	// 默认 sort 按 UTF-16 码元排序：「上」(U+4E0A) < 「北」(U+5317) < 「徐」(U+5F90) < 「济」(U+6D4E)。
	stationCalls.map((call) => String(call.params.city)).sort(),
	["上海市", "北京市", "徐州市", "济南市"],
);
assert.equal(stationCalls[0]?.params.types, "150200");
assert.equal(stationCalls[0]?.params.keywords, undefined);
assert.equal(stationCalls[0]?.params.radius, 50000);
const multiProbes = multiResult.details.probes as Array<{
	name: string;
	citycode: string;
	stationName: string | null;
	legA: { durationMin: number } | null;
	legB: { durationMin: number } | null;
	legAIntercityMin: number | null;
	legBIntercityMin: number | null;
	detourRatio: number;
}>;
assert.equal(multiProbes.length, 2);
assert.equal(multiProbes[0]?.name, "徐州市");
assert.equal(multiProbes[0]?.stationName, "徐州站");
assert.equal(multiProbes[0]?.legA?.durationMin, 190, "legA.durationMin 为全程（190 = 市内 10 + 城际 180）");
assert.equal(multiProbes[0]?.legAIntercityMin, 180, "城际段 = rail 分段之和");
assert.equal(multiProbes[0]?.legBIntercityMin, 150);
assert.equal(multiProbes[1]?.name, "济南市");
assert.equal(multiProbes[1]?.stationName, "济南站");
assert.equal(multiProbes[1]?.legAIntercityMin, 120);
assert.equal(multiProbes[1]?.legBIntercityMin, 300);
const directLegs = multiResult.details.directLegs as {
	aToB: {
		toCity: string;
		citycode: string;
		stationName: string | null;
		leg: { durationMin: number; fareYuan: number | null } | null;
		intercityDurationMin: number | null;
	} | null;
	bToA: { toCity: string; leg: { durationMin: number } | null; intercityDurationMin: number | null } | null;
};
assert.equal(directLegs.aToB?.toCity, "上海市");
assert.equal(directLegs.aToB?.citycode, "021");
assert.equal(directLegs.aToB?.stationName, "上海站");
assert.equal(directLegs.aToB?.leg?.durationMin, 50);
assert.equal(directLegs.aToB?.leg?.fareYuan, 140);
assert.equal(directLegs.aToB?.intercityDurationMin, 40, "城际段 = rail 分段之和（50 全程 − 10 市内）");
assert.equal(directLegs.bToA?.leg?.durationMin, 600);
assert.equal(directLegs.bToA?.intercityDurationMin, 590);
passed(
	"多城探测：6 次 /v5（含 2 条直达腿）+ 4 次站点检索，返回全量对比表（提名序、含时间差/最长单程/直达参考）不打分不选城不生成候选点",
);

// 回归：多城探测固定「A/B→各城火车站」口径，keywords/types 传了必须有提示、不能静默忽略；
// 端点 citycode 未命中行政区划时兜底城市以坐标显示，不把 citycode 当城名输出（b_citycode=0999）。
const hintFake = new FakeAmap();
const hintResult = resultOf(
	await createMeetingCandidatesTool(hintFake).execute(
		"c7b",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市", keywords: "商场", types: "150500", b_citycode: "0999" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(hintResult.isError, undefined);
assert.match(textOf(hintResult), /keywords\/types 不参与探测/);
assert.match(textOf(hintResult), /A→坐标 121\.473000,31\.230000/);
assert.ok(!textOf(hintResult).includes("A→0999"), "兜底端点城市不显示 citycode");
assert.match(textOf(hintResult), /B→北京市（北京站）/);
passed("多城探测 keywords/types 忽略有提示；端点兜底城市以坐标显示、不显示 citycode");

// 直达参考只给事实：A→上海直达腿改用 500 分钟慢车 fixture 时照常列出（城际口径不变：
// 城际 490 分钟，快慢由 LLM 与上表对比判断），不再有「★ 直达提示」类评判，也无 directOption 字段。
const slowFake = new FakeAmap({ directABSlow: true });
const slowResult = resultOf(
	await createMeetingCandidatesTool(slowFake).execute(
		"c13",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(slowResult.isError, undefined);
const slowText = textOf(slowResult);
assert.ok(!slowText.includes("★ 直达提示"), "不应再有直达评判提示");
assert.match(slowText, /A→上海市（上海站） 城际 8小时10分钟（全程 8小时20分钟）\/¥140\.0/);
assert.match(slowText, /B→北京市（北京站） 城际 9小时50分钟（全程 10小时）\/¥560\.0/);
assert.equal(
	slowFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	6,
	"直达参考路径仍探测了直达腿（2 城 4 次 + 直达 2 次）",
);
assert.equal(
	slowFake.calls.filter((call) => call.path === "/v3/place/around" && String(call.params.offset) !== "25").length,
	0,
	"多城探测不生成候选点",
);
passed("直达参考只给事实：慢车直达腿照常列出，无评判提示、不生成候选点");

// 高绕路不拦截：LLM 提名西安（绕路比 >0.4）照常探测，仅标「绕路明显」警示；
// 对比表按提名顺序全量列出（徐州在前），不选城、不生成候选点。
const detourFake = new FakeAmap();
const detourResult = resultOf(
	await createMeetingCandidatesTool(detourFake).execute(
		"c8",
		{ a: bjCoord, b: shCoord, city: "徐州市,西安市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(detourResult.isError, undefined);
const detourText = textOf(detourResult);
assert.equal(
	detourFake.calls.filter(
		(call) => call.path === "/v5/direction/transit/integrated" && String(call.params.city2) === "029",
	).length,
	2,
	"西安应被探测（city2=029，两条腿）",
);
assert.match(detourText, /⚠ 绕路明显/);
assert.match(detourText, /徐州市（徐州站）：/);
assert.match(detourText, /西安市（西安站）：/);
assert.ok(!detourText.includes("（已选）"), "不打分不选城：不应有「（已选）」标记");
assert.equal(
	detourFake.calls.filter((call) => call.path === "/v3/place/around" && String(call.params.offset) !== "25").length,
	0,
	"多城探测不生成候选点",
);
passed("高绕路提名不拦截：西安照常探测并标警示，对比表全量列出、判断权在 LLM");

// 全部探测失败：errorResult 逐城列原因，不做几何回退，无 POI 检索。
const failFake = new FakeAmap({ failTransit: true });
const failResult = resultOf(
	await createMeetingCandidatesTool(failFake).execute(
		"c9",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(failResult.isError, true);
const failText = textOf(failResult);
assert.match(failText, /徐州市：A→C 查询失败（模拟公交查询失败） \/ B→C 查询失败（模拟公交查询失败）/);
assert.match(failText, /济南市：A→C 查询失败（模拟公交查询失败） \/ B→C 查询失败（模拟公交查询失败）/);
assert.match(failText, /改提名其他沿线枢纽城市/);
assert.equal(
	failFake.calls.filter(
		(call) => call.path === "/v3/place/around" && String(call.params.offset) !== "25",
	).length,
	0,
	"全失败时不应发起最终候选点 POI 检索（站点检索除外）",
);
passed("探测全失败：errorResult 逐城列原因并提示改提名，无几何回退");

// 多城含未知城市：跳过并警告，剩 1 城按显式单城语义处理（不探测）。
const unknownFake = new FakeAmap();
const unknownResult = resultOf(
	await createMeetingCandidatesTool(unknownFake).execute(
		"c10",
		{ a: bjCoord, b: shCoord, city: "徐州市,不存在的城" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(unknownResult.isError, undefined);
const unknownText = textOf(unknownResult);
assert.match(unknownText, /城市「不存在的城」在行政区划数据中找不到，已跳过/);
assert.equal(
	unknownFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	0,
	"剩 1 城按单城语义，不应探测",
);
const unknownAround = unknownFake.calls.filter((call) => call.path === "/v3/place/around").at(-1);
assert.equal(unknownAround?.params.city, "徐州市");
passed("多城含未知城市：跳过并警告，剩 1 城按显式单城语义");

// 超上限：7 个城市拒绝。
const overLimit = resultOf(
	await createMeetingCandidatesTool(new FakeAmap()).execute(
		"c11",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市,南京市,苏州市,西安市,北京市,上海市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(overLimit.isError, true);
assert.match(textOf(overLimit), /最多支持 6 个城市/);
passed("超上限：7 城拒绝并提示上限 6 城");

// 回归：显式单城点名即用，不探测；全量行政区划反查不受绕路比过滤。
const singleFake = new FakeAmap();
const singleResult = resultOf(
	await createMeetingCandidatesTool(singleFake).execute(
		"c12",
		{ a: bjCoord, b: shCoord, city: "徐州市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(singleResult.isError, undefined);
assert.match(textOf(singleResult), /会合城市：徐州市/);
assert.equal(
	singleFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	0,
	"显式单城不应探测",
);
const singleAround = singleFake.calls.filter((call) => call.path === "/v3/place/around").at(-1);
assert.equal(singleAround?.params.city, "徐州市");
// 跨城结论精确到城市级：单城候选输出为参考清单指引，不再引导逐候选 transit_leg + rank。
assert.match(textOf(singleResult), /参考清单：跨城结论精确到城市级/);
assert.ok(
	!textOf(singleResult).includes("下一步：对每个候选分别调用 transit_leg"),
	"跨城单城不引导逐候选算腿",
);
passed("回归：显式单城点名即用不探测；跨城单城候选为参考清单指引；近距离中点模式照常");

// 近距离多城：city 2 城但 A/B 相距仅 ~42km，也应强制进入探测路径（此前被静默丢弃走中点模式）。
// A/B 同在北京 → 端点同城跳过直达腿：2 城 × 2 腿 = 4 次 /v5；返回对比表、不生成候选点。
const nearMultiFake = new FakeAmap();
const nearMultiResult = resultOf(
	await createMeetingCandidatesTool(nearMultiFake).execute(
		"c14",
		{ a: { lng: 116.316833, lat: 39.983872 }, b: { lng: 116.7, lat: 39.75 }, city: "徐州市,济南市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(nearMultiResult.isError, undefined);
assert.equal(
	nearMultiFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	4,
	"近距离多城也应探测：2 城 × 2 腿；A/B 同城无直达腿",
);
assert.equal(
	nearMultiFake.calls.filter((call) => call.path === "/v3/place/around" && String(call.params.offset) === "25")
		.length,
	2,
	"只检索两座提名城市的火车站（端点同城，无直达腿站点检索）",
);
const nearMultiText = textOf(nearMultiResult);
assert.match(nearMultiText, /会合城市探测/);
assert.match(nearMultiText, /徐州市（徐州站）：/);
assert.match(nearMultiText, /济南市（济南站）：/);
assert.ok(!nearMultiText.includes("直达参考"), "端点同城时不应有直达参考");
assert.equal(
	nearMultiFake.calls.filter((call) => call.path === "/v3/place/around" && String(call.params.offset) !== "25").length,
	0,
	"多城探测不生成候选点：无最终 POI 检索",
);
passed("近距离多城 city 强制进入探测路径（不再静默丢弃走中点模式），返回对比表不生成候选点");

// center 与多城 city 互斥：显式报参数错误，而不是静默丢弃 center。
const centerMulti = resultOf(
	await createMeetingCandidatesTool(new FakeAmap()).execute(
		"c15",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市", center: { lng: 117.184811, lat: 34.261792 } },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(centerMulti.isError, true);
assert.match(textOf(centerMulti), /互斥/);
passed("center 与多城 city 互斥：显式报参数错误");

// 提名城市按解析后的 citycode 去重：「徐州,徐州市」是同一座城，按单城点名处理，不重复探测。
const aliasFake = new FakeAmap();
const aliasResult = resultOf(
	await createMeetingCandidatesTool(aliasFake).execute(
		"c16",
		{ a: bjCoord, b: shCoord, city: "徐州,徐州市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(aliasResult.isError, undefined);
assert.equal(
	aliasFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	0,
	"去重后只剩 1 城，按单城点名语义不探测",
);
assert.match(textOf(aliasResult), /会合城市：徐州市/);
// 共用 citycode 的不同城市（长沙/株洲 0731）应按 adcode 保留为两城探测，不误合并为单城。
const sharedCodeProbeFake = new FakeAmap();
const sharedCodeProbeResult = resultOf(
	await createMeetingCandidatesTool(sharedCodeProbeFake).execute(
		"c16b",
		{ a: bjCoord, b: shCoord, city: "长沙市,株洲市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(sharedCodeProbeResult.isError, undefined);
assert.match(textOf(sharedCodeProbeResult), /长沙市（长沙站）：/);
assert.match(textOf(sharedCodeProbeResult), /株洲市（株洲站）：/);
passed("提名城市按 adcode 去重：别名重复（徐州/徐州市）视为同城，共用 citycode（长沙/株洲）保留两城探测");

// a_citycode 覆盖最近城市推断：A 坐标在北京，但显式指定出发城市为徐州（0516），
// 探测 A 腿的 origin_citycode 应为 0516 而不是推断出的 010。
const cityCodeFake = new FakeAmap();
const cityCodeResult = resultOf(
	await createMeetingCandidatesTool(cityCodeFake).execute(
		"c17",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市", a_citycode: "0516" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(cityCodeResult.isError, undefined);
assert.equal(
	cityCodeFake.calls.filter((call) => call.path === "/v5/direction/transit/integrated").length,
	6,
	"2 城 4 腿 + 直达 2 腿（a_citycode=0516 与 B 城上海不同城）",
);
assert.ok(
	cityCodeFake.calls.some(
		(call) =>
			call.path === "/v5/direction/transit/integrated" &&
			call.params.city1 === "0516" &&
			String(call.params.origin ?? "").startsWith("116.407"),
	),
	"A 腿出发城市应是显式指定的 0516",
);
const badEndpointCode = resultOf(
	await createMeetingCandidatesTool(new FakeAmap()).execute(
		"c18",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市", a_citycode: "北京市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(badEndpointCode.isError, true);
assert.match(textOf(badEndpointCode), /只认 citycode/);
passed("a_citycode 覆盖最近城市推断：A 腿 origin_citycode 用显式 citycode；城市名被硬校验拒绝");

// 探测失败原因为并发限流（10021）时：失败行带原因，指引是「稍后重试」而不是「改提名城市」。
const rateLimitResult = resultOf(
	await createMeetingCandidatesTool(new RateLimitFake()).execute(
		"c19",
		{ a: bjCoord, b: shCoord, city: "徐州市,济南市" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(rateLimitResult.isError, true);
const rateLimitText = textOf(rateLimitResult);
assert.match(rateLimitText, /A→C 查询失败（高德接口错误 10021/);
assert.match(rateLimitText, /稍后用相同 city 重试/);
assert.ok(!rateLimitText.includes("改提名其他沿线枢纽城市"), "限流失败不应引导改提名城市");
passed("探测失败原因透出（保留高德 code/message）：限流失败引导稍后重试而非改提名城市");

const transitResult = resultOf(
	await createTransitLegTool(fake).execute(
		"t1",
		{ origin: a, destination: b, origin_citycode: "010", destination_citycode: "010" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(transitResult.isError, undefined);
assert.match(textOf(transitResult), /同城/);
assert.match(textOf(transitResult), /耗时 32分钟/);
assert.match(textOf(transitResult), /duration_min=32/);
// 同城方案无 rail 分段：城际为 null，保持全程口径。
const sameCityDetails = transitResult.details as { intercityDurationMin: number | null };
assert.equal(sameCityDetails.intercityDurationMin, null, "同城方案城际段为 null（保持全程口径）");
// 会合城市探测也在打 /v5 接口，这里只取同城 transit_leg 的那次调用。
const sameCityCall = fake.calls.find(
	(call) => call.path === "/v5/direction/transit/integrated" && String(call.params.city2) === "010",
);
// 官方要求 city2 必填，同城也要传。
assert.equal(sameCityCall?.params.city1, "010");
assert.equal(sameCityCall?.params.city2, "010");
assert.equal(sameCityCall?.params.AlternativeRoute, 3);
assert.equal(sameCityCall?.params.strategy, 0);

const badCityCode = resultOf(
	await createTransitLegTool(fake).execute(
		"t3",
		{ origin: a, destination: b, origin_citycode: "北京市", destination_citycode: "010" },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(badCityCode.isError, true);
assert.match(textOf(badCityCode), /只认 citycode/);

const subwayMapMode = resultOf(
	await createTransitLegTool(fake).execute(
		"t4",
		{ origin: a, destination: b, origin_citycode: "010", destination_citycode: "010", strategy: 6 },
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(subwayMapMode.isError, true);
assert.match(textOf(subwayMapMode), /地铁图模式/);

const crossResult = resultOf(
	await createTransitLegTool(fake).execute(
		"t2",
		// 跨城 transit_leg（北京→上海）：命中 fake 的直达腿分支（同 directABFixture），
		// 验证跨城方案的主方案/排序提示为城际口径。
		{ origin: bjCoord, destination: shCoord, origin_citycode: "010", destination_citycode: "021" },
		undefined,
		undefined,
		ctx,
	),
);
assert.match(textOf(crossResult), /跨城/);
// 跨城方案只显示城际部分：directABFixture 全程 50 = 市内 10 + 城际 40，
// 主方案显示「城际 40分钟（全程 50分钟）」、要点只列铁路分段（市内地铁段省略），
// 口径行明确告知 LLM，排序提示 duration_min 取城际值。
assert.match(textOf(crossResult), /城际 40分钟（全程 50分钟）/);
assert.ok(!textOf(crossResult).includes("地铁1号线"), "城际口径下市内通勤分段不显示");
assert.match(textOf(crossResult), /- 铁路 京沪高铁/);
assert.match(textOf(crossResult), /线路：京沪高铁/);
assert.match(textOf(crossResult), /口径：跨城方案只显示城际部分/);
assert.match(textOf(crossResult), /duration_min=40/);
const crossDetails = crossResult.details as {
	intercityDurationMin: number | null;
	leg: { durationMin: number };
};
assert.equal(crossDetails.intercityDurationMin, 40, "城际段 = rail 分段之和（50 全程 − 10 市内）");
assert.equal(crossDetails.leg.durationMin, 50, "details.leg 保留全程口径");
const crossCall = fake.calls
	.filter((call) => call.path === "/v5/direction/transit/integrated")
	.at(-1);
assert.equal(crossCall?.params.city2, "021");

const rankResult = resultOf(
	await createRankPointsTool().execute(
		"r1",
		{
			points: [
				{
					id: "C1",
					name: "人民广场",
					a: { duration_min: 32, transfers: 1, fare_yuan: 5 },
					b: { duration_min: 28, transfers: 1, fare_yuan: 3 },
				},
				{
					id: "C2",
					name: "火车站",
					a: { duration_min: 70, transfers: 3, fare_yuan: 6 },
					b: { duration_min: 20, transfers: 3, fare_yuan: null },
				},
			],
		},
		undefined,
		undefined,
		ctx,
	),
);
assert.equal(rankResult.isError, undefined);
assert.match(textOf(rankResult), /候选 \| A→C \| B→C \| 时间差/);
assert.match(textOf(rankResult), /不打分、不排序/);
assert.match(textOf(rankResult), /◆帕累托/);
assert.match(textOf(rankResult), /费用未知/);
assert.match(textOf(rankResult), /时间不均衡（相差 50分钟）/);
// C1（gap 4/单程 32/换乘 2/费用 8）全面优于 C2（gap 50/单程 70/换乘 6/费用未知）→ C2 非帕累托。
const rankRows = rankResult.details.rows as Array<{ id: string; gapMin: number; fareYuan: number | null; pareto: boolean }>;
assert.deepEqual(rankRows.map((row) => row.id), ["C1", "C2"], "事实行按输入顺序输出");
assert.equal(rankRows[0]?.gapMin, 4);
assert.equal(rankRows[0]?.fareYuan, 8);
assert.equal(rankRows[0]?.pareto, true);
assert.equal(rankRows[1]?.pareto, false);
assert.equal(rankRows[1]?.fareYuan, null);
passed("工具端到端：geo → candidates → transit（同城/跨城）→ rank 事实表，错误路径返回中文摘要");

// 5) 缺 Key 与 HTTP 错误映射 ----------------------------------------------
const savedKey = process.env.AMAP_KEY;
delete process.env.AMAP_KEY;
try {
	const missingKey = resultOf(
		await createGeoLocateTool().execute("k1", { address: "杭州市西湖区文三路" }, undefined, undefined, ctx),
	);
	assert.equal(missingKey.isError, true);
	assert.match(textOf(missingKey), /AMAP_KEY/);
} finally {
	if (savedKey !== undefined) process.env.AMAP_KEY = savedKey;
}

let invalidKeyCalls = 0;
const http = new AmapHttp({
	key: "dummy",
	minIntervalMs: 0,
	fetchImpl: async () => {
		invalidKeyCalls += 1;
		return new Response(JSON.stringify({ status: "0", info: "INVALID_USER_KEY", infocode: "10001" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	},
});
await assert.rejects(
	() => http.get("/v3/geocode/geo", { address: "x" }),
	(err: unknown) =>
		err instanceof AmapError && err.code === "10001" && /AMAP_KEY/.test(err.message),
);
assert.equal(invalidKeyCalls, 1, "不可重试的业务错误（10001）应立即抛出，不重试");

// 10021（CUQPS 并发超限）属于可重试限流错误：第一次限流、第二次成功，共尝试 2 次。
let rateLimitedCalls = 0;
const retryHttp = new AmapHttp({
	key: "dummy",
	minIntervalMs: 0,
	fetchImpl: async () => {
		rateLimitedCalls += 1;
		if (rateLimitedCalls === 1) {
			return new Response(
				JSON.stringify({ status: "0", info: "CUQPS_HAS_EXCEEDED_THE_LIMIT", infocode: "10021" }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(JSON.stringify({ status: "1", info: "OK", infocode: "10000" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	},
});
const retryJson = await retryHttp.get<{ status: string }>("/v3/geocode/geo", { address: "x" });
assert.equal(retryJson.status, "1");
assert.equal(rateLimitedCalls, 2, "10021 应自动退避重试一次后成功");

// 持续 10021：最多尝试 3 次后抛出，且提示为并发超限（不再误映射为坐标非法）。
let alwaysLimitedCalls = 0;
const alwaysLimitedHttp = new AmapHttp({
	key: "dummy",
	minIntervalMs: 0,
	fetchImpl: async () => {
		alwaysLimitedCalls += 1;
		return new Response(
			JSON.stringify({ status: "0", info: "CUQPS_HAS_EXCEEDED_THE_LIMIT", infocode: "10021" }),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	},
});
await assert.rejects(
	() => alwaysLimitedHttp.get("/v3/geocode/geo", { address: "x" }),
	(err: unknown) =>
		err instanceof AmapError && err.code === "10021" && /并发请求超限/.test(err.message),
);
assert.equal(alwaysLimitedCalls, 3, "限流错误最多尝试 3 次");
// AbortSignal 在限速等待期间应立即中断，而不是等待完整个限速/退避窗口。
const abortHttp = new AmapHttp({
	key: "dummy",
	minIntervalMs: 5_000,
	fetchImpl: async () =>
		new Response(JSON.stringify({ status: "1", info: "OK", infocode: "10000" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
});
await abortHttp.get("/v3/geocode/geo", { address: "first" });
const abortController = new AbortController();
setTimeout(() => abortController.abort(), 20);
await assert.rejects(
	() => abortHttp.get("/v3/geocode/geo", { address: "second" }, abortController.signal),
	(err: unknown) => err instanceof AmapError && err.code === "ABORTED",
);
passed("缺 AMAP_KEY 返回 missing_key；10001 立即抛出；10021 退避重试（最多 3 次）且提示并发超限；支持等待期中断");

console.log("\n全部冒烟测试通过。");
