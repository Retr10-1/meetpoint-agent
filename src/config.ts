/**
 * meet-agent 的会话组装。
 *
 * 定制入口集中在这里：模型、工具白名单、追加的系统提示词（会合规划工作流）。
 * 工具编排的约束（点对点、坐标格式、城市参数）既写进提示词，也在工具层硬校验。
 */
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { AmapHttpApi } from "./amap/http.ts";
import { createGeoLocateTool } from "./tools/geo-locate.ts";
import { createMeetingCandidatesTool } from "./tools/meeting-candidates.ts";
import { createRankPointsTool } from "./tools/rank-points.ts";
import { createTransitLegTool } from "./tools/transit-leg.ts";

/** 未指定 --model 时的默认模型。 */
const DEFAULT_MODEL = "deepseek/deepseek-flash";

/** 会合点规划工作流：把工具链顺序与硬约束写进系统提示词。 */
const meetingWorkflow = `
## 会合点规划工作流
目标：为 A、B 两人选出一个双向可达、时间均衡、换乘少、费用低的公共交通会合点。

工具链（严格按顺序，不要跳步）：
1. geo_locate：分别解析 A、B 的地址 → 得到 {lng,lat}、城市名与 citycode。citycode 后面要原样复用。
2. meeting_candidates：生成候选会合点（周边检索已用 extensions=all，会返回 citycode）。
   - 近距离（A/B ≤100km）：默认以中点为检索中心，radius_m 缺省取直线距离一半（上限 50km）。
   - 跨城远距离（>100km）两段式：先不传 city 调用一次，拿到沿线候选城市事实清单（含距 A/距 B、
     绕路比、失衡度，按 A→B 位置排序；超过 20 个时按位置均匀抽样，首尾必保，同段优先保留
     绕路比更小、更贴近主干走廊的城市）；再从中挑选或结合自身地理知识圈定 2~6 个候选枢纽城市
     （可补充清单外的城市），用 city 逗号分隔（中英文逗号均可）重调本工具。
   - 工具会对每个提名城市真实查询 A/B→各城火车站（找不到火车站的城市回退市中心）的公交主方案，
     返回全量对比表（默认关键词「火车站」；时长为城际段，已剔除端点与会合城市的市内通勤，
     无法拆分时为全程；每行含双腿时长/换乘/费用、时间差/最长单程、绕路比/失衡度参考）后即结束
     ——不打分、不排序、不自动选城，本轮不生成候选点。会合城市由你结合用户偏好判断：
     如「同时到达」看时间差、「时间优先」看最长单程、「少换乘」「省钱」看对应列；高绕路城市照常探测，
     仅标「绕路」警示。绕路比只反映直线偏离、未考虑铁路网走向，绕路偏大但铁路地位重要的枢纽城市
     同样值得圈定。选定后以单城 city（如 city=徐州市）重调本工具，获取该城候选参考清单——
     跨城结论精确到城市级：清单仅供确定碰头位置参考，无需逐候选 transit_leg / rank。
   - 用户明确点名单一会合城市时直接传 city（如「徐州市」），点名即用不探测；想精确控制区域就传 center。
   - 对比表含「直达参考」行（一方直接前往对方所在城市的方案事实；时长为城际段、已剔除端点城市
     市内通勤，括号内附全程）时，把它与各会合城市方案对比：若直达城际段更快更省（尤其用户在意
     总耗时），可优先建议「直接前往对方城市」，再给会合点方案作备选。
   - 按需调整 keywords（近距离默认「地铁站」，跨城默认「火车站」，商圈可用「商场」）；types 多个类型码用英文竖线 | 分隔。
3. 近距离（≤100km）模式：对每个候选 C 分别调用 transit_leg 两次：A→C 与 B→C。
   跨城选城后不需要本步骤（结论已精确到城市级，候选清单仅供参考）。
   - 高德公交是点对点接口：一次只能一个起点、一个终点；禁止把多个候选合并进一次调用。
   - origin_citycode / destination_citycode 只接受 3~4 位 citycode（北京 010、杭州 0571），不是城市名也不是 6 位 adcode；同城传相同值，跨城各填各自 citycode。city2 在同城时也必须传。
   - A 的 citycode 来自 geo_locate；候选 C 的 citycode 来自 meeting_candidates（跨城时即会合城市的 citycode）。
   - strategy 使用官方语义：0 推荐（默认）、1 最经济、2 最少换乘、3 最少步行、4 最舒适、5 不乘地铁、7 地铁优先、8 时间最短；6 地铁图模式需要 POI 起终点，本工具不支持。
   - 跨城方案只显示城际部分：duration_min 为城际口径（铁路分段之和，已剔除两端城市市内通勤，
     无法拆分时为全程），方案要点只列铁路分段、市内通勤段省略；候选对比用该值，换乘/费用仍为全程口径。
   - 某条腿查询失败时如实说明，不要编造耗时或费用。
4. 近距离（≤100km）模式：rank_meeting_points——把每个候选两条腿的 duration_min / transfers / fare_yuan 原样填入。
   - fare_yuan 未知填 null。
   - 工具只输出事实对比表（时间差/最长单程/换乘/费用 + ◆帕累托标记与阈值警示），不打分不排序；
     推荐哪个候选由你结合用户偏好权衡（「同时到达」看时间差、「时间优先」看最长单程等），
     并在答复中说明取舍理由。

输出结构：
1. 跨城：建议会合城市（城市级结论 + 一句话事实依据，结合用户偏好说明取舍：时间差、最长单程、换乘、费用、直达参考）；
   对比表作为支撑；如需帮用户挑碰头位置，可引用候选参考清单（纯地点名单，无逐候选时间事实）。
2. 近距离：推荐会合点（候选名 + 一句话理由）；对比表（A→C 与 B→C 耗时、时间差、最长单程、换乘、费用、
   帕累托/警示标记）；每个候选的公交方案要点（线路名与换乘站），以及失败或数据不全的说明。

硬性规则：
- 所有提名城市的公交方案都查询失败时，禁止凭地理常识推荐会合城市；如实说明失败原因，并建议稍后重试或改提名城市。
- 坐标一律 {lng, lat} 对象，禁止数组、"lng,lat" 字符串或多个目标；工具会直接拒绝。
- 城市参数分两种：v3 搜索/地理编码用城市名或 adcode；v5 公交必须用 citycode。不要混用。
- 高德数据缺失时保留 null，不估算、不推测。
- 若工具返回「未设置环境变量 AMAP_KEY」，提示用户在启动 agent 前导出 AMAP_KEY（需要「Web 服务」类型的 Key）。
`;

