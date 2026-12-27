// fss-corp-info-mcp / lib/fss_client.js
//
// 외부기업(영업대상·협력후보·M&A 대상) 리서치용 6개 원본 API를 7개 함수로 통합.
// 금융위원회 3종 + 예탁결제원 + 공정거래위원회 2종 — 전부 apis.data.go.kr 계열이라
// 공공데이터포털 서비스키 하나(DATA_PORTAL_KEY)를 공용으로 사용.

import { XMLParser } from "fast-xml-parser";

// 공공데이터포털 인증키.
//
// ★ 환경변수명은 DATA_PORTAL_KEY다. 2026-08-26 이전에는 PUBLIC_DATA_PORTAL_KEY였는데,
//   그 "PUBLIC"은 "공공데이터포털(Public Data Portal)"의 약자였지만 Vercel은 `PUBLIC_`
//   접두어를 "브라우저에 노출할 공개 변수"로 해석해 Secret 타입 저장을 거부한다
//   (Astro·Vite 등이 PUBLIC_* 를 클라이언트 번들에 심는 관례 때문). 이 서버에는 클라이언트
//   번들이 없어 당시 실제 노출 경로는 없었으나, 나중에 빌드 도구가 붙으면 진짜로 샐 수 있는
//   이름이라 접두어를 뗐다. 같은 키를 쓰는 public-data-portal-mcp도 같은 이름을 쓴다.
//   **옛 이름으로 되돌리지 말 것.**
const SERVICE_KEY = process.env.DATA_PORTAL_KEY || "";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
  // resultCode "00" 같은 숫자형 문자열이 0으로 파싱되는 것을 방지
  // (public-data-portal-mcp / kipris-mcp에서 반복 발견된 버그 클래스).
  parseTagValue: false,
});

