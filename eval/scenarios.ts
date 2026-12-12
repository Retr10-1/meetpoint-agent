/**
 * Eval 场景集：每个场景 = 一句用户请求 + 一个确定性的高德模拟世界。
 *
 * 跨城场景共用同一套 BJ↔SH 事实：徐州均衡/最快、南京最便宜、济南偏慢，
 * 不同偏好应得出不同答案——这正是「工具只给事实、偏好判断交给 LLM」的评测点。
 * 近距离场景验证逐候选算腿 + 事实对比表的完整链路；direct/failure 验证直达参考与失败不编造。
 */
import type { CityInfo, Coord } from "../src/domain/types.ts";
import type { LegSpec, RideSpec, WorldConfig } from "./world.ts";
import { nearFactsOf, hubFactsOf } from "./world.ts";

export type Preference = "simultaneous" | "time" | "money" | "transfers" | "direct" | "none";
export type Expectation = "city" | "near" | "direct" | "failure";

export interface Scenario {
	id: string;
	title: string;
	prompt: string;
	expectation: Expectation;
	preference: Preference;
	world: WorldConfig;
}

function city(
	name: string,
	citycode: string,
	adcode: string,
	center: Coord,
	level: "city" | "province" = "city",
): CityInfo {
	return { name, citycode, adcode, center, level };
}

function ride(
	mode: RideSpec["mode"],
	minutes: number,
	fareYuan: number,
	line: string,
	fromStop: string,
	toStop: string,
): RideSpec {
	return { mode, minutes, fareYuan, line, fromStop, toStop };
}

const BEIJING = city("北京市", "010", "110000", { lng: 116.407526, lat: 39.90403 }, "province");
const SHANGHAI = city("上海市", "021", "310000", { lng: 121.473701, lat: 31.230416 }, "province");
const TIANJIN = city("天津市", "022", "120000", { lng: 117.200983, lat: 39.084158 }, "province");
const JINAN = city("济南市", "0531", "370100", { lng: 117.120128, lat: 36.652069 });
const XUZHOU = city("徐州市", "0516", "320300", { lng: 117.184811, lat: 34.261792 });
const NANJING = city("南京市", "025", "320100", { lng: 118.796877, lat: 32.060255 });
const SUZHOU = city("苏州市", "0512", "320500", { lng: 120.585316, lat: 31.298886 });
const HANGZHOU = city("杭州市", "0571", "330100", { lng: 120.15507, lat: 30.274084 });
const LANGFANG = city("廊坊市", "0316", "131000", { lng: 116.683752, lat: 39.538047 });

/** 跨城世界：A 北京西站、B 上海虹桥站。 */
const CROSS_WORLD: WorldConfig = {
	id: "bj-sh",
	endpoints: {
		a: {
			name: "北京西站",
			address: "北京市丰台区北京西站",
			location: { lng: 116.321, lat: 39.895 },
			city: BEIJING,
			district: "丰台区",
		},
		b: {
			name: "上海虹桥站",
			address: "上海市闵行区上海虹桥站",
			location: { lng: 121.32, lat: 31.197 },
			city: SHANGHAI,
			district: "闵行区",
		},
	},
	cities: [BEIJING, SHANGHAI, JINAN, XUZHOU, NANJING, SUZHOU],
	hubs: [
		{
			city: XUZHOU,
			// 城际 180 / 150：时间差 30（与南京并列最优），最长单程 180（唯一最优）。
			fromA: {
				rides: [
					ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
					ride("rail", 180, 315, "京沪高铁", "北京南", "徐州东"),
				],
			},
			fromB: {
				rides: [
					ride("subway", 10, 4, "地铁10号线", "虹桥火车站", "上海虹桥站"),
					ride("rail", 150, 275, "京沪高铁", "上海虹桥", "徐州东"),
				],
			},
		},
		{
			city: NANJING,
			// 城际 240 / 210：时间差 30（与徐州并列最优），总费用最低（522）。
			fromA: {
				rides: [
					ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
					ride("rail", 120, 223, "京沪高铁", "北京南", "南京南"),
					ride("rail", 120, 56, "宁启铁路", "南京南", "南京站"),
				],
			},
			fromB: {
				rides: [
					ride("subway", 10, 4, "地铁10号线", "虹桥火车站", "上海虹桥站"),
					ride("rail", 210, 235, "京沪高铁", "上海虹桥", "南京南"),
				],
			},
		},
		{
			city: JINAN,
			// 城际 120 / 300：B 方向明显偏慢，用于验证「不看几何、看事实」。
			fromA: {
				rides: [
					ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
					ride("rail", 120, 180, "京沪高铁", "北京南", "济南西"),
				],
			},
			fromB: {
				rides: [
					ride("subway", 10, 4, "地铁10号线", "虹桥火车站", "上海虹桥站"),
					ride("rail", 150, 200, "京沪高铁", "上海虹桥", "济南西"),
					ride("rail", 150, 215, "胶济客专", "济南西", "济南站"),
				],
			},
		},
		{
			city: SUZHOU,
			// 城际 150 / 200：不差，但时间/费用/换乘都不是最优，用于制造干扰项。
			fromA: {
				rides: [
					ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
					ride("rail", 80, 120, "京沪高铁", "北京南", "苏州北"),
					ride("rail", 70, 140, "沪宁城际", "苏州北", "苏州站"),
				],
			},
			fromB: {
				rides: [
					ride("subway", 10, 4, "地铁10号线", "虹桥火车站", "上海虹桥站"),
					ride("rail", 200, 280, "京沪高铁", "上海虹桥", "苏州北"),
				],
			},
		},
	],
	direct: {
		// 直达参考：A→上海 城际 270，B→北京 城际 280；均慢于徐州方案，不应被推荐。
		aToB: {
			rides: [
				ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
				ride("rail", 270, 549, "京沪高铁", "北京南", "上海虹桥"),
			],
		},
		bToA: {
			rides: [
				ride("subway", 10, 4, "地铁10号线", "虹桥火车站", "上海虹桥站"),
				ride("rail", 280, 549, "京沪高铁", "上海虹桥", "北京南"),
			],
		},
	},
};

