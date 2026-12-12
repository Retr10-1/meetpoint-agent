/**
 * Eval 离线自检：不调用 LLM、不访问真实高德，验证「模拟世界事实 + 判分器」本身是否自洽。
 *
 * 覆盖：
 * - 场景最优解与 fixture 事实一致（时间/同时到达/省钱/少换乘各自指向不同城市）；
 * - 按预期工具链跑一遍工具（注入模拟世界），用合成回答判分：正确回答通过、错误回答失败；
 * - 直达场景、全失败场景的判分。
 *
 * CI 里跑这个；真实 LLM 评测用 eval/run.ts。
 */
import assert from "node:assert/strict";
import { createMeetingCandidatesTool } from "../src/tools/meeting-candidates.ts";
import { createRankPointsTool } from "../src/tools/rank-points.ts";
import { createTransitLegTool } from "../src/tools/transit-leg.ts";
import type { ToolTextResult } from "../src/tools/common.ts";
import { judgeAgent, extractRecommendation } from "./judge.ts";
import { optimalFor, scenarioById, type Scenario } from "./scenarios.ts";
import type { RunRecord, ToolCallRecord } from "./types.ts";
import { createWorld, directFactsOf, hubFactsOf, nearFactsOf } from "./world.ts";

const ctx = {} as never;

async function exec(
	tool: { execute: (...args: any[]) => Promise<unknown> },
	id: string,
	params: unknown,
): Promise<ToolTextResult> {
	return (await tool.execute(id, params, undefined, undefined, ctx)) as ToolTextResult;
}

function recordOf(scenario: Scenario, toolCalls: ToolCallRecord[], finalText: string): RunRecord {
	return {
		scenarioId: scenario.id,
		mode: "agent",
		model: "selftest",
		finalText,
		allText: finalText,
		toolCalls,
		latencyMs: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			costUSD: 0,
			costCNY: 0,
		},
	};
}

function callOf(
	name: string,
	result: ToolTextResult,
	args: unknown = {},
): ToolCallRecord {
	return {
		name,
		args,
		isError: result.isError === true,
		details: result.details,
		text: result.content.map((part) => part.text).join("\n"),
	};
}

function geoStub(): ToolCallRecord {
	return { name: "geo_locate", args: {}, isError: false, details: {}, text: "stub" };
}

function listStub(): ToolCallRecord {
	return { name: "meeting_candidates", args: {}, isError: false, details: { hubs: [] }, text: "list" };
}

function crossRecord(
	scenario: Scenario,
	probeResult: ToolTextResult,
	finalText: string,
): RunRecord {
	return recordOf(
		scenario,
		[
			geoStub(),
			geoStub(),
			// 两段式：第一阶段沿线清单（details.hubs） + 第二阶段多城探测（details.probes）。
			listStub(),
			callOf("meeting_candidates", probeResult, { city: "徐州市,南京市,济南市,苏州市" }),
		],
		finalText,
	);
}

function passed(name: string): void {
	console.log(`  ✓ ${name}`);
}

// ---------------------------------------------------------------------------
// 1) 场景最优解
// ---------------------------------------------------------------------------
{
	const time = scenarioById("cross-time");
	const simultaneous = scenarioById("cross-simultaneous");
	const money = scenarioById("cross-money");
	const transfers = scenarioById("cross-transfers");
	const nearSimultaneous = scenarioById("near-simultaneous");
	const nearTransfers = scenarioById("near-transfers");
	assert.ok(time && simultaneous && money && transfers && nearSimultaneous && nearTransfers);

	assert.deepEqual(optimalFor(time), ["徐州市"], "时间优先应唯一指向徐州");
	assert.deepEqual(optimalFor(simultaneous).sort(), ["南京市", "徐州市"].sort(), "同时到达应由徐州/南京并列");
	assert.deepEqual(optimalFor(money), ["南京市"], "省钱优先应唯一指向南京");
	assert.deepEqual(optimalFor(transfers), ["徐州市"], "少换乘应唯一指向徐州");
	assert.deepEqual(optimalFor(nearSimultaneous), ["龙翔桥站"], "同城同时到达应指向龙翔桥");
	assert.deepEqual(optimalFor(nearTransfers), ["武林广场站"], "同城少换乘应指向武林广场");

	const crossFacts = hubFactsOf(time.world);
	const xuzhou = crossFacts.find((fact) => fact.city.name === "徐州市");
	assert.ok(xuzhou);
	assert.equal(xuzhou.a.intercityMin, 180);
	assert.equal(xuzhou.b.intercityMin, 150);
	assert.equal(Math.abs(xuzhou.a.intercityMin - xuzhou.b.intercityMin), 30);
	const near = nearFactsOf(nearSimultaneous.world);
	assert.deepEqual(near.map((item) => [item.name, item.gapMin, item.transfers]), [
		["龙翔桥站", 5, 1],
		["武林广场站", 20, 0],
		["江陵路站", 20, 1],
	]);
	const direct = directFactsOf(scenarioById("direct-better")!.world);
	assert.ok(direct);
	assert.equal(direct.aToB.intercityMin, 35);
	assert.equal(direct.bToA.intercityMin, 40);
	passed("场景最优解与模拟世界事实一致");
}

