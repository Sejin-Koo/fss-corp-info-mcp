# fss-corp-info-mcp

외부기업(영업대상·협력후보·M&A 대상) 리서치를 위해 금융위원회 3종·예탁결제원·공정거래위원회
2종, 총 6개 원본 API를 7개 도구로 통합합니다.

## 엔드포인트

```
https://fss-corp-info-mcp.vercel.app/api/mcp
```

인증 불필요 (서버가 자체적으로 `PUBLIC_DATA_PORTAL_KEY` 환경변수를 보유).

## 환경변수 (Vercel)

```
PUBLIC_DATA_PORTAL_KEY=<공공데이터포털 일반 인증키(Decoding)>
```

## 제공 도구 (7개)

1. **get_corp_basic_info({ crno, infoType?, basDt?, nameFilter? })** — 금융위 기업기본정보
   3개 오퍼레이션 통합: overview(getCorpOutline_V2, 기본값 — 기업개요), affiliates
   (getAffiliate_V2 — 계열회사 현황), subsidiaries(getConsSubsComp_V2 — 연결대상 종속기업
   현황, 자산규모·지배관계근거 포함).
2. **get_financial_company_info({ fncoNm?, crno?, basDt? })** — 금융위
   금융회사기본정보(getFnCoOutl). 은행/증권/보험 등 금융회사 전용.
3. **get_disclosure_info({ disclosureType, crno?, basDt?, extraValue? })** — 금융위
   공시정보(GetDiscInfoService_V2) 33개 오퍼레이션을 `disclosureType` enum 하나로 통합.
4. **get_stock_issuance_info({ infoType, crno?, basDt?, isinCd? })** — 금융위
   주식발행정보(GetStocIssuInfoService_V3) 4종 통합.
5. **get_ksd_corp_info({ companyName?, shortIsin?, infoType?, listTpcd?, dtTpcd? })** —
   예탁결제원 기업정보. issucoCustno 2단계 조회를 자동 해석해서 흡수.
6. **get_circular_investment_status({ presentnYm, pageNo? })** — 공정위 대규모기업집단
   순환출자 현황.
7. **get_conglomerate_finance_status({ presentnYear, pageNo? })** — 공정위 대규모기업집단
   소속회사 재무현황.

## 이 서버가 흡수하는 quirk (실사용 검증에서 발견)

- **get_corp_basic_info**: 데이터 설명이 "개요·계열회사·연결대상종속기업 정보를 통합
  제공"이라고 되어 있어 최초 구현 시 단일 오퍼레이션으로 오판했으나, 공식
  "오픈API 활용자가이드_금융위원회_기업기본정보.docx"로 확인한 결과 실제로는
  `getCorpOutline_V2`/`getAffiliate_V2`/`getConsSubsComp_V2` 3개의 별도 오퍼레이션임을
  확인하고 바로잡음 (2026-07-25).
- **get_financial_company_info**: 파라미터명이 `finCoNm`/`corpNm`이 아니라 정확히
  `fncoNm`이어야 함. 틀린 이름을 쓰면 에러 없이 `resultCode 00`과 함께 조회조건과 무관한
  전체 데이터(227만+건)의 첫 레코드를 그대로 반환하는 조용한 실패가 발생 (2026-07-25 실제
  확인). 도구가 올바른 파라미터명을 강제하므로 이 문제가 발생하지 않음.
- **get_disclosure_info**: 33개의 서로 다른 오퍼레이션명(`get{Type}DiscInfo_V2` 패턴)과
  파라미터 조합(대부분 crno+basDt이나 일부는 전용 일자 파라미터 또는 crno 없음)을
  `disclosureType` enum 하나로 통합. 매핑 근거는 공식 "오픈API 활용자가이드_금융위원회_
  공시정보_V2.docx"에서 33개 전체 확보 후 2건(배당/합병) 실데이터로 교차검증 (2026-07-25).
- **get_ksd_corp_info**: issucoCustno(KSD 내부 고유번호)를 회사명/종목코드로 먼저 조회한
  뒤 실제 정보를 조회해야 하는 2단계 구조를 자동화. KSD CorpSvc 계열 전체가
  numOfRows/pageNo를 붙이면 INVALID_REQUEST_PARAMETER_ERROR가 나는 quirk가 있고, 심지어
  같은 계열 안에서도 비일관적(`getIssucoCustnoByNm`은 허용, `getIssucoCustnoByShortIsin`은
  거부)이라 KSD 호출 전체에서 페이지네이션 파라미터를 아예 빼는 것으로 통일 (2026-07-25 확인).
- **NODATA_ERROR 처리**: 이 API 생태계 전체의 관례상 NODATA_ERROR는 "정상, 데이터 없음"이지
  실패가 아닌데, 초기 구현은 이를 에러로 잘못 표시했음. 모든 도구에서 NODATA_ERROR를
  `{totalCount: 0, items: []}` 정상 응답으로 처리하도록 수정 (2026-07-25, get_ksd_corp_info의
  corpAction 조회 중 실제로 발견).
- **get_circular_investment_status / get_conglomerate_finance_status**: 공정위 API는
  `resultType=json`을 줘도 항상 XML을 반환하고, 응답 구조도 금융위 계열의 `response.header/
  body` 중첩 구조가 아니라 루트 태그가 서비스명인 평면 구조(`<grupRotatInvstmntList>
  <resultCode>...<totalCount>...`)라 별도 파싱 분기를 추가 (2026-07-25 로컬 스모크테스트로
  발견 — 초기 구현에서는 이 케이스를 놓쳐서 데이터가 있어도 항상 0건으로 나오는 버그가
  있었음).
- **get_circular_investment_status**: `pageNo` 파라미터가 없으면 원본 API가 resultCode 97
  "not current" 오류를 내는 버그를 기본값 1로 내부 흡수.