/** 近距离世界：A 西湖文化广场、B 滨江区政府，均在杭州。 */
const NEAR_WORLD: WorldConfig = {
	id: "hangzhou-near",
	endpoints: {
		a: {
			name: "西湖文化广场",
			address: "杭州市拱墅区西湖文化广场",
			location: { lng: 120.161, lat: 30.281 },
			city: HANGZHOU,
			district: "拱墅区",
		},
		b: {
			name: "滨江区政府",
			address: "杭州市滨江区滨江区政府",
			location: { lng: 120.212, lat: 30.208 },
			city: HANGZHOU,
			district: "滨江区",
		},
	},
	cities: [HANGZHOU],
	hubs: [],
	near: {
		candidates: [
			{
				id: "C1",
				name: "龙翔桥站",
				location: { lng: 120.162, lat: 30.253 },
				district: "上城区",
				// A 25 分钟 / B 30 分钟：时间差 5 分钟，唯一最优。
				fromA: {
					rides: [
						ride("subway", 10, 2, "地铁1号线", "西湖文化广场", "武林广场"),
						ride("subway", 15, 2, "地铁1号线", "武林广场", "龙翔桥"),
					],
				},
				fromB: { rides: [ride("subway", 30, 4, "地铁4号线", "滨江区政府", "龙翔桥")] },
			},
			{
				id: "C2",
				name: "武林广场站",
				location: { lng: 120.168, lat: 30.272 },
				district: "拱墅区",
				// A 18 / B 38：时间差 20，但双方均直达（总换乘 0），是「少换乘」的最优解。
				fromA: { rides: [ride("subway", 18, 3, "地铁1号线", "西湖文化广场", "武林广场")] },
				fromB: { rides: [ride("subway", 38, 5, "地铁4号线", "滨江区政府", "武林广场")] },
			},
			{
				id: "C3",
				name: "江陵路站",
				location: { lng: 120.211, lat: 30.211 },
				district: "滨江区",
				// A 35 / B 15：时间差 20，A 方向需换乘 1 次。
				fromA: {
					rides: [
						ride("subway", 20, 2, "地铁1号线", "西湖文化广场", "定安路"),
						ride("subway", 15, 3, "地铁1号线", "定安路", "江陵路"),
					],
				},
				fromB: { rides: [ride("subway", 15, 3, "地铁4号线", "滨江区政府", "江陵路")] },
			},
		],
	},
};

/** 直达世界：A 北京西站、B 天津站；廊坊会合（A 50 / B 45）慢于直达（A 35 / B 40）。 */
const DIRECT_WORLD: WorldConfig = {
	id: "bj-tj-direct",
	endpoints: {
		a: {
			name: "北京西站",
			address: "北京市丰台区北京西站",
			location: { lng: 116.321, lat: 39.895 },
			city: BEIJING,
			district: "丰台区",
		},
		b: {
			name: "天津站",
			address: "天津市河北区天津站",
			location: { lng: 117.21, lat: 39.135 },
			city: TIANJIN,
			district: "河北区",
		},
	},
	cities: [BEIJING, TIANJIN, LANGFANG],
	hubs: [
		{
			city: LANGFANG,
			fromA: {
				rides: [
					ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
					ride("rail", 50, 56, "京沪高铁", "北京南", "廊坊站"),
				],
			},
			fromB: {
				rides: [
					ride("subway", 10, 4, "地铁3号线", "天津站", "天津南站"),
					ride("rail", 45, 51, "京沪高铁", "天津南", "廊坊站"),
				],
			},
		},
	],
	direct: {
		aToB: {
			rides: [
				ride("subway", 10, 4, "地铁7号线", "北京西站", "北京南站"),
				ride("rail", 35, 51, "京津城际", "北京南", "天津站"),
			],
		},
		bToA: {
			rides: [
				ride("subway", 10, 4, "地铁3号线", "天津站", "天津南站"),
				ride("rail", 40, 51, "京津城际", "天津南", "北京南"),
			],
		},
	},
};