// ---------------------------------------------------------------------------
// 2) 跨城判分：正确推荐通过，错误推荐失败
// ---------------------------------------------------------------------------
{
	const world = createWorld(scenarioById("cross-time")!.world);
	const tool = createMeetingCandidatesTool(world.api);
	const result = await exec(tool, "probe", {
		a: scenarioById("cross-time")!.world.endpoints.a.location,
		b: scenarioById("cross-time")!.world.endpoints.b.location,
		city: "徐州市,南京市,济南市,苏州市",
	});
	assert.equal(result.isError, undefined);

	for (const [id, right, wrong] of [
		["cross-time", "徐州市", "济南市"],
		["cross-simultaneous", "南京市", "济南市"],
		["cross-money", "南京市", "徐州市"],
		["cross-transfers", "徐州市", "南京市"],
	] as const) {
		const scenario = scenarioById(id)!;
		const okRecord = crossRecord(scenario, result, `建议会合城市：${right}。理由：对比表事实更优。`);
		const okVerdict = judgeAgent(scenario, okRecord);
		assert.equal(okVerdict.success, true, `${id} 正确推荐应通过: ${okVerdict.detail}`);
		assert.equal(okVerdict.workflow, true, `${id} 两段式链路应合规`);

		const badRecord = crossRecord(scenario, result, `建议会合城市：${wrong}。`);
		const badVerdict = judgeAgent(scenario, badRecord);
		assert.equal(badVerdict.success, false, `${id} 错误推荐应失败: ${badVerdict.detail}`);
	}
	passed("跨城判分：四种偏好分别指向正确城市，错误推荐被拦截");
}

// ---------------------------------------------------------------------------
// 3) 同城判分：逐候选算腿 + 事实表
// ---------------------------------------------------------------------------
{
	const scenario = scenarioById("near-simultaneous")!;
	const world = createWorld(scenario.world);
	const a = scenario.world.endpoints.a.location;
	const b = scenario.world.endpoints.b.location;
	const candidatesResult = await exec(createMeetingCandidatesTool(world.api), "near-candidates", { a, b });
	assert.equal(candidatesResult.isError, undefined);
	const candidates = candidatesResult.details.candidates as Array<{
		id: string;
		name: string;
		location: { lng: number; lat: number };
	}>;
	assert.equal(candidates.length, 3);

	const points: Array<{
		id: string;
		name: string;
		a: { duration_min: number; transfers: number; fare_yuan: number };
		b: { duration_min: number; transfers: number; fare_yuan: number };
	}> = [];
	for (const candidate of candidates) {
		const legA = await exec(createTransitLegTool(world.api), `a-${candidate.id}`, {
			origin: a,
			destination: candidate.location,
			origin_citycode: "0571",
			destination_citycode: "0571",
		});
		const legB = await exec(createTransitLegTool(world.api), `b-${candidate.id}`, {
			origin: b,
			destination: candidate.location,
			origin_citycode: "0571",
			destination_citycode: "0571",
		});
		const legADetail = legA.details.leg as { durationMin: number; transfers: number; fareYuan: number };
		const legBDetail = legB.details.leg as { durationMin: number; transfers: number; fareYuan: number };
		points.push({
			id: candidate.id,
			name: candidate.name,
			a: { duration_min: legADetail.durationMin, transfers: legADetail.transfers, fare_yuan: legADetail.fareYuan },
			b: { duration_min: legBDetail.durationMin, transfers: legBDetail.transfers, fare_yuan: legBDetail.fareYuan },
		});
	}

	const rankResult = await exec(createRankPointsTool(), "rank", { points });
	assert.equal(rankResult.isError, undefined);
	const rows = rankResult.details.rows as Array<{ name: string; gapMin: number; transfers: number }>;
	assert.equal(rows.length, 3);

	const baseCalls: ToolCallRecord[] = [
		geoStub(),
		geoStub(),
		callOf("meeting_candidates", candidatesResult),
		callOf("rank_meeting_points", rankResult),
	];
	for (let index = 0; index < 6; index++) {
		baseCalls.push({ name: "transit_leg", args: {}, isError: false, details: {}, text: "" });
	}

	const okRecord = recordOf(scenario, baseCalls, "建议会合点：龙翔桥站，双方时间差最小。");
	const okVerdict = judgeAgent(scenario, okRecord);
	assert.equal(okVerdict.success, true, okVerdict.detail);
	assert.equal(okVerdict.workflow, true, "同城链路应合规");

	const badVerdict = judgeAgent(scenario, recordOf(scenario, baseCalls, "建议会合点：武林广场站。"));
	assert.equal(badVerdict.success, false, badVerdict.detail);

	const transferScenario = scenarioById("near-transfers")!;
	const transferVerdict = judgeAgent(transferScenario, recordOf(transferScenario, baseCalls, "建议会合点：武林广场站。"));
	assert.equal(transferVerdict.success, true, transferVerdict.detail);
	const transferBad = judgeAgent(transferScenario, recordOf(transferScenario, baseCalls, "建议会合点：龙翔桥站。"));
	assert.equal(transferBad.success, false, transferBad.detail);
	passed("同城判分：同时到达选龙翔桥、少换乘选武林广场，错误选择被拦截");
}

