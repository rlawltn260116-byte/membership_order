// 보필 우편번호 검색 응답의 오프라인 판정. 조회·저장·주문 기능 없음.
// 접두어 유사성으로 지역을 추측하지 않는다. 이 표에 적힌 별칭만 같은 지역이다.
export const provinceAliases = Object.freeze({
  서울특별시: '서울', 서울: '서울', 부산광역시: '부산', 부산: '부산', 대구광역시: '대구', 대구: '대구',
  // 광주·전남은 통합 뒤 보필몰 주소 데이터가 '전남광주통합특별시'로 돌려준다. 시·군·구는 겹치지 않아 한 지역으로 본다.
  인천광역시: '인천', 인천: '인천', 광주광역시: '전남광주', 광주: '전남광주', 전남광주통합특별시: '전남광주',
  대전광역시: '대전', 대전: '대전',
  울산광역시: '울산', 울산: '울산', 세종특별자치시: '세종', 세종: '세종', 경기도: '경기', 경기: '경기',
  강원도: '강원', 강원특별자치도: '강원', 강원: '강원', 충청북도: '충북', 충북: '충북',
  충청남도: '충남', 충남: '충남', 전라북도: '전북', 전북특별자치도: '전북', 전북: '전북',
  전라남도: '전남광주', 전남: '전남광주', 경상북도: '경북', 경북: '경북', 경상남도: '경남', 경남: '경남',
  제주특별자치도: '제주', 제주도: '제주', 제주: '제주',
});
const clean = value => typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
const region = name => Object.hasOwn(provinceAliases, name) ? provinceAliases[name] : name;
const hold = reason => ({ decision: 'HOLD', reason: `우편번호 보류: ${reason}`, postcode: '', roadAddress: '', detail: '' });
// 숫자 사이의 점·가운데 점 계열은 '3.15대로'와 '3·15대로'(공식 표기)를 같은 도로로 맞춘다. '315대로'는 그대로 달라야 한다(12-31).
const digitSeparator = /(\d)[.\u00B7\u318D\u2027\u30FB\uFF65](?=\d)/g;
const locationKey = name => name.replace(digitSeparator, '$1\u00B7');