export interface CreateSessionOptions {
	/** "provider/model-id"，缺省 deepseek/deepseek-flash。 */
	model?: string;
	/** 注入高德客户端（eval 用确定性模拟世界）；缺省从环境变量 AMAP_KEY 构造。 */
	amap?: AmapHttpApi;
}

export async function createMeetAgentSession(options: CreateSessionOptions = {}) {
	const resourceLoader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPromptOverride: (base) => [...base, meetingWorkflow],
	});
	await resourceLoader.reload();

	const modelSpec = options.model ?? DEFAULT_MODEL;
	const slash = modelSpec.indexOf("/");
	if (slash <= 0) {
		throw new Error(`模型需要 "provider/model" 格式，收到: ${modelSpec}`);
	}
	const modelRuntime = await ModelRuntime.create();
	const model =
		modelRuntime.getModel(modelSpec.slice(0, slash), modelSpec.slice(slash + 1)) ?? undefined;
	if (!model) throw new Error(`找不到模型: ${modelSpec}`);

	return createAgentSession({
		resourceLoader,
		model,
		thinkingLevel: "medium" as const,
		tools: ["geo_locate", "meeting_candidates", "transit_leg", "rank_meeting_points"],
		customTools: [
			createGeoLocateTool(options.amap),
			createMeetingCandidatesTool(options.amap),
			createTransitLegTool(options.amap),
			createRankPointsTool(),
		],
	});
}