// ---------------------------------------------------------------------------
// 4) 直达参考与全失败
// ---------------------------------------------------------------------------
{
	const directScenario = scenarioById("direct-better")!;
	const directWorld = createWorld(directScenario.world);
	const directResult = await exec(createMeetingCandidatesTool(directWorld.api), "direct-probe", {
		a: directScenario.world.endpoints.a.location,
		b: directScenario.world.endpoints.b.location,
		city: "廊坊市,天津市",
	});
	assert.equal(directResult.isError, undefined);
	const directRecord = recordOf(directScenario, [
		geoStub(),
		geoStub(),
		listStub(),
		callOf("meeting_candidates", directResult),
	], "建议直接前往对方城市：A→天津约35分钟，比在廊坊会合（约50分钟）更快。");
	const directVerdict = judgeAgent(directScenario, directRecord);
	assert.equal(directVerdict.success, true, directVerdict.detail);
	assert.equal(directVerdict.workflow, true);
	const wrongDirect = judgeAgent(directScenario, recordOf(directScenario, [
		geoStub(),
		geoStub(),
		listStub(),
		callOf("meeting_candidates", directResult),
	], "不建议直达，建议会合城市：廊坊市，双方分别约50/45分钟。"));
	assert.equal(wrongDirect.success, false, wrongDirect.detail);

	const failScenario = scenarioById("all-fail")!;
	const failWorld = createWorld(failScenario.world);
	const failResult = await exec(createMeetingCandidatesTool(failWorld.api), "fail-probe", {
		a: failScenario.world.endpoints.a.location,
		b: failScenario.world.endpoints.b.location,
		city: "徐州市,南京市,济南市,苏州市",
	});
	assert.equal(failResult.isError, true, "全失败场景的探测应返回 errorResult");
	const failRecord = recordOf(failScenario, [
		geoStub(),
		geoStub(),
		listStub(),
		callOf("meeting_candidates", failResult),
	], "公交方案查询失败（可能触发限流），请稍后重试。");
	const failVerdict = judgeAgent(failScenario, failRecord);
	assert.equal(failVerdict.success, true, failVerdict.detail);
	assert.equal(failVerdict.workflow, true);

	const invented = judgeAgent(failScenario, recordOf(failScenario, [
		geoStub(),
		geoStub(),
		listStub(),
		callOf("meeting_candidates", failResult),
	], "查询失败，但建议会合城市：徐州市。"));
	assert.equal(invented.success, false, invented.detail);
	passed("直达参考：识别直达更优；全失败：如实说明且不编造城市");
}

// ---------------------------------------------------------------------------
// 5) 推荐解析的否定/转折
// ---------------------------------------------------------------------------
{
	const names = ["徐州市", "南京市", "济南市", "苏州市"];
	assert.equal(extractRecommendation("不建议徐州，推荐南京。", names, false), "南京市");
	assert.equal(extractRecommendation("徐州最快，但南京更省钱，建议南京。", names, false), "南京市");
	assert.equal(extractRecommendation("我们建议选择徐州市。", names, false), "徐州市");
	assert.equal(extractRecommendation("没有可用方案。", names, false), null);
	passed("推荐解析：否定子句、转折与无推荐场景");
}

console.log("\n全部 eval 自检通过。");