function splitAddress(address, kind) {
  const tokens = clean(address).split(' ');
  for (let i = 1; i < tokens.length - 1; i++) {
    const location = tokens[i];
    if (!(kind === 'road' ? /^[가-힣A-Za-z0-9.·\u318D\u2027\u30FB\uFF65]+(?:로|길)$/ : /^[가-힣A-Za-z0-9.·\u318D\u2027\u30FB\uFF65]+(?:동|리)$/).test(location)) continue;
    // 지번의 산 표시는 본번·부번과 별도로 정확히 대조한다.
    const mountain = kind === 'ground' && (tokens[i + 1] === '산' || tokens[i + 1].startsWith('산'));
    const offset = mountain && tokens[i + 1] === '산' ? 2 : 1;
    const number = /^(\d+)(?:-(\d+))?($|[,(].*)/.exec((tokens[i + offset] || '').replace(mountain ? /^산/ : /^$/, ''));
    if (!number || Number(number[1]) < 1) continue;
    const head = tokens.slice(0, i);
    // 지역이 빠졌거나 시·군·구가 아닌 토큰이 섞이면 자동 확정하지 않는다.
    if ((!Object.hasOwn(provinceAliases, head[0]) && !/(?:도|특별시|광역시|특별자치시)$/.test(head[0])) ||
        head.slice(1).some(token => !/(?:시|군|구|읍|면)$/.test(token))) continue;
    const province = head[0];
    head[0] = region(head[0]);
    if (head.length < 2 && head[0] !== '세종') continue;
    if (![Number(number[1]), Number(number[2] || 0)].every(Number.isSafeInteger)) continue;
    return { kind, province, head, location, locationKey: locationKey(location), main: Number(number[1]), sub: Number(number[2] || 0), mountain,
      detail: clean([number[3], ...tokens.slice(i + offset + 1)].join(' ')).replace(/^[, ]+/, '') };
  }
  return null;
}

const same = (left, right) => left && right && JSON.stringify(left.head) === JSON.stringify(right.head) &&
  left.locationKey === right.locationKey && left.main === right.main && left.sub === right.sub && left.mountain === right.mountain;
const baseOnly = parsed => parsed && (!parsed.detail || /^\([^()]*\)$/.test(parsed.detail));

// 보필몰 검색은 '전북'처럼 줄인 이름으로는 결과가 없는 경우가 있어 검색어에는 정식 이름을 쓴다.
const searchProvince = Object.freeze({
  서울: '서울특별시', 부산: '부산광역시', 대구: '대구광역시', 인천: '인천광역시', 광주: '광주광역시', 대전: '대전광역시',
  울산: '울산광역시', 세종: '세종특별자치시', 경기: '경기도', 강원: '강원특별자치도', 충북: '충청북도', 충남: '충청남도',
  전북: '전북특별자치도', 전남: '전라남도', 경북: '경상북도', 경남: '경상남도', 제주: '제주특별자치도',
});

export function bofeelPostcodeKeyword(address) {
  const parsed = splitAddress(address, 'road') || splitAddress(address, 'ground');
  if (!parsed) return null;
  const [, ...rest] = parsed.head;
  const raw = parsed.province, merged = region(raw);
  // 광주·전남은 한 지역으로 판정하지만 검색어에는 원본의 광주광역시·전라남도 구분을 그대로 쓴다.
  const searchName = searchProvince[raw] ?? (merged === '전남광주' ? raw : searchProvince[merged] ?? raw);
  return [searchName, ...rest, parsed.location, `${parsed.mountain ? '산' : ''}${parsed.main}${parsed.sub ? '-' + parsed.sub : ''}`].join(' ');
}

// 보필 주소 칸에는 검색된 도로명 주소가 괄호(동·건물명)까지 들어간다. 나머지 주소 맨 앞 괄호에서
// 그와 똑같은 이름만 뺀다(사용자 승인 12-28). 검색 주소에 없는 이름과 괄호 밖 글자는 지우지 않는다.
export function withoutRepeatedExtra(roadAddress, detail) {
  const text = clean(detail);
  const site = /\(([^()]*)\)$/.exec(clean(roadAddress)), own = /^\(([^()]*)\)(.*)$/.exec(text);
  if (!site || !own) return text;
  const key = value => value.replace(/\s+/g, '');
  const known = new Set(site[1].split(',').map(key).filter(Boolean));
  const names = own[1].split(',').map(clean).filter(Boolean);
  const left = names.filter(name => !known.has(key(name)));
  if (left.length === names.length) return text;
  return clean(`${left.length ? `(${left.join(', ')})` : ''}${own[2]}`).replace(/^[, ]+/, '');
}

export function resolveBofeelPostcode(address, response) {
  const source = splitAddress(address, 'road') || splitAddress(address, 'ground');
  if (!source) return hold('발주서의 시·군·구와 도로명·건물번호 또는 동·리·지번을 확정할 수 없습니다.');
  const data = response?.resultData;
  if (!data || String(data.codeData?.code) !== '0' || !Array.isArray(data.addressData) || data.addressData.length > 10000)
    return hold('검색 응답 구조 또는 성공 코드를 확인할 수 없습니다.');
  const candidates = data.addressData.filter(item => {
    if (!item || typeof item !== 'object') return false;
    const compared = splitAddress(source.kind === 'road' ? item.roadAddress : item.groundAddress, source.kind);
    return baseOnly(compared) && same(source, compared);
  });
  if (!candidates.length) return hold(
    '시·도 별칭표와 시·군·구, 도로명·건물번호 또는 동·리·지번이 정확히 일치하는 결과가 없습니다.');
  // 같은 건물이 건물명만 달리 여러 번 나오면 도로명·건물번호·우편번호가 모두 같을 때만 한 결과로 본다(사용자 승인 12-24).
  // 검색 순서와 관계없이 같은 값을 쓰도록 건물명이 덜 붙은 짧은 주소를 고른다.
  const item = [...candidates].sort((a, b) => clean(a.roadAddress).length - clean(b.roadAddress).length ||
    (clean(a.roadAddress) < clean(b.roadAddress) ? -1 : 1))[0];
  const road = splitAddress(item.roadAddress, 'road');
  if (candidates.length > 1 && candidates.some(other => other.zoneCode !== item.zoneCode || !same(road, splitAddress(other.roadAddress, 'road'))))
    return hold('시·군·구와 도로명·건물번호 또는 동·리·지번이 일치하는 결과가 2건 이상이고 우편번호나 도로명 주소가 서로 다릅니다.');
  if (!baseOnly(road) || JSON.stringify(source.head) !== JSON.stringify(road.head) ||
      typeof item.zoneCode !== 'string' || !/^\d{5}$/.test(item.zoneCode))
    return hold('검색 결과의 5자리 우편번호 또는 같은 지역의 도로명 주소를 확인할 수 없습니다.');
  return { decision: 'USE', reason: candidates.length > 1
    ? `주소 본번·부번이 일치하는 검색 결과 ${candidates.length}건의 도로명 주소와 우편번호가 모두 같습니다.`
    : '시·도 별칭표와 주소 본번·부번이 일치하는 검색 결과 1건을 확인했습니다.',
    postcode: item.zoneCode, roadAddress: clean(item.roadAddress), detail: source.detail };
}

// 이로움 주문서 주소(12-29). 판정은 보필과 같은 엄격 규칙(resolveBofeelPostcode)을 그대로 쓴다.
// 이로움의 다음 우편번호 창(공개 common.js의 win_zip)은 od_b_addr1에 "도로명 주소 (법정동, 건물명)"을 넣고
// od_b_addr2(나머지 주소)를 비우며, od_b_addr2에는 required 속성이 없다. 그래서 od_b_addr1은 검색된 도로명 주소를 쓰되
// 맨 앞 시·도 이름만 발주서 원문 표기로 둔다(광주·전남 통합 명칭처럼 검색 결과의 시·도 이름이 다를 수 있다).
// 나머지 주소 맨 앞 괄호에서 od_b_addr1 괄호와 같은 동·건물명은 뺀다. 보필처럼 빈 나머지 주소를 "-"로 채우지 않는다.
export function resolveEroumPostcode(address, response) {
  const resolved = resolveBofeelPostcode(address, response);
  if (resolved.decision !== 'USE') return resolved;
  const source = splitAddress(address, 'road') || splitAddress(address, 'ground');
  const road = splitAddress(resolved.roadAddress, 'road');
  const tokens = resolved.roadAddress.split(' ');
  if (!source || !road || tokens[0] !== road.province || region(tokens[0]) !== source.head[0] ||
      JSON.stringify(road.head) !== JSON.stringify(source.head))
    return hold('검색 결과의 시·도와 발주서의 시·도를 같은 지역으로 확인할 수 없습니다.');
  const roadAddress = [source.province, ...tokens.slice(1)].join(' ');
  return { ...resolved, roadAddress, detail: withoutRepeatedExtra(roadAddress, resolved.detail) };
}
