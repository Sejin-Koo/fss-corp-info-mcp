// fss-corp-info-mcp / lib/server.js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getCorpBasicInfo,
  getFinancialCompanyInfo,
  getDisclosureInfo,
  DISCLOSURE_TYPES,
  getStockIssuanceInfo,
  getKsdCorpInfo,
  getCircularInvestmentStatus,
  getConglomerateFinanceStatus,
} from "./fss_client.js";

const disclosureTypeKeys = Object.keys(DISCLOSURE_TYPES);

export function buildServer() {
  const server = new McpServer({
    name: "fss-corp-info-mcp",
    version: "1.0.0",
  });

  server.tool(
    "get_corp_basic_info",
    "금융위원회 기업기본정보 조회. infoType으로 3종 선택: overview(기업개요 — 대표자, " +
      "설립일, 업종, 종업원수, 상장여부, 감사인, 감사의견 등, 기본값), affiliates(계열회사 " +
      "현황), subsidiaries(연결대상 종속기업 현황 — 주소, 사업내용, 자산규모, 지배관계근거 " +
      "포함). 영업대상·협력후보·M&A 대상 기업의 기본 프로필 및 계열/종속구조 확인에 " +
      "사용하세요.",
    {
      crno: z.string().describe("법인등록번호 13자리 (하이픈 없이)"),
      infoType: z.enum(["overview", "affiliates", "subsidiaries"]).default("overview"),
      basDt: z.string().optional().describe("기준일자 YYYYMMDD (생략 시 최신)"),
      nameFilter: z.string().optional().describe("결과를 특정 회사명으로 좁히고 싶을 때(계열회사명/종속기업명 등)"),
      numOfRows: z.number().int().min(1).max(100).default(10),
      pageNo: z.number().int().min(1).default(1),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getCorpBasicInfo(args), null, 2) }] })
  );

  server.tool(
    "get_financial_company_info",
    "금융위원회 금융회사기본정보 조회. 은행/증권/보험 등 금융회사 전용 — 일반 기업은 " +
      "NODATA가 정상입니다. 회사명은 반드시 fncoNm 파라미터로 전달하세요(도구가 자동 처리). " +
      "날마다 한 줄씩 쌓이는 자료라 기준일을 안 주면 가장 최근 하루치만 돌려줍니다(기준일 필드 참고).",
    {
      fncoNm: z.string().optional().describe("금융회사명 (예: '국민은행')"),
      crno: z.string().optional().describe("법인등록번호"),
      basDt: z.string().optional().describe("기준일자 YYYYMMDD (생략 시 최신)"),
      history: z.union([z.boolean(), z.enum(["true", "false"])]).transform((v) => v === true || v === "true").optional().describe("true면 날짜별 이력을 오래된 순으로"),
      numOfRows: z.number().int().min(1).max(100).default(10),
      pageNo: z.number().int().min(1).default(1),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getFinancialCompanyInfo(args), null, 2) }] })
  );

  server.tool(
    "get_disclosure_info",
    "금융위원회 공시정보 조회 — 배당·유상증자·무상증자·주주총회·부도·영업정지·회생절차·해산·" +
      "감자·소송·전환사채·신주인수권부사채·교환사채·자기주식취득처분·영업양수도·타법인주식양수도·" +
      "합병·분할·주식교환이전·주식매수선택권·사외이사변경 등 33종 공시유형을 disclosureType " +
      "하나로 조회합니다(원본은 33개의 서로 다른 오퍼레이션명이나 이 도구가 통합). " +
      `사용 가능한 disclosureType: ${disclosureTypeKeys.join(", ")}.`,
    {
      disclosureType: z.enum(disclosureTypeKeys).describe("공시 유형"),
      crno: z.string().optional().describe("법인등록번호 — 생략하면 시장 전체 공시"),
      basDt: z.string().optional().describe("기준일자 YYYYMMDD (creditor_management/lawsuit는 해당 유형 전용 일자로 내부 치환됨)"),
      extraValue: z.string().optional().describe("일부 유형(rights_bonus_issue, shareholders_meeting, overseas_listing, treasury_stock_disposal, other_stock_acquisition/transfer, bond_right_acquisition/transfer)에서 쓰이는 회사명 필터 — 필요 여부는 도구 응답의 label로 유형명을 확인 후 판단"),
      numOfRows: z.number().int().min(1).max(100).default(10),
      pageNo: z.number().int().min(1).default(1),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getDisclosureInfo(args), null, 2) }] })
  );

  server.tool(
    "get_stock_issuance_info",
    "금융위원회 주식발행정보 조회. infoType으로 4종 선택: basic(종목기본정보), " +
      "issuance(주식발행내역), lockup(의무보호예수반환정보), status(주식발행현황). " +
      "crno/basDt/stckIssuCmpyNm(회사명) 모두 선택 파라미터이며 필수 파라미터는 없습니다. " +
      "status는 날마다 쌓이는 자료라 기준일을 안 주면 가장 최근 하루치만 돌려줍니다.",
    {
      infoType: z.enum(["basic", "issuance", "lockup", "status"]),
      crno: z.string().optional().describe("법인등록번호"),
      basDt: z.string().optional().describe("기준일자 YYYYMMDD (생략 시 최신)"),
      stckIssuCmpyNm: z.string().optional().describe("주식발행회사명"),
      history: z.union([z.boolean(), z.enum(["true", "false"])]).transform((v) => v === true || v === "true").optional().describe("status 전용. true면 날짜별 이력을 오래된 순으로"),
      numOfRows: z.number().int().min(1).max(100).default(10),
      pageNo: z.number().int().min(1).default(1),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getStockIssuanceInfo(args), null, 2) }] })
  );

  server.tool(
    "get_ksd_corp_info",
    "한국예탁결제원(KSD) 기업정보 조회. 회사명(companyName) 또는 종목코드(shortIsin)만 " +
      "입력하면 도구가 내부적으로 issucoCustno(KSD 고유번호)를 자동 해석 후 조회합니다 — " +
      "issucoCustno를 몰라도 됩니다. infoType: basic(기업기본정보), " +
      "stockChange(발행주식변동 — 예탁원 원천은 최근 5건뿐이라, 도구가 금융위 주식발행내역 전 기간을 함께 받아 전체변동·사유별 건수·합계(전체변동요약)를 돌려줌. 건수·합계는 전체변동으로 씀), corpAction(주식권리일정 — 조회일로부터 " +
      "최근 7일 이내 일정만 반환되는 원본 API 제약 있음, listTpcd+dtTpcd 필수).",
    {
      companyName: z.string().optional().describe("회사명 (shortIsin 없을 때 필수)"),
      shortIsin: z.string().optional().describe("종목코드 (companyName 없을 때 필수)"),
      infoType: z.enum(["basic", "stockChange", "corpAction"]).default("basic"),
      listTpcd: z.enum(["11", "12", "13", "14", "50"]).optional().describe("11유가/12코스닥/14코넥스/13K-OTC/50기타비상장 (infoType=corpAction 필수)"),
      dtTpcd: z.string().optional().describe("일자구분코드 (infoType=corpAction 필수). 주요 코드: 01기준일/03권리락일/04명부폐쇄기간/05구주권제출일/07주식발행일/08교부일/09상장일/10배당지급일/12단주대금지급일/14교부금지급일/16우리사주청약일/17주주청약일/18공모청약일/19납입일/21총회개최일/24이사회결의공시일/30매수대금지급일/31합병기일 등(공식 가이드 문서 기준, 총 20여개 코드 존재)"),
      numOfRows: z.number().int().min(1).max(100).default(10),
      pageNo: z.number().int().min(1).default(1),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getKsdCorpInfo(args), null, 2) }] })
  );

  server.tool(
    "get_circular_investment_status",
    "공정거래위원회 대규모기업집단 순환출자 현황 조회. 자산 5조원 이상 대규모기업집단 " +
      "소속사만 데이터가 존재합니다 — 그 외 기업은 0건이 정상입니다. 영업대상이 대기업집단 " +
      "소속인지, 순환출자 구조를 갖고 있는지 확인할 때 사용하세요.",
    {
      presentnYm: z.string().describe("공개년월 YYYYMM (예: 202505)"),
      pageNo: z.number().int().min(1).default(1),
      numOfRows: z.number().int().min(1).max(200).default(100),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getCircularInvestmentStatus(args), null, 2) }] })
  );

  server.tool(
    "get_conglomerate_finance_status",
    "공정거래위원회 대규모기업집단 소속회사 재무현황 조회. 자산 5조원 이상 대규모기업집단 " +
      "소속사만 데이터가 존재합니다 — 그 외 기업은 0건이 정상입니다.",
    {
      presentnYear: z.string().describe("공개년도 YYYY (예: 2025)"),
      pageNo: z.number().int().min(1).default(1),
      numOfRows: z.number().int().min(1).max(200).default(100),
    },
    async (args) => ({ content: [{ type: "text", text: JSON.stringify(await getConglomerateFinanceStatus(args), null, 2) }] })
  );

  return server;
}