- **get_stock_issuance_info**: 최초 구현 시 "basic 조회는 basDt+isinCd+crno 모두 필수"라고
  잘못 알고 있었으나, 공식 "오픈API 활용자가이드_금융위원회_주식발행정보.docx" 확인 결과
  4개 오퍼레이션 모두 basDt/crno/stckIssuCmpyNm(회사명) 3개 필터가 전부 선택사항이며,
  isinCd는 요청 파라미터가 아니라 응답 필드였음을 확인하고 바로잡음 (2026-07-25). 반드시
  https로 호출 (http 도메인 간헐적 타임아웃, 2026-07-08 확인).
- **get_ksd_corp_info(corpAction)**: "[한국예탁결제원 기업정보서비스] 주식권리일정
  조회_세부항목.hwp" 공식 문서로 dtTpcd 코드가 기존에 알던 3~4개 예시보다 훨씬 많은
  20여개임을 확인, listTpcd/dtTpcd 외 숨은 필수 파라미터는 없음을 재확인 (2026-07-25).
- **get_circular_investment_status**: "오픈API활용가이드_기업집단별 순환출자 현황
  조회_공정거래위원회_211026.docx" 공식 문서로 파라미터가 presentnYm/numOfRows/pageNo
  3개(전부 필수)뿐이며 숨은 필터나 추가 오퍼레이션이 없음을 확인 (2026-07-25).
- **get_conglomerate_finance_status**: 이 오퍼레이션은 공식 활용자가이드 문서가 존재하지
  않아(2026-07-25 확인 시도) 라이브 curl 테스트로만 검증됨 — 향후 문서가 발견되면 추가
  교차검증 권장.
- 모든 도구에서 fast-xml-parser 기본 `parseTagValue: true`가 `resultCode: "00"`을 숫자
  0으로 파싱해버리는 문제(public-data-portal-mcp/kipris-mcp에서 반복 발견된 버그 클래스)를
  `parseTagValue: false`로 방지.
- **페이지네이션 truncate 버그 (2026-07-26 발견·수정)**: `numOfRows` 기본값(10)보다
  `totalCount`가 큰 경우 첫 페이지만 반환하고 자동으로 나머지를 채워주지 않는 문제가
  실측 비교(dart-mcp와의 토큰/속도 비교 테스트 중) 과정에서 발견됨 — 포니링크
  배당공시정보조회 totalCount=11인데 10건만 반환되던 사례. `fetchAllPages()` 헬퍼를 추가해
  `get_corp_basic_info`/`get_financial_company_info`/`get_disclosure_info`/
  `get_stock_issuance_info`/`get_circular_investment_status`/
  `get_conglomerate_finance_status` 6개 도구가 totalCount에 도달할 때까지 자동으로 페이지를
  순회해서 합쳐 반환하도록 수정(KSD 계열 3개는 애초에 페이지네이션 자체를 지원하지 않아
  제외). 무한 확장을 막기 위해 최대 5페이지(기본 numOfRows 10 기준 최대 50건)까지만
  자동 조회하고, 그 이상은 `truncated:true` + 안내 note와 함께 남은 건 반환.
- **get_stock_issuance_info(basic)의 crno 필터 신뢰 불가 (2026-07-26 발견)**: 위 페이지네이션
  버그를 고치다가 부작용으로 새로 드러남 — `crno`만으로 조회하면 그 회사로 필터링되지 않고
  무관한 totalCount 1000짜리 전체 데이터가 그대로 반환됨. 공식
  "오픈API 활용자가이드_금융위원회_주식발행정보.docx"의 요청 메시지 명세 표에는 `crno`가
  항목구분 "0"(옵션 필터)으로 명시돼 있으나, 문서의 요청/응답 예제에는 crno를 실제로 넣은
  사례가 없어 검증된 적이 없었고, 실측 결과 문서 스펙과 실제 API 동작이 어긋남을 확인
  (`stckIssuCmpyNm`으로 걸면 정확히 1건만 반환되는 것으로 대조 확인). infoType=basic에서
  crno만 있고 stckIssuCmpyNm이 없으면 응답에 경고 note를 자동으로 붙이도록 수정. 다른 3개
  오퍼레이션(issuance/lockup/status)도 동일 위험이 있을 수 있으나 아직 개별 검증 전 — 향후
  확인 필요.

## 이 서버가 하지 않는 것

- 가맹정보 3종(가맹본부 일반정보·재무정보·브랜드 가맹점정보): 프랜차이즈 파트너십 검토라는
  별도 업무 목적이라 범위 밖. `company-financial-lookup` 스킬에 raw API로 유지.
- KRX 시세 데이터: 사용 빈도가 낮고 quirk도 없어 이번 범위에서 제외.
- 33개 공시유형의 응답 필드는 유형마다 완전히 다르므로 정규화하지 않고 원본 필드명 그대로
  반환합니다.

## 실사용 검증 이력 (2026-07-25)

- `get_corp_basic_info`: 삼성전자(crno=1301110006246)로 실데이터 확인.
- `get_financial_company_info`: 국민은행(fncoNm 파라미터)으로 실데이터 확인 + 잘못된
  파라미터명 사용 시 조용한 실패 버그 확인.
- `get_disclosure_info`: 배당공시(삼성전자), 합병공시(포스코/포스하이메탈 실제 사례)로
  실데이터 확인. 33개 오퍼레이션명·파라미터는 공식 활용자가이드 문서로 확보.
- `get_stock_issuance_info`, `get_ksd_corp_info`, `get_circular_investment_status`,
  `get_conglomerate_finance_status`: 기존 `company-financial-lookup` 스킬에서 이미 검증된
  내용을 그대로 반영.