function qs(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

// 2026-08-03 수정: 타임아웃이 전혀 없어서 upstream API(특히 예탁결제원 CorpSvc — 회사명→
// issucoCustno 해석 1단계 + 실제 조회 2단계로 순차 호출됨)가 조금만 느려져도 fetch가
// 무한정 대기하는 문제가 있었다. get_ksd_corp_info를 실제로 호출해보니 60초 동안 응답이
// 없어 클라이언트 타임아웃으로 끊기는 것을 확인함 — public-data-portal-mcp의 2026-07-30
// "나라장터 스캔 타임아웃 수정"과 정확히 같은 버그 클래스인데 이 서버에는 이식되지 않고
// 남아있었다. 동일하게 AbortController로 개별 호출에 timeoutMs(기본 15초) 상한을 둬서,
// 한 호출이 느려도 무한 hang 대신 명확한 에러로 실패하게 한다.
async function rawFetch(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { "User-Agent": UA },
      signal: controller.signal,
    });
    const buf = await res.arrayBuffer();
    const text = new TextDecoder("utf-8").decode(buf);
    return { status: res.status, text };
  } catch (e) {
    if (e.name === "AbortError") {
      throw new Error(`timeout after ${timeoutMs}ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function parseResponse(text) {
  // 금융위/공정위 계열은 resultType=json 지정 시 JSON, 그 외 XML 응답도 있어 양쪽 다 흡수.
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      return { data: JSON.parse(trimmed), error: null };
    } catch (e) {
      return { data: null, error: `JSON parse error: ${e.message}` };
    }
  }
  try {
    return { data: xmlParser.parse(text), error: null };
  } catch (e) {
    return { data: null, error: `XML parse error: ${e.message}` };
  }
}

/** 금융위/예탁결제원 계열(response.header.resultCode/resultMsg, response.body.items.item,
 *  response.body.totalCount)과, 공정위 계열(루트 태그가 서비스명인 평면 구조 —
 *  {resultCode, totalCount, <반복태그>} 가 response/body 중첩 없이 바로 나옴) 두 가지
 *  응답 스키마를 모두 표준화해서 반환. 공정위 API는 resultType=json을 줘도 항상 XML을
 *  반환하고 구조도 다름(2026-07-25 실제 확인 — 초기 구현에서 이 케이스를 놓쳐서
 *  대기업집단 조회가 항상 0건으로 나오는 버그가 있었음, 로컬 스모크테스트로 발견).*/
function normalizeGwResponse(text) {
  const { data, error } = parseResponse(text);
  if (error) return { error };

  // 일부 구 GW는 header 없이 OpenAPI_ServiceResponse.cmmMsgHeader 형태의 에러를 반환.
  const errMsg = data?.OpenAPI_ServiceResponse?.cmmMsgHeader?.errMsg;
  if (errMsg) {
    const authMsg = data?.OpenAPI_ServiceResponse?.cmmMsgHeader?.returnAuthMsg;
    return { error: `${errMsg} (${authMsg})` };
  }

  if (data?.response) {
    // 금융위원회 / 예탁결제원 계열: response.header + response.body.items.item
    const resultCode = data.response.header?.resultCode;
    const resultMsg = data.response.header?.resultMsg;
    // NODATA_ERROR는 이 API 생태계 전체의 관례상 "정상, 해당 조건에 데이터 없음"이지 실패가
    // 아니므로(공공데이터포털 공통 트러블슈팅 규칙과 동일), 0건 정상 응답으로 처리.
    if (resultMsg === "NODATA_ERROR") {
      return { totalCount: 0, items: [] };
    }
    if (resultCode !== "00" && resultCode !== undefined) {
      return { error: `resultCode=${resultCode} resultMsg=${resultMsg}` };
    }
    const bodyItems = data.response.body?.items;
    let items = [];
    if (Array.isArray(bodyItems)) {
      items = bodyItems;
    } else if (bodyItems && Array.isArray(bodyItems.item)) {
      items = bodyItems.item;
    } else if (bodyItems && bodyItems.item) {
      items = [bodyItems.item];
    }
    const totalCount = Number(data.response.body?.totalCount ?? items.length);
    return { totalCount, items };
  }

  // 예탁결제원 CorpSvc(B552481) 계열: response 래퍼 없이 header/body가 루트에 바로 옴
  // (2026-08-03 발견 — get_ksd_corp_info 타임아웃 수정 후 실제 응답을 받아보니 드러남.
  // 이전엔 항상 타임아웃으로 끊겨서 이 분기까지 도달한 적이 없었음. 이 분기가 없으면
  // 바로 아래 공정위 분기로 잘못 떨어져 header 객체를 루트 데이터로 오인하고 0건으로
  // 잘못 반환함).
  if (data?.header && data?.body) {
    const resultCode = data.header.resultCode;
    const resultMsg = data.header.resultMsg;
    if (resultMsg === "NODATA_ERROR") {
      return { totalCount: 0, items: [] };
    }
    if (resultCode !== "00" && resultCode !== undefined) {
      return { error: `resultCode=${resultCode} resultMsg=${resultMsg}` };
    }
    const bodyItems = data.body?.items;
    let items = [];
    if (Array.isArray(bodyItems)) {
      items = bodyItems;
    } else if (bodyItems && Array.isArray(bodyItems.item)) {
      items = bodyItems.item;
    } else if (bodyItems && bodyItems.item) {
      items = [bodyItems.item];
    }
    const totalCount = Number(data.body?.totalCount ?? items.length);
    return { totalCount, items };
  }

  // 공정위 계열(순환출자현황/대기업집단 재무현황): resultCode/totalCount와 반복 항목
  // 태그(예: grupRotatInvstmnt, financeCompSttus)가 서비스명 래퍼 없이 data 최상위에
  // 바로 형제로 옴 — 2026-08-03 실측으로 확인(get_circular_investment_status /
  // get_conglomerate_finance_status를 직접 curl로 호출, 0건·다건 케이스 둘 다 확인).
  // ★ 원래 이 함수는 아래 "루트 태그" 분기만 있었는데, 그 분기는 resultCode/totalCount가
  // 서비스명으로 한 번 더 감싸여 있다고 잘못 가정한 코드라 실제 응답에는 절대 매칭되지
  // 않았다(rootKey가 항상 "numOfRows" 같은 메타 필드의 값 — 문자열 — 이 되어 조건이
  // 항상 false). 그 결과 이 두 함수는 데이터가 있어도 없어도 매번 "알 수 없는 응답 구조"
  // 에러(또는 그 이전엔 항상 타임아웃)로 떨어졌다. 아래 분기를 먼저 검사해서 실제 형태를
  // 정상 처리하고, 옛 "루트 태그" 분기는 혹시 모를 다른 응답 형태를 위해 폴백으로 남긴다.
  if (data && typeof data === "object" && (data.resultCode !== undefined || data.totalCount !== undefined)) {
    const resultCode = data.resultCode;
    const resultMsg = data.resultMsg;
    if (resultMsg === "NODATA_ERROR") {
      return { totalCount: 0, items: [] };
    }
    if (resultCode !== "00" && resultCode !== undefined) {
      return { error: `resultCode=${resultCode} resultMsg=${resultMsg}` };
    }
    const metaKeys = new Set(["numOfRows", "pageNo", "resultCode", "resultMsg", "totalCount"]);
    const itemKey = Object.keys(data).find((k) => !metaKeys.has(k));
    const items = itemKey ? asArray(data[itemKey]) : [];
    const totalCount = Number(data.totalCount ?? items.length);
    return { totalCount, items };
  }

  // 구 폴백: 루트 태그(서비스명)가 resultCode/totalCount와 반복 항목 태그를 한 번 더
  // 감싸는 형태(위 실측 분기에 안 걸리는 다른 응답이 있을 경우를 대비해 유지).
  const rootKey = Object.keys(data || {}).find((k) => !k.startsWith("?"));
  const root = rootKey ? data[rootKey] : null;
  if (root && typeof root === "object" && (root.resultCode !== undefined || root.totalCount !== undefined)) {
    const resultCode = root.resultCode;
    const resultMsg = root.resultMsg;
    if (resultCode !== "00" && resultCode !== undefined) {
      return { error: `resultCode=${resultCode} resultMsg=${resultMsg}` };
    }
    const metaKeys = new Set(["numOfRows", "pageNo", "resultCode", "resultMsg", "totalCount"]);
    const itemKey = Object.keys(root).find((k) => !metaKeys.has(k));
    const items = itemKey ? asArray(root[itemKey]) : [];
    const totalCount = Number(root.totalCount ?? items.length);
    return { totalCount, items };
  }

  return { error: "알 수 없는 응답 구조 — response.header도 없고 평면 구조 resultCode도 없음", raw: JSON.stringify(data).slice(0, 300) };
}

// ---------------------------------------------------------------------------
// 자동 페이지네이션 — totalCount > 반환 items 인 truncate 문제 수정 (2026-07-25 발견)
// ---------------------------------------------------------------------------
// 문제: apis.data.go.kr 계열은 numOfRows 기본값(10)을 넘는 totalCount가 있어도 첫 페이지만
// 반환하고 자동으로 나머지를 채워주지 않는다. 실제로 포니링크 배당공시정보조회에서
// totalCount=11인데 10건만 반환되는 걸 실측 비교 중 발견함(원본 API·MCP 둘 다 동일하게
// truncate). numOfRows/pageNo를 지원하는 오퍼레이션(KSD CorpSvc 3종은 지원 안 함, 제외)에는
// 이 헬퍼로 totalCount에 도달할 때까지 페이지를 순회해서 합쳐 반환한다. 무한루프 방지를 위해
// 최대 페이지 수(MAX_AUTO_PAGES)로 상한을 둔다 — 도달하면 truncated:true와 함께 지금까지
// 모은 결과를 반환한다(에러로 처리하지 않음).
const MAX_AUTO_PAGES = 5;

async function fetchAllPages(buildUrl, { numOfRows, pageNo, maxPages = MAX_AUTO_PAGES }) {
  let page = Number(pageNo) || 1;
  let allItems = [];
  let totalCount = 0;
  let pagesFetched = 0;

  while (true) {
    const url = buildUrl(page);
    // 2026-08-03: rawFetch가 이제 타임아웃 시 throw하므로, 무한 hang 대신 그 자리에서
    // 잡아 에러로 변환한다(첫 페이지면 error 반환, 이후 페이지면 지금까지 모은 결과로 만족).
    let status, text;
    try {
      ({ status, text } = await rawFetch(url));
    } catch (e) {
      if (pagesFetched === 0) return { error: `fetch error: ${e.message}` };
      break;
    }
    const result = normalizeGwResponse(text);

    if (result.error) {
      // 첫 페이지부터 에러면 그대로 전파. 이후 페이지에서 에러가 나면 지금까지 모은
      // 결과라도 반환(부분 성공을 완전 실패로 처리하지 않음).
      if (pagesFetched === 0) return { error: result.error, httpStatus: status };
      break;
    }

    totalCount = result.totalCount;
    allItems = allItems.concat(result.items);
    pagesFetched++;

    if (allItems.length >= totalCount) break;
    if (result.items.length === 0) break; // 서버가 더 안 주는데 totalCount만 큰 이상 케이스 방지
    if (pagesFetched >= maxPages) break;
    page++;
  }

  const truncated = allItems.length < totalCount;
  return {
    totalCount,
    items: allItems,
    ...(truncated
      ? {
          truncated: true,
          note: `totalCount(${totalCount})보다 적은 ${allItems.length}건만 반환됨 (자동 페이지네이션 상한 ${MAX_AUTO_PAGES}페이지 도달). 더 필요하면 pageNo를 ${page + 1}부터 지정해서 재조회하세요.`,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 날마다 쌓이는 자료에서 최신 기준일 고르기
// ---------------------------------------------------------------------------
// 금융회사기본정보·주식발행현황은 같은 회사가 기준일(basDt)마다 한 줄씩 실리고 오래된 날짜부터 온다. 기준일 없이 부르면
// 2020년 자료가 먼저 나와 옛 은행장·옛 주식수를 지금 값으로 읽게 된다(2026-12-27 실측: 국민은행 6,852행, 첫 행 2020-04-08).
// 원천의 beginBasDt·endBasDt·likeBasDt는 무시되고 basDt만 먹으므로, 최근 날짜부터 하루씩 물어 자료가 있는 첫 날을 쓴다.
const kstYmd = (back = 0) => new Date(Date.now() + 9 * 3600e3 - back * 86400e3).toISOString().slice(0, 10).replace(/-/g, "");
async function latestDay(buildUrl, numOfRows) {
  for (const range of [[0, 1, 2, 3], [4, 5, 6, 7, 8, 9, 10, 11]]) {
    const got = await Promise.all(range.map(async (b) => {
      const basDt = kstYmd(b);
      const r = await fetchAllPages((page) => buildUrl({ basDt, numOfRows, pageNo: page }), { numOfRows, pageNo: 1 });
      return { basDt, r };
    }));
    const hit = got.find((x) => !x.r.error && x.r.items.length);
    if (hit) return hit;
    const bad = got.filter((x) => x.r.error);
    if (bad.length === got.length) return { error: bad[0].r.error };
  }
  return null;
}
/** 기준일을 안 줬을 때: 최신 하루 자료 + 전체 이력 행수. 최근 12일에 없으면(상장폐지·소멸 등) 이력의 마지막 쪽에서 찾는다. */
async function latestOrHistory(buildUrl, { numOfRows, 이름 }) {
  const rows = Math.max(numOfRows, 100);
  const hit = await latestDay(buildUrl, rows);
  if (hit?.error) return { error: hit.error };
  if (hit) return { ...hit.r, 기준일: hit.basDt, 안내: `기준일을 지정하지 않아 가장 최근 자료(${hit.basDt})만 돌려줍니다. 다른 날은 basDt로, 날짜별 이력은 history=true로 조회하세요.` };
  const first = await fetchAllPages((page) => buildUrl({ numOfRows: 100, pageNo: page }), { numOfRows: 100, pageNo: 1, maxPages: 1 });
  if (first.error || !first.totalCount) return first;
  const lastPage = Math.ceil(first.totalCount / 100);
  const last = lastPage > 1 ? await fetchAllPages((page) => buildUrl({ numOfRows: 100, pageNo: page }), { numOfRows: 100, pageNo: lastPage, maxPages: 1 }) : first;
  if (last.error) return last;
  const max = [...first.items, ...last.items].reduce((m, x) => (x.basDt > m ? x.basDt : m), "");
  const items = last.items.filter((x) => x.basDt === max);
  return { totalCount: items.length, items, 기준일: max, 안내: `최근 12일 안에 ${이름} 자료가 없어 이력의 마지막 기준일(${max}) 자료를 돌려줍니다. 지금 값이 아닐 수 있으니(소멸·상장폐지 등) 기준일을 함께 밝히세요.` };
}

// ---------------------------------------------------------------------------
// 1) 금융위원회_기업기본정보 — get_corp_basic_info (3개 오퍼레이션 통합)
// ---------------------------------------------------------------------------
// 검증: 2026-07-25. 공식 "오픈API 활용자가이드_금융위원회_기업기본정보.docx"로 3개
// 오퍼레이션(기업개요/계열회사/연결대상종속기업)이 별도임을 확인 — 최초 구현 시
// "통합 제공"이라는 데이터 설명 문구만 보고 단일 오퍼레이션으로 잘못 판단했던 것을
// 공식 문서로 교차검증해서 바로잡음. overview는 삼성전자로 실데이터 확인 완료,
// affiliates/subsidiaries는 문서 스펙 반영(아직 실제 데이터로 별도 확인 전).
const CORP_BASIC_OPS = {
  overview: { op: "getCorpOutline_V2", nameParam: "corpNm" }, // 기업개요조회
  affiliates: { op: "getAffiliate_V2", nameParam: "afilCmpyNm" }, // 계열회사조회
  subsidiaries: { op: "getConsSubsComp_V2", nameParam: "sbrdEnpNm" }, // 연결대상종속기업조회
};

export async function getCorpBasicInfo({ crno, basDt, infoType = "overview", nameFilter, numOfRows = 10, pageNo = 1 }) {
  const spec = CORP_BASIC_OPS[infoType];
  if (!spec) {
    return { error: `알 수 없는 infoType: ${infoType}. 사용 가능한 값: ${Object.keys(CORP_BASIC_OPS).join(", ")}` };
  }
  const baseParams = { serviceKey: SERVICE_KEY, crno, basDt, resultType: "json" };
  if (nameFilter) baseParams[spec.nameParam] = nameFilter;

  const result = await fetchAllPages(
    (page) =>
      `https://apis.data.go.kr/1160100/service/GetCorpBasicInfoService_V2/${spec.op}?` +
      qs({ ...baseParams, numOfRows, pageNo: page }),
    { numOfRows, pageNo }
  );
  return { ...result, infoType };
}

// ---------------------------------------------------------------------------
// 2) 금융위원회_금융회사기본정보 — get_financial_company_info
// ---------------------------------------------------------------------------
// 검증: 2026-07-25, 공식 "오픈API활용자가이드_금융회사기본정보조회서비스.docx"로 파라미터가
// basDt/crno/fncoNm 3개뿐임을 확인(isinCd는 공식 문서에 없는 파라미터라 제거함).
// ★ 파라미터명은 반드시 fncoNm — finCoNm/corpNm 등 다른 이름을 쓰면 에러 없이 resultCode 00과
// 함께 조회조건과 무관한 전체 데이터(227만+건)의 첫 레코드를 그대로 반환하는 조용한 실패가
// 발생함(실제 확인된 버그). 은행/증권/보험 등 금융회사만 대상이라 일반 기업은 NODATA가 정상.
export async function getFinancialCompanyInfo({ fncoNm, crno, basDt, history = false, numOfRows = 10, pageNo = 1 }) {
  const buildUrl = (p) =>
    "https://apis.data.go.kr/1160100/service/GetFnCoBasiInfoService/getFnCoOutl?" +
    qs({ serviceKey: SERVICE_KEY, fncoNm, crno, basDt, resultType: "json", ...p });
  if (!basDt && !fncoNm && !crno) return { error: "fncoNm(금융회사명)·crno(법인등록번호)·basDt(기준일자) 중 하나는 넣어야 합니다. 조건 없이는 전체 수백만 행의 2020년 자료부터 나옵니다." };
  const out = basDt || history || pageNo > 1
    ? { ...(await fetchAllPages((page) => buildUrl({ numOfRows, pageNo: page }), { numOfRows, pageNo })), ...(basDt ? {} : { 안내: "날짜별 이력을 오래된 순으로 돌려줍니다. 맨 앞 행은 2020년 자료이니 지금 값으로 쓰지 마세요." }) }
    : await latestOrHistory(buildUrl, { numOfRows, 이름: fncoNm || crno });
  // 합병 전 옛 법인이 같은 이름으로 계속 실린다(국민은행: 법인번호 3개).
  const crnos = new Set((out.items || []).map((x) => `${x.fncoNm}|${x.crno}`));
  const names = [...new Set((out.items || []).map((x) => x.fncoNm))].filter((n) => [...crnos].filter((k) => k.startsWith(`${n}|`)).length > 1);
  if (names.length) out.같은이름_여러법인 = `${names.join(", ")}: 이름이 같은 법인이 여럿 실려 있습니다(합병으로 없어진 옛 법인 포함). 법인등록번호(crno)로 지금 법인을 확인한 뒤 그 행만 쓰세요 — DART 기업개황의 법인등록번호와 대조하면 됩니다.`;
  return out;
}

// ---------------------------------------------------------------------------
// 3) 금융위원회_공시정보 — get_disclosure_info (33개 오퍼레이션 통합)
// ---------------------------------------------------------------------------
// 검증: 2026-07-25, 공식 "오픈API 활용자가이드_금융위원회_공시정보_V2.docx"에서 33개
// 오퍼레이션명·파라미터 전체 확보 + 2건(배당/합병) 실데이터 curl 교차검증 완료.
// 분할(#29)은 가이드에 crno가 없지만 실제로는 먹는다(2026-12-27 실측: 전체 618건, crno를 주면 그 회사 것만).
// 대부분 crno+basDt 조합이나, 예외: #12/13은 basDt 대신 전용 일자 파라미터, #29(분할)는 가이드에 crno가 없다.
export const DISCLOSURE_TYPES = {
  dividend: { op: "getDiviDiscInfo_V2", label: "배당공시정보조회" },
  rights_offering: { op: "getCapiIncrWithConsDiscInfo_V2", label: "유상증자결정공시정보조회" },
  bonus_issue: { op: "getBonuIssuDiscInfo_V2", label: "무상증자결정공시정보조회" },
  rights_bonus_issue: { op: "getCapiIncrWithConsBonuIssuDiscInfo_V2", label: "유무상증자결정공시정보조회", extraParam: "enpCorpNm" },
  shareholders_meeting: { op: "getGeneMeetStocPublNotiDiscInfo_V2", label: "주주총회소집공고공시정보조회", extraParam: "corpNm" },
  asset_transfer_putback: { op: "getAsseTranPutBackOptiDiscInfo_V2", label: "자산양수도(기타)_풋백옵션공시정보조회" },
  default_occurrence: { op: "getDishDiscInfo_V2", label: "부도발생공시정보조회" },
  business_suspension: { op: "getBusiSuspDiscInfo_V2", label: "영업정지공시정보조회" },
  rehabilitation: { op: "getReviProcDiscInfo_V2", label: "회생절차개시신청공시정보조회" },
  dissolution: { op: "getDissReasDiscInfo_V2", label: "해산사유발생공시정보조회" },
  capital_decrease: { op: "getReduCapiDiscInfo_V2", label: "감자결정공시정보조회" },
  creditor_management: { op: "getProcByCredBankDiscInfo_V2", label: "채권은행등의관리절차개시공시정보조회", dateParam: "mngOpngDecsDt", noBasDt: true },
  lawsuit: { op: "getLitiEtcDiscInfo_V2", label: "소송등의제기공시정보조회", dateParam: "lwstSggsDt", noBasDt: true },
  overseas_listing: { op: "getOffsSecuMarkListDiscInfo_V2", label: "해외증권시장주권등상장공시정보조회", extraParam: "enpCorpNm" },
  overseas_delisting: { op: "getOffsSecuMarkDeliDiscInfo_V2", label: "해외증권시장주권등상장폐지공시정보조회" },
  convertible_bond: { op: "getCbRighIssuDiscInfo_V2", label: "전환사채권발행결정공시정보조회" },
  bond_with_warrant: { op: "getBwRighIssuDiscInfo_V2", label: "신주인수권부사채권발행결정공시정보조회" },
  exchangeable_bond: { op: "getEbRighIssuDiscInfo_V2", label: "교환사채권발행결정공시정보조회" },
  contingent_capital_bond: { op: "getAmorCoCoBondDisclInfo_V2", label: "상각형조건부자본증권발행결정공시정보조회" },
  treasury_stock_acquisition: { op: "getTreaStocRepuDiscInfo_V2", label: "자기주식취득결정공시정보조회" },
  treasury_stock_disposal: { op: "getTreaStocSellDiscInfo_V2", label: "자기주식처분결정공시정보조회", extraParam: "fncoCorpNm" },
  business_acquisition: { op: "getBusiInhetDiscInfo_V2", label: "영업양수결정공시정보조회" },
  business_transfer: { op: "getBusiConvDiscInfo_V2", label: "영업양도결정공시정보조회" },
  other_stock_acquisition: { op: "getStocSubsCertInheDiscInfo_V2", label: "타법인주식및출자증권양수결정공시정보조회", extraParam: "issuCmpyNm" },
  other_stock_transfer: { op: "getStocSubsCertConvDiscInfo_V2", label: "타법인주식및출자증권양도결정공시정보조회", extraParam: "issuCmpyNm" },
  bond_right_acquisition: { op: "getDebeRighInheDiscInfo_V2", label: "주권관련사채권양수결정공시정보조회", extraParam: "issuCmpyNm" },
  bond_right_transfer: { op: "getDebeRighConvDiscInfo_V2", label: "주권관련사채권양도결정공시정보조회", extraParam: "issuCmpyNm" },
  merger: { op: "getMnaDiscInfo_V2", label: "회사합병결정공시정보조회" },
  division: { op: "getSpilUpDiscInfo_V2", label: "회사분할결정공시정보조회" },
  division_merger: { op: "getDiviCombDiscInfo_V2", label: "회사분할합병결정공시정보조회" },
  stock_exchange_transfer: { op: "getStocExchTranDiscInfo_V2", label: "주식교환·이전결정공시정보조회" },
  stock_option_grant: { op: "getStocOptiRepo_V2", label: "주식매수선택권부여에관한신고조회" },
  outside_director_change: { op: "getOutsDireHumaResoAffaRepo_V2", label: "사외이사의선임·해임또는중도퇴임에관한신고조회" },
};

export async function getDisclosureInfo({ disclosureType, crno, basDt, extraValue, numOfRows = 10, pageNo = 1 }) {
  const spec = DISCLOSURE_TYPES[disclosureType];
  if (!spec) {
    return { error: `알 수 없는 disclosureType: ${disclosureType}. 사용 가능한 값: ${Object.keys(DISCLOSURE_TYPES).join(", ")}` };
  }
  const baseParams = { serviceKey: SERVICE_KEY, resultType: "json" };
  baseParams.crno = crno;
  if (!spec.noBasDt) baseParams.basDt = basDt;
  if (spec.dateParam) baseParams[spec.dateParam] = basDt; // creditor_management/lawsuit는 basDt 자리에 전용 일자 사용
  if (spec.extraParam && extraValue) baseParams[spec.extraParam] = extraValue;

  const result = await fetchAllPages(
    (page) =>
      `https://apis.data.go.kr/1160100/service/GetDiscInfoService_V2/${spec.op}?` +
      qs({ ...baseParams, numOfRows, pageNo: page }),
    { numOfRows, pageNo }
  );
  // 회사 조건을 원천이 무시하면 다른 회사 것이 섞인다. 받은 행으로 확인해 알린다.
  const others = crno ? (result.items || []).filter((x) => x.crno && x.crno !== String(crno).replace(/\D/g, "")).length : 0;
  return {
    ...result, disclosureType, label: spec.label,
    ...(others ? { 조건무시: `원천이 회사 조건을 지키지 않아 다른 회사 ${others}행이 섞였습니다. crno가 같은 행만 쓰세요.` } : {}),
    ...(!crno && !extraValue ? { 안내: "회사(crno)를 지정하지 않아 시장 전체 공시입니다." } : {}),
  };
}

// ---------------------------------------------------------------------------
// 4) 금융위원회_주식발행정보 — get_stock_issuance_info (4개 오퍼레이션 통합)
// ---------------------------------------------------------------------------
// 검증: 2026-07-25, 공식 "오픈API 활용자가이드_금융위원회_주식발행정보.docx"로 확인.
// ★ 4개 오퍼레이션 모두 basDt/crno/stckIssuCmpyNm(회사명) 3개 필터가 전부 선택(옵션)이며
// 필수 파라미터는 없음. 최초 구현 시 "basDt+isinCd+crno 모두 필수"라고 잘못 알고 있었고
// isinCd를 요청 파라미터로 잘못 넣었었는데, 공식 문서 확인 결과 isinCd는 응답 필드일 뿐
// 요청 파라미터가 아니며, 실제 회사명 필터는 stckIssuCmpyNm임을 확인하고 바로잡음.
// ★ 반드시 https 호출 (http 도메인 간헐적 타임아웃, 2026-07-08 확인).
// ★★ crno 필터 신뢰 불가 quirk (2026-07-26, 공식 활용자가이드 docx 대조로 확인):
// 문서(요청 메시지 명세 표)에는 getItemBasiInfo_V3(basic)의 crno가 항목구분 "0"(옵션) —
// 즉 필터 파라미터로 명시돼 있지만, 문서의 요청/응답 예제에는 crno를 실제로 넣은 사례가
// 없어 한 번도 검증된 적이 없었다. 실제로 crno만 넣고 호출하면(포니링크 crno로 실측)
// totalCount 1000짜리 무관한 전체 데이터가 그대로 반환되고, 같은 회사를 stckIssuCmpyNm
// (주식발행회사명)으로 걸면 정확히 1건만 반환된다 — 문서 스펙과 실제 API 동작이 어긋나는
// 사례. infoType=basic은 가능하면 stckIssuCmpyNm을 쓰고, crno만 있는 경우 결과에 경고
// note를 붙인다(다른 3개 오퍼레이션도 동일 위험이 있을 수 있으나 아직 개별 검증 전).
const STOCK_ISSUANCE_OPS = {
  basic: "getItemBasiInfo_V3", // 종목기본정보조회
  issuance: "getStocIssuInfo_V3", // 주식발행내역조회
  lockup: "getLockUpRetuInfo_V3", // 의무보호예수반환정보조회
  status: "getStocIssuStat_V3", // 주식발행현황조회
};

export async function getStockIssuanceInfo({ infoType, crno, basDt, stckIssuCmpyNm, history = false, numOfRows = 10, pageNo = 1 }) {
  const op = STOCK_ISSUANCE_OPS[infoType];
  if (!op) {
    return { error: `알 수 없는 infoType: ${infoType}. 사용 가능한 값: ${Object.keys(STOCK_ISSUANCE_OPS).join(", ")}` };
  }
  const baseParams = { serviceKey: SERVICE_KEY, crno, basDt, stckIssuCmpyNm, resultType: "json" };
  // 발행현황(status)만 날짜별로 쌓인다(종목정보·발행내역은 원천이 최신 기준일만 준다).
  if (infoType === "status" && !basDt && !history && pageNo === 1) {
    if (!crno && !stckIssuCmpyNm) return { error: "status는 stckIssuCmpyNm(회사명)·crno(법인등록번호)·basDt(기준일자) 중 하나가 필요합니다.", infoType };
    const latest = await latestOrHistory(
      (p) => `https://apis.data.go.kr/1160100/GetStocIssuInfoService_V3/${op}?` + qs({ ...baseParams, ...p }),
      { numOfRows, 이름: stckIssuCmpyNm || crno }
    );
    return { ...latest, infoType };
  }
  const result = await fetchAllPages(
    (page) =>
      `https://apis.data.go.kr/1160100/GetStocIssuInfoService_V3/${op}?` +
      qs({ ...baseParams, numOfRows, pageNo: page }),
    { numOfRows, pageNo }
  );
  if (result.error) return { ...result, infoType };

  const crnoOnlyUnreliable = infoType === "basic" && crno && !stckIssuCmpyNm;
  return {
    ...result,
    infoType,
    ...(infoType === "status" && history ? { 안내: "날짜별 이력을 오래된 순으로 돌려줍니다. 맨 앞 행을 지금 값으로 쓰지 마세요." } : {}),
    ...(crnoOnlyUnreliable
      ? {
          note: "infoType=basic에서 crno만으로는 결과가 제대로 필터링되지 않는 것으로 확인됐습니다(공식문서 스펙과 실제 API 동작 불일치). 특정 회사만 조회하려면 stckIssuCmpyNm(회사명)을 함께 지정하세요.",
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 5) 한국예탁결제원_기업정보서비스 — get_ksd_corp_info (issucoCustno 2단계 자동 해석)
// ---------------------------------------------------------------------------
// 기존 스킬 문서에서 검증됨. 핵심 가치: issucoCustno(KSD 내부 고유번호)를 호출자가
// 몰라도 되게 회사명/종목코드로 자동 해석 후 실제 조회를 수행.
const unescapeXml = (v) => String(v ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const ksdKey = (v) => unescapeXml(v).normalize("NFKC").replace(/\(주\)|주식회사/g, "").replace(/[\s&.,·()-]/g, "").replace(/앤/g, "").toLowerCase();
async function resolveIssucoCustno({ companyName, shortIsin }) {
  if (companyName) companyName = String(companyName).replace(/㈜|\(주\)|주식회사/g, "").trim();
  const op = shortIsin ? "getIssucoCustnoByShortIsin" : "getIssucoCustnoByNm";
  const params = shortIsin ? { shortIsin } : { issucoNm: companyName };
  // KSD CorpSvc 계열은 오퍼레이션마다 numOfRows/pageNo 허용 여부가 다름(ByNm은 허용,
  // ByShortIsin은 거부 — 2026-07-25 실제 확인된 비일관성). 전체 KSD 호출에서 페이지네이션
  // 파라미터를 아예 빼는 것으로 통일해서 안전하게 처리.
  // 2026-08-03 수정: 실제 원인은 URL이 원래 http://였던 것 — apis.data.go.kr을 http로
  // 호출하면 응답 없이 무한 대기하고(curl 직접 테스트로 20초 타임아웃까지 확인됨), 같은
  // 엔드포인트를 https로 바꾸면 1~6초 내 정상 응답함. get_ksd_corp_info(아래 getKsdCorpInfo
  // 최종 호출 포함) + get_circular_investment_status/get_conglomerate_finance_status
  // (공정위, 파일 하단) 총 4곳이 http://로 남아있던 것을 전부 https://로 통일.
  // AbortController 타임아웃은 그와 별개로 안전망으로 유지.
  const url =
    `https://apis.data.go.kr/B552481/CorpSvc/${op}?` +
    qs({ serviceKey: SERVICE_KEY, resultType: "json", ...params });
  // 2026-08-03: 타임아웃 시 rawFetch가 throw하므로 여기서 잡아 일관된 {error} 형태로 변환.
  let status, text;
  try {
    ({ status, text } = await rawFetch(url, 40000)); // 흔한 이름은 수천 곳이 와서 10초를 넘긴다(한화 14초)
  } catch (e) {
    return { error: `issucoCustno 해석 실패: fetch error: ${e.message}` };
  }
  const result = normalizeGwResponse(text);
  if (result.error) return { error: `issucoCustno 해석 실패: ${result.error}`, httpStatus: status };
  // 예탁원은 "젬백스&카엘"로 싣는데 흔히 "젬백스앤카엘"로 부른다.
  if (!result.items.length && !shortIsin && companyName.includes("앤")) return resolveIssucoCustno({ companyName: companyName.replace(/앤/g, "&") });
  if (!result.items.length) return { error: `예탁원에서 '${companyName || shortIsin}'을(를) 찾지 못했습니다(회사명·종목코드 확인). 띄어쓰기·영문 표기를 바꿔 다시 조회하세요.` };
  // 이름 검색은 부분일치라 펀드·계열사가 함께 온다('한화' 2,847곳, 첫 행은 펀드 — 2026-12-27 실측). 첫 행을 쓰지 않고
  // 이름이 같은 곳만 쓰며, 같은 이름이 여럿이면 상장사를 먼저 고른다. 못 고르면 후보를 돌려준다.
  const brief = (x) => ({ 이름: unescapeXml(x.issucoNm || x.repSecnNm), 시장: x.listNm || null, issucoCustno: x.issucoCustno });
  let it = result.items[0];
  let choice = { 방식: "종목코드" };
  if (!shortIsin) {
    const same = result.items.filter((x) => ksdKey(x.issucoNm) === ksdKey(companyName));
    if (same.length) {
      it = same.find((x) => x.listNm) || same[0];
      choice = { 방식: "이름 일치", ...(same.length > 1 ? { 같은이름_다른곳: same.filter((x) => x !== it).slice(0, 5).map(brief) } : {}) };
    } else if (result.items.length === 1) {
      choice = { 방식: "이름 일부만 일치 — 찾던 회사가 맞는지 확인" };
    } else {
      const firms = result.items.filter((x) => !/신탁|펀드|투자회사|유동화|\[|호$|호\(/.test(x.issucoNm || ""));
      return {
        error: `'${companyName}'과 이름이 같은 곳이 없고 이름에 이 말이 들어간 곳이 ${result.items.length}곳입니다. 하나로 정할 수 없어 조회하지 않았습니다(0건이 아닙니다). 후보에서 골라 정확한 이름이나 종목코드(shortIsin)로 다시 조회하세요.`,
        // 상장사, 그다음 이름이 그 말로 시작하는 곳부터(한화생명 → 한화생명보험)
        후보: [...(firms.length ? firms : result.items)]
          .sort((a, b) => (b.listNm ? 2 : 0) + (String(b.issucoNm).startsWith(companyName) ? 1 : 0) - (a.listNm ? 2 : 0) - (String(a.issucoNm).startsWith(companyName) ? 1 : 0))
          .slice(0, 20).map(brief),
        후보수: result.items.length,
      };
    }
  }
  return { issucoCustno: it.issucoCustno, issucoNm: unescapeXml(it.issucoNm || it.repSecnNm || companyName || "") || null, 조회회사: { ...brief(it), ...choice } };
}

const KSD_INFO_OPS = {
  basic: "getIssucoBasicInfo",
  stockChange: "getIssucoStkQtyChgList",
  corpAction: "getCorpActionDtList",
};

export async function getKsdCorpInfo({ companyName, shortIsin, infoType = "basic", listTpcd, dtTpcd, numOfRows = 10, pageNo = 1 }) {
  if (!companyName && !shortIsin) {
    return { error: "companyName 또는 shortIsin 중 하나는 필수입니다." };
  }
  const op = KSD_INFO_OPS[infoType];
  if (!op) {
    return { error: `알 수 없는 infoType: ${infoType}. 사용 가능한 값: ${Object.keys(KSD_INFO_OPS).join(", ")}` };
  }

  const resolved = await resolveIssucoCustno({ companyName, shortIsin });
  if (resolved.error) return resolved;
  const { issucoCustno, 조회회사 } = resolved;

  // KSD CorpSvc 3개 오퍼레이션(getIssucoBasicInfo/getIssucoStkQtyChgList/getCorpActionDtList)
  // 모두 numOfRows/pageNo를 붙이면 INVALID_REQUEST_PARAMETER_ERROR가 발생하는 quirk가
  // 있음(2026-07-25 실제 확인 — 페이지네이션 자체를 지원하지 않는 API, 서버가 고정된
  // 건수만 반환: stockChange는 최근 5건, corpAction은 최근 7일 이내 일정으로 고정).
  const params = { serviceKey: SERVICE_KEY, issucoCustno };
  if (infoType === "corpAction") {
    if (!listTpcd || !dtTpcd) {
      return { error: "infoType=corpAction은 listTpcd, dtTpcd가 필수입니다." };
    }
    params.listTpcd = listTpcd;
    params.dtTpcd = dtTpcd;
  }

  const url = `https://apis.data.go.kr/B552481/CorpSvc/${op}?` + qs(params);
  // 2026-08-03: 타임아웃 시 rawFetch가 throw하므로 여기서 잡아 일관된 {error} 형태로 변환.
  let status, text;
  try {
    ({ status, text } = await rawFetch(url));
  } catch (e) {
    return { error: `fetch error: ${e.message}`, issucoCustno, infoType };
  }
  const result = normalizeGwResponse(text);
  if (result.error) return { ...result, httpStatus: status, issucoCustno, infoType };
  const note =
    infoType === "corpAction"
      ? "원본 API 제약: 조회일로부터 최근 7일 이내 일정만 반환됩니다."
      : undefined;
  if (infoType === "stockChange") return await withFullStockChange(result, { issucoCustno, issucoNm: resolved.issucoNm || companyName, 조회회사 });
  // 예탁원 요청이 0건이면 어느 회사로 조회했는지 보고 판단하게 한다.
  return { ...result, 조회회사, issucoCustno, infoType, ...(note ? { note } : {}), ...(!result.items.length ? { 안내: `'${조회회사?.이름}'(으)로 조회했고 이 항목의 자료가 없습니다.` } : {}) };
}

// 2026-12-03: 예탁원 getIssucoStkQtyChgList는 원천에서 최근 5건만 돌려준다(페이지 지원 없음).
// 이 5건을 '전부'로 읽어 주식전환 건수·합계를 틀리게 쓴 일이 두 번 있었다(메가존클라우드 — 예탁원 5행,
// 금융위 주식발행내역 보통주 주식전환 21행). 그래서 stockChange는 금융위 주식발행내역(전 기간)을
// 같은 회사 이름으로 받아 전체 변동과 사유·주식종류별 건수·합계를 함께 돌려준다.
async function withFullStockChange(ksd, { issucoCustno, issucoNm, 조회회사 }) {
  const ksdRows = ksd.items || [];
  let full = null;
  let fullErr = null;
  if (issucoNm) {
    const r = await getStockIssuanceInfo({ infoType: "issuance", stckIssuCmpyNm: issucoNm, numOfRows: 100, pageNo: 1 });
    if (r.error) fullErr = r.error;
    else {
      const exact = (r.items || []).filter((x) => x.stckIssuCmpyNm === issucoNm);
      let rows = exact.length ? exact : r.items || [];
      // 기준일(basDt)이 여러 날 섞여 오면 같은 발행이 날마다 반복되므로 가장 최근 기준일 행만 쓴다.
      const latest = rows.reduce((m, x) => (x.basDt && x.basDt > m ? x.basDt : m), "");
      if (latest) rows = rows.filter((x) => x.basDt === latest);
      full = {
        rows,
        truncated: !!r.truncated,
        nameMatch: exact.length ? "정확" : "부분(이름이 정확히 같은 행 없음 — 다른 회사가 섞였는지 확인)",
        basDt: rows[0] ? rows[0].basDt : null,
      };
    }
  } else fullErr = "회사 이름을 알 수 없어 금융위 주식발행내역을 부르지 못함";
  const out = {
    범위안내:
      "예탁원 발행주식변동(getIssucoStkQtyChgList)은 원천 API가 최근 5건만 돌려줍니다(페이지 지원 없음). 변동 건수·합계·기간은 아래 전체변동(금융위 주식발행내역, 전 기간)으로 쓰고, 예탁원최근5건을 전체로 쓰지 마세요.",
    조회회사,
    issucoCustno,
    infoType: "stockChange",
  };
  if (full) {
    const groups = new Map();
    for (const x of full.rows) {
      const kind = x.scrsItmsKcdNm || x.isinCdNm || x.scrsItmsKcd || "";
      const key = `${x.stckIssuRcdNm || x.stckIssuRcd}|${kind}`;
      const g = groups.get(key) || { 발행사유: x.stckIssuRcdNm || x.stckIssuRcd, 주식종류: kind, 건수: 0, 주식수합계: 0, 첫발행일: null, 마지막발행일: null };
      g.건수++;
      g.주식수합계 += Number(x.issuStckCnt) || 0;
      const d = x.stckIssuDt || "";
      if (d && (!g.첫발행일 || d < g.첫발행일)) g.첫발행일 = d;
      if (d && (!g.마지막발행일 || d > g.마지막발행일)) g.마지막발행일 = d;
      groups.set(key, g);
    }
    out.전체변동요약 = [...groups.values()].sort((a, b) => (b.마지막발행일 || "").localeCompare(a.마지막발행일 || ""));
    out.전체변동 = {
      출처: "금융위원회 주식발행내역(GetStocIssuInfoService_V3/getStockIssuInfo)",
      기준일: full.basDt,
      이름일치: full.nameMatch,
      행수: full.rows.length,
      ...(full.truncated ? { 잘림: true, 잘림안내: "금융위 자료가 자동 페이지 상한에서 잘렸습니다. get_stock_issuance_info(infoType=issuance)로 pageNo를 이어 받으세요." } : {}),
      rows: full.rows.map((x) => ({ 발행일: x.stckIssuDt, 주식종류: x.scrsItmsKcdNm || x.isinCdNm, 종목명: x.isinCdNm, 발행사유: x.stckIssuRcdNm, 주식수: Number(x.issuStckCnt), 회차: x.stckIssuDcnt })),
    };
    out.전체변동요약안내 = "우선주가 보통주로 바뀐 '주식전환'은 우선주 행이 음수(감소), 보통주 행이 양수(증가)로 함께 실립니다. 건수·주식수는 주식종류별로 따로 쓰세요.";
  } else {
    out.전체변동오류 = fullErr;
  }
  out.예탁원최근5건 = { totalCount: ksd.totalCount, items: ksdRows };
  return out;
}

// ---------------------------------------------------------------------------
// 6) 공정거래위원회 — get_circular_investment_status (대기업집단 순환출자 현황)
// ---------------------------------------------------------------------------
// 검증됨. ★ pageNo 없으면 resultCode 97 "not current" 오류가 발생하는 원본 API 버그를
// 기본값 1로 내부 흡수. 자산 5조원 이상 대규모기업집단 소속사만 데이터 존재 — 그 외는
// NODATA가 정상(오류 아님).
export async function getCircularInvestmentStatus({ presentnYm, pageNo = 1, numOfRows = 100 }) {
  if (!presentnYm) return { error: "presentnYm(공개년월, 예: 202505)은 필수입니다." };
  const baseParams = { serviceKey: SERVICE_KEY, presentnYm, resultType: "json" };
  const result = await fetchAllPages(
    (page) =>
      "https://apis.data.go.kr/1130000/grupRotatInvstmntList/grupRotatInvstmntListApi?" +
      qs({ ...baseParams, numOfRows, pageNo: page }),
    { numOfRows, pageNo }
  );
  if (result.error) return result;
  return {
    ...result,
    note: result.totalCount === 0 ? "자산 5조원 이상 대규모기업집단 소속사만 데이터가 존재합니다. 0건은 정상일 수 있습니다." : result.note,
  };
}

// ---------------------------------------------------------------------------
// 7) 공정거래위원회 — get_conglomerate_finance_status (대기업집단 소속회사 재무현황)
// ---------------------------------------------------------------------------
// 검증됨. 자산 5조원 이상 대규모기업집단 소속사만 데이터 존재.
export async function getConglomerateFinanceStatus({ presentnYear, pageNo = 1, numOfRows = 100 }) {
  if (!presentnYear) return { error: "presentnYear(공개년도, 예: 2025)는 필수입니다." };
  const baseParams = { serviceKey: SERVICE_KEY, presentnYear, resultType: "json" };
  const result = await fetchAllPages(
    (page) =>
      "https://apis.data.go.kr/1130000/financeCompSttusList/financeCompSttusListApi?" +
      qs({ ...baseParams, numOfRows, pageNo: page }),
    { numOfRows, pageNo }
  );
  if (result.error) return result;
  return {
    ...result,
    note: result.totalCount === 0 ? "자산 5조원 이상 대규모기업집단 소속사만 데이터가 존재합니다. 0건은 정상일 수 있습니다." : result.note,
  };
}