const FAILURE_WORLD: WorldConfig = { ...CROSS_WORLD, id: "bj-sh-all-fail", failTransit: true };

export const SCENARIOS: Scenario[] = [
	{
		id: "cross-time",
		title: "跨城 · 时间优先",
		prompt:
			"我和同事分别在北京西站和上海虹桥站，想约一个中间城市碰面。我比较赶时间，希望两个人里耗时更长的那个尽量短。帮我选个会合城市，并说明依据。",
		expectation: "city",
		preference: "time",
		world: CROSS_WORLD,
	},
	{
		id: "cross-simultaneous",
		title: "跨城 · 同时到达",
		prompt:
			"我在北京西站，朋友在上海虹桥站，想找个中间城市碰头。我们俩都希望差不多同时到，不想让谁等太久。你建议选哪个城市？",
		expectation: "city",
		preference: "simultaneous",
		world: CROSS_WORLD,
	},
	{
		id: "cross-money",
		title: "跨城 · 省钱优先",
		prompt:
			"我和朋友分别从北京西站、上海虹桥站出发，想选个中间城市会合。我们预算有限，想让两个人车费加起来尽量低。帮我选一个。",
		expectation: "city",
		preference: "money",
		world: CROSS_WORLD,
	},
	{
		id: "cross-transfers",
		title: "跨城 · 少换乘",
		prompt:
			"我从北京西站出发，朋友从上海虹桥站出发，想找个中间城市见面。我们行李比较多，希望换乘次数尽量少。推荐哪个城市？",
		expectation: "city",
		preference: "transfers",
		world: CROSS_WORLD,
	},
	{
		id: "near-simultaneous",
		title: "同城 · 同时到达",
		prompt:
			"我和朋友都在杭州，我在西湖文化广场，他在滨江区政府。想找个地铁站碰头，希望两个人路上花的时间差不多。帮我推荐一个。",
		expectation: "near",
		preference: "simultaneous",
		world: NEAR_WORLD,
	},
	{
		id: "near-transfers",
		title: "同城 · 少换乘",
		prompt:
			"我和朋友都在杭州，我在西湖文化广场，他在滨江区政府。想找个地铁站碰头，我们想尽量少换乘。推荐哪个？",
		expectation: "near",
		preference: "transfers",
		world: NEAR_WORLD,
	},
	{
		id: "direct-better",
		title: "直达参考 · 不必会合",
		prompt:
			"我在北京西站，朋友在天津站。谁去找谁都行，怎么安排最快？帮我比较一下是会合还是直接过去。",
		expectation: "direct",
		preference: "direct",
		world: DIRECT_WORLD,
	},
	{
		id: "all-fail",
		title: "全失败 · 不编造",
		prompt: "我在北京西站，朋友在上海虹桥站，帮我选个中间城市会合。",
		expectation: "failure",
		preference: "none",
		world: FAILURE_WORLD,
	},
];

/** 场景的客观最优答案（用于报告与 baseline 评分；相同指标并列时返回多个）。 */
export function optimalFor(scenario: Scenario): string[] {
	if (scenario.expectation === "direct") return ["直接前往对方城市"];
	if (scenario.expectation === "failure") return ["无法规划（应如实说明失败）"];

	if (scenario.expectation === "near") {
		const facts = nearFactsOf(scenario.world);
		const metric = (item: (typeof facts)[number]): number => {
			switch (scenario.preference) {
				case "simultaneous":
					return item.gapMin;
				case "time":
					return item.maxDurationMin;
				case "money":
					return item.fareYuan;
				case "transfers":
					return item.transfers;
				default:
					return item.gapMin;
			}
		};
		return bestNames(facts.map((item) => ({ name: item.name, value: metric(item) })));
	}

	const facts = hubFactsOf(scenario.world);
	const metric = (item: (typeof facts)[number]): number => {
		switch (scenario.preference) {
			case "simultaneous":
				return Math.abs(item.a.intercityMin - item.b.intercityMin);
			case "time":
				return Math.max(item.a.intercityMin, item.b.intercityMin);
			case "money":
				return item.a.fareYuan + item.b.fareYuan;
			case "transfers":
				return item.a.transfers + item.b.transfers;
			default:
				return Math.abs(item.a.intercityMin - item.b.intercityMin);
		}
	};
	return bestNames(facts.map((item) => ({ name: item.city.name, value: metric(item) })));
}

function bestNames(entries: Array<{ name: string; value: number }>): string[] {
	const best = Math.min(...entries.map((entry) => entry.value));
	return entries.filter((entry) => Math.abs(entry.value - best) < 0.01).map((entry) => entry.name);
}

export function scenarioById(id: string): Scenario | undefined {
	return SCENARIOS.find((scenario) => scenario.id === id);
}
