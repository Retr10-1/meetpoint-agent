/** 地理坐标。高德接口要求字符串 "lng,lat"，本项目的工具参数一律用对象。 */
export interface Coord {
	lng: number;
	lat: number;
}

/** 公交方案中的单个乘车/步行片段。 */
export interface TransitSegment {
	mode: "walk" | "bus" | "subway" | "rail" | "taxi" | "other";
	lineName?: string;
	fromStop?: string;
	toStop?: string;
	durationMin?: number;
	distanceMeters?: number;
}

/** 一条点对点公交方案的规范化摘要；接口没给的字段保持 null，绝不估算。 */
export interface LegSummary {
	durationMin: number;
	transfers: number;
	fareYuan: number | null;
	walkMeters: number | null;
	lineNames: string[];
	segments: TransitSegment[];
}

export interface GeocodeHit {
	formattedAddress: string;
	province: string;
	city: string;
	/** 城市编码（如 010/0571），v5 公交接口的 city1/city2 只认这个。 */
	citycode: string;
	district: string;
	adcode: string;
	level: string;
	location: Coord;
}

export interface PoiHit {
	id: string;
	name: string;
	address: string;
	city: string;
	/** 城市编码，仅在 extensions=all 时由高德返回。 */
	citycode: string;
	district: string;
	adcode: string;
	type: string;
	location: Coord;
	distanceMeters: number | null;
}

/** 高德行政区划中的一个城市节点（行政区查询接口返回）。 */
export interface CityInfo {
	name: string;
	/** 城市编码（如 010/0571），v5 公交 city1/city2 只认这个。 */
	citycode: string;
	adcode: string;
	center: Coord;
	level: string;
}

/** 事实计算工具输入的一条腿（来自 transit_leg 的主方案）。 */
export interface RankLegInput {
	durationMin: number;
	transfers: number;
	fareYuan: number | null;
}

export interface RankPointInput {
	id: string;
	name: string;
	a?: RankLegInput | null;
	b?: RankLegInput | null;
}

/** 候选会合点的事实行：四维事实 + 帕累托标记与阈值警示；无打分、无名次，顺序 = 输入顺序。 */
export interface PointFact {
	id: string;
	name: string;
	aDurationMin: number;
	bDurationMin: number;
	/** |A→C − B→C|，分钟（公平性：双方等待越少越好）。 */
	gapMin: number;
	/** max(A→C, B→C)，分钟（体验下限）。 */
	maxDurationMin: number;
	/** 两条腿换乘次数之和。 */
	transfers: number;
	/** 两条腿费用之和；任一腿费用未知为 null。 */
	fareYuan: number | null;
	/** 帕累托最优：集合内没有其它候选在全部已知维度不劣于它且至少一维严格更优。 */
	pareto: boolean;
	flags: string[];
}

export interface IncompletePoint {
	id: string;
	name: string;
	reason: string;
}

export interface RankResult {
	rows: PointFact[];
	incomplete: IncompletePoint[];
}
