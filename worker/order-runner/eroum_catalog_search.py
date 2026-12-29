"""연결표에 없는 이로움 상품을 이로움 사이트에서 읽기 전용으로 찾아 연결표 항목 후보를 만든다(12-29).

보필 검색(bofeel_catalog_search.py)과 같은 추측 금지 원칙을 따른다.
- 품명에서 모델 표기가 정확히 하나일 때만 검색한다. 세트·부품·보장구·설치·대여 표기, 취급 중단 상품,
  기본 연결표 상품의 다른 표기는 검색하지 않고 HOLD한다(기본 연결표와 그 HOLD 규칙이 항상 우선).
- 사이트 상품명이 그 모델과 정확히 같은 상품이 정확히 하나이고, 같은 모델의 보장구·설치 상품이 따로 없고,
  판매 구분·판매 상태·설치 여부·옵션 형식(1단 선택, 추가옵션 없음)을 응답으로 확인했을 때만 연결한다.
- 품명에 적힌 옵션(` / 색상`, `(색상)`)은 사이트 옵션과 글자 그대로 같아야 한다. 별칭·유일 색상 보충은 하지 않는다.

요청은 로그인 1회(로그인 화면·인증·장바구니 인증 확인) 뒤 운영 준비와 같은 상품 검색 POST(`/shop/ajax.get_item.php`)뿐이다.
요청 사이 1초 이상, 실행당 검색 8회·모델 8개 한도. 장바구니 담기·주문서·제출은 하지 않는다.
입력은 품명 문자열뿐이며 고객 정보는 받지도 저장하지도 않는다. 브라우저를 쓰지 않는다.
"""
import json
import os
import re
import sys
from pathlib import Path

from http_login_draft import LoginError, LoginTransportError, StopSignalError, persist_login_stop

CATALOG = json.loads((Path(__file__).parent / 'data' / 'b2b-product-map.json').read_text(encoding='utf-8'))

# 모델 표기: 영문 + (영문)숫자 조합. `NA-101W`, `NSBS-PC5033`, `URB-SG001[G]`, `SL-0680WS`, `BLESSON7`.
# 영문만인 이름(SPORTY 등)과 숫자만인 표기(440)는 모델로 보지 않는다(b2b 검색 Node 쪽과 같은 식).
MODEL_PATTERN = re.compile(r'(?<![A-Za-z0-9])[A-Za-z]{1,10}(?:-[A-Za-z]{1,6})?-?\d{1,5}[A-Za-z]{0,4}'
                           r'(?:-[A-Za-z0-9]{1,6})?(?:\[[A-Za-z0-9]{1,4}\])?(?![A-Za-z0-9\[])')
BLOCKED_NAME = re.compile(r'세트|SET|부품|부속|호환|보장구|설치|추가\s*옵션|대여|렌탈', re.IGNORECASE)
VARIANT_MARK = re.compile(r'\[\s*보장구\s*\]|\(\s*설치\s*\)|\[\s*설치\s*\]|보장구|설치')
PREFIX = re.compile(r'^(?:[가-힣]+(?: [가-힣]+)* )?$')
ITEM_ID = re.compile(r'[A-Z]{3}\d{10,16}')
CONTROL = re.compile(r'[\x00-\x1f\x7f]')
MAX_MODELS = 8           # 실행당 모델 수
MAX_REQUESTS = 8         # 실행당 검색 요청 한도(로그인 제외)
MAX_CANDIDATES = 6       # 화면에 보일 후보 수
SOURCE = '이로움 읽기 전용 검색(상품명 모델 정확 일치 1건·옵션 형식 확인)'


def norm(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()


def squash(value):
    return re.sub(r'[\s\-\[\]]+', '', norm(value)).upper()


def alnum(value):
    return re.sub(r'[^a-z0-9]+', '', norm(value).lower())


def model_tokens(product_name):
    """품명의 모델 표기 후보. 하이픈·공백·대소문자 차이는 같은 표기로 센다."""
    found = {}
    for match in MODEL_PATTERN.finditer(norm(product_name)):
        found.setdefault(squash(match[0]), match[0])
    return list(found.values())


def base_keys(base):
    """기본 연결표 상품(취급 중단 제외)의 모델·사이트 상품명·품명 속 모델 표기와 취급 중단 상품의 이름 열쇠."""
    models, discontinued = set(), {}
    for item in base:
        if item.get('holdReason'):
            key = alnum(item.get('model'))
            if len(key) >= 4:
                discontinued[key] = item['holdReason']
            continue
        for text in [item.get('model'), item.get('siteName')] + list(item.get('names', [])):
            if text:
                models.add(squash(text))
                models.update(squash(t) for t in model_tokens(text))
    return models, discontinued


def split_name(name):
    """품명 → (연결표 별칭이 될 앞부분, 옵션 표기). mapProduct의 이로움 규칙(` / 옵션`, 붙은 `(옵션)`)과 같다."""
    if ' / ' in name:
        head, _, tail = name.partition(' / ')
        return head, tail
    match = re.fullmatch(r'(.*\S)\(([^()]*)\)', name)
    if match:
        return match[1], match[2]
    return name, ''


def pre_search_hold(product_name, base=None):
    """사이트에 묻기 전에 정하는 보류 사유. 검색해도 되면 (None, 모델)."""
    base = CATALOG['eroum'] if base is None else base
    name = norm(product_name)
    models, discontinued = base_keys(base)
    key = alnum(name)
    for stop, reason in discontinued.items():
        if stop in key:
            return f'{reason}입니다. 이로움 검색으로 대체 상품을 연결하지 않습니다.', None
    if BLOCKED_NAME.search(name):
        return '세트·부품·보장구·설치·대여 표기가 있어 이로움 검색으로 연결하지 않습니다.', None
    tokens = model_tokens(name)
    if len(tokens) != 1:
        return ('품명에서 모델 표기를 하나로 정하지 못해 이로움 검색을 하지 않았습니다.' if tokens else
                '품명에 모델 표기가 없어 이로움 검색을 하지 않았습니다.'), None
    if squash(tokens[0]) in models:
        return '기본 연결표 상품의 다른 표기라 이로움 검색으로 연결하지 않습니다. 연결표 별칭을 사람이 확인해야 합니다.', None
    return None, tokens[0]


def option_problem(options):
    """검색 객체의 옵션 → (연결표 옵션 목록, 사유). 1단 선택·추가옵션 없음만 받는다."""
    if not isinstance(options, list) or any(not isinstance(o, dict) for o in options):
        return None, '옵션 형식을 확인하지 못했습니다.'
    usable = []
    for option in options:
        io_id = option.get('io_id')
        if not isinstance(io_id, str) or not io_id or len(io_id) > 100:
            return None, '옵션 형식을 확인하지 못했습니다.'
        if '\x1e' in io_id:
            return None, '2단 옵션(예: 색상>사이즈)이라 연결하지 않았습니다.'
        if CONTROL.search(io_id):
            return None, '옵션 형식을 확인하지 못했습니다.'
        if option.get('io_type') != '0':
            return None, '추가옵션이 있는 상품이라 연결하지 않았습니다.'
        if option.get('io_use') != '1' or str(option.get('io_sold_out')) != '0':
            continue  # 사용 중지·품절 옵션은 고를 수 없는 옵션이라 넣지 않는다(그 색 행은 옵션 없음 HOLD).
        if any(isinstance(option.get(k), bool) or not re.fullmatch(r'\d+', str(option.get(k)))
               for k in ('io_price', 'io_send_cost_type', 'io_send_cost', 'io_send_cost_free')):
            return None, '옵션 가격·배송비 형식을 확인하지 못했습니다.'
        usable.append({'name': io_id, 'io_id': io_id})
    if options and not usable:
        return None, '판매 중인 옵션이 없습니다(품절·사용 중지).'
    if len({o['io_id'] for o in usable}) != len(usable):
        return None, '옵션 식별자가 겹칩니다.'
    return usable, ''


def product_problem(obj, base_ids):
    """사이트 상품명 정확 일치 객체의 판매 조건. 문제 없으면 빈 문자열."""
    if not ITEM_ID.fullmatch(str(obj.get('it_id', ''))):
        return '상품번호 형식을 확인하지 못했습니다.'
    if obj['it_id'] in base_ids:
        return '기본 연결표에 있는 상품이라 검색으로 다시 연결하지 않습니다.'
    if BLOCKED_NAME.search(norm(obj.get('it_name'))) or re.search(r'부품|보조기기', norm(obj.get('ca_name'))):
        return '세트·부품·보장구·설치 상품이라 연결하지 않았습니다.'
    if obj.get('gubun') != '판매':
        return f'판매 구분이 아닙니다({norm(obj.get("gubun"))[:10] or "미확인"}).'
    if str(obj.get('it_type3')) != '0':
        return '설치 상품이라 연결하지 않았습니다.'
    if obj.get('stock_status') != 'normal' or norm(obj.get('status_badge_text')):
        return '품절·예약 등 판매 상태가 정상이 아닙니다.'
    if str(obj.get('it_buy_inc_qty')) != '1' or not all(re.fullmatch(r'\d+', str(obj.get(k, ''))) for k in ('it_buy_min_qty', 'it_buy_max_qty')):
        return '구매 수량 조건 형식을 확인하지 못했습니다.'
    return ''


def subject_problem(obj):
    """옵션 제목: 옵션이 있으면 제목 하나(쉼표 없음), 없으면 빈 제목이어야 한다."""
    subject = obj.get('it_option_subject')
    if not isinstance(subject, str) or (obj.get('options') and (not norm(subject) or ',' in subject)) or (not obj.get('options') and norm(subject)):
        return '옵션 형식을 확인하지 못했습니다.'
    return ''


def candidates_of(objects, token):
    near = [o for o in objects if isinstance(o, dict) and squash(token) in squash(o.get('it_name'))]
    return near, [f'{norm(o.get("it_name"))[:60]}({str(o.get("it_id", ""))[:20]})' for o in near[:MAX_CANDIDATES]]


def lookup_product(product_name, read_search, base=None):
    """품명 하나 → {'entry': 연결표 항목} 또는 {'hold': 사유, 'candidates': [...]}"""
    base = CATALOG['eroum'] if base is None else base
    name = norm(product_name)
    hold, token = pre_search_hold(name, base)
    if hold:
        return {'hold': hold, 'candidates': []}
    data = read_search(token)
    objects = data if isinstance(data, list) else data.get('data') if isinstance(data, dict) else None
    if not isinstance(objects, list):
        return {'hold': '이로움 검색 응답 형식을 확인하지 못했습니다.', 'candidates': []}
    near, candidates = candidates_of(objects, token)
    if not near:
        return {'hold': f'이로움 검색 결과에 {token} 상품이 없습니다.', 'candidates': []}
    exact = [o for o in near if norm(o.get('it_name')).upper() == token.upper()]
    if len(exact) != 1:
        return {'hold': f'이로움에서 상품명이 {token}와 정확히 일치하는 상품이 {len(exact)}개입니다. 자동 연결하지 않았습니다.',
                'candidates': candidates}
    obj = exact[0]
    variants = [o for o in near if o is not obj and norm(VARIANT_MARK.sub('', norm(o.get('it_name')))).upper() == token.upper()]
    if variants:
        return {'hold': '같은 모델의 보장구·설치 상품이 따로 있어 어느 상품인지 사람이 확인해야 합니다.', 'candidates': candidates}
    base_ids = {item.get('it_id') for item in base if item.get('it_id')}
    problem = product_problem(obj, base_ids)
    if problem:
        return {'hold': problem + ' 자동 연결하지 않았습니다.', 'candidates': candidates}
    options, problem = option_problem(obj.get('options'))
    problem = problem or subject_problem(obj)
    if problem:
        return {'hold': problem + ' 자동 연결하지 않았습니다.', 'candidates': candidates}
    head, suffix = split_name(name)
    prefix = head[:-len(token)] if head.endswith(token) else None
    if prefix is None or not PREFIX.fullmatch(prefix):
        return {'hold': '품명에 분류명·모델 외 표기가 있어 자동 연결하지 않았습니다.', 'candidates': candidates}
    site_choices = [o['name'] for o in options]
    if suffix and suffix not in site_choices:
        listed = ', '.join(site_choices[:8]) or '옵션 없음'
        return {'hold': f'품명의 옵션 표기 "{suffix[:30]}"가 사이트 옵션({listed})과 글자 그대로 같지 않아 자동 연결하지 않았습니다.',
                'candidates': candidates}
    site_name = norm(obj['it_name'])
    entry = {'model': site_name, 'it_id': obj['it_id'], 'siteName': site_name,
             'names': list(dict.fromkeys([site_name, head])),
             'options': options or [{'name': '', 'io_id': ''}]}
    if options:
        entry['optionLabel'] = norm(obj['it_option_subject'])[:20]
    return {'entry': entry, 'candidates': candidates}


def name_fits(name, model, base):
    """저장 항목의 품명이 검색이 만드는 모양(`<모델>` 또는 `<한글 분류> <모델>`)이고 모델이 항목 모델과 같으며 검색 전 보류 규칙에 걸리지 않는가.
    eroum-catalog-search.mjs의 nameFits와 같다."""
    tokens = model_tokens(name)
    if len(tokens) != 1 or tokens[0].upper() != norm(model).upper() or not name.endswith(tokens[0]):
        return False
    return bool(PREFIX.fullmatch(name[:-len(tokens[0])])) and pre_search_hold(name, base)[0] is None


def usable_entries(entries, base=None):
    """로컬 확장 파일 값을 그대로 믿지 않는다. eroum-catalog-search.mjs의 usableEroumEntries와 같은 규칙으로 거른다."""
    base = CATALOG['eroum'] if base is None else base
    taken = {norm(n) for item in base for n in item.get('names', [])}
    ids = {item.get('it_id') for item in base if item.get('it_id')}
    models, discontinued = base_keys(base)
    usable = []
    for entry in entries if isinstance(entries, list) else []:
        try:
            names, options = entry['names'], entry['options']
            label = entry.get('optionLabel')
            basic = options == [{'name': '', 'io_id': ''}]
            ok = (isinstance(entry, dict) and not any(k in entry for k in ('holdReason', 'discontinued', 'unspecifiedOption', 'optionAliases', 'aliasOptions', 'supplierSignal')) and
                  isinstance(entry['model'], str) and norm(entry['model']) and len(entry['model']) <= 80 and
                  len(model_tokens(entry['model'])) == 1 and squash(entry['model']) not in models and
                  isinstance(entry['it_id'], str) and ITEM_ID.fullmatch(entry['it_id']) and entry['it_id'] not in ids and
                  isinstance(names, list) and 1 <= len(names) <= 20 and
                  all(isinstance(n, str) and norm(n) == n and n and len(n) <= 200 and n not in taken and not BLOCKED_NAME.search(n) and
                      not any(stop in alnum(n) for stop in discontinued) and name_fits(n, entry['model'], base) for n in names) and
                  len(set(names)) == len(names) and
                  isinstance(options, list) and 1 <= len(options) <= 60 and
                  all(isinstance(o, dict) and set(o) == {'name', 'io_id'} and isinstance(o['name'], str) and o['name'] == o['io_id'] and
                      len(o['name']) <= 100 and not CONTROL.search(o['name']) for o in options) and
                  (basic or all(o['name'] for o in options)) and
                  len({o['io_id'] for o in options}) == len(options) and
                  (label is None or (isinstance(label, str) and 0 < len(label) <= 20 and ',' not in label)))
        except (KeyError, TypeError):
            ok = False
        if not ok:
            continue
        taken.update(names)
        ids.add(entry['it_id'])
        clean = {'model': norm(entry['model']), 'it_id': entry['it_id'], 'siteName': norm(entry.get('siteName') or entry['model']),
                 'names': list(names), 'options': [{'name': o['name'], 'io_id': o['io_id']} for o in options]}
        if label:
            clean['optionLabel'] = label
        discovered = entry.get('discovered')
        if isinstance(discovered, dict):
            clean['discovered'] = {'at': str(discovered.get('at', ''))[:40], 'source': str(discovered.get('source', ''))[:120]}
        usable.append(clean)
    return usable


def discovered_entries(env, base=None):
    """이로움 검색으로 찾아 저장한 연결표 확장. 검색 스위치가 꺼져 있거나 파일이 없거나 깨졌으면 비어 있다."""
    path = env.get('B2B_DISCOVERED_CATALOG')
    if not path or not search_enabled(env):
        return []
    try:
        with open(path, encoding='utf-8') as source:
            return usable_entries(json.load(source).get('eroum'), base)
    except (OSError, ValueError, AttributeError):
        return []


def search_enabled(env):
    return (env.get('ENABLE_B2B_HTTP_CART') == 'true' and env.get('ENABLE_EROUM_HTTP_PREPARE') == 'true' and
            env.get('ENABLE_EROUM_CATALOG_SEARCH') == 'true')


class Reader:
    """로그인한 이로움 세션에서 운영 준비와 같은 상품 검색만 보낸다. 같은 모델은 한 번만 묻는다."""

    def __init__(self, session):
        self.session, self.count, self.cache = session, 0, {}

    def search(self, keyword):
        if keyword in self.cache:
            return self.cache[keyword]
        if self.count >= MAX_REQUESTS:
            raise LoginError('이로움 상품 조회 한도 초과')
        self.count += 1
        fields = [('keyword', keyword), ('contain', 'true'), ('searchIn[]', 'it_name'),
                  ('searchIn[]', 'it_model'), ('searchIn[]', 'id'), ('searchIn[]', 'it_name_no_space')]
        # 요청 간격(1초)과 경로·메서드 허용 목록은 QueueSession이 모든 요청에 적용한다.
        text = self.session.read_catalog_response(fields)
        try:
            data = json.loads(text)
        except ValueError:
            raise LoginError('이로움 상품 조회 응답 형식 변경') from None
        self.cache[keyword] = data
        return data


def lookup_all(names, reader, base=None):
    """품명 목록 → 결과 목록(같은 순서). 모델 수 한도를 넘는 품명은 검색하지 않는다."""
    results, seen = [], set()
    for name in names:
        hold, token = pre_search_hold(name, base)
        if not hold:
            seen.add(squash(token))
            if len(seen) > MAX_MODELS:
                results.append({'query': name, 'hold': '한 번에 검색할 수 있는 모델 수를 넘어 검색하지 않았습니다.', 'candidates': []})
                continue
        results.append(dict(lookup_product(name, reader.search, base), query=name))
    return results


def run(names, env, session_factory=None):
    if not search_enabled(env):
        return {'enabled': False, 'results': []}
    if (not isinstance(names, list) or not 1 <= len(names) <= 30 or len(set(names)) != len(names) or
            any(not isinstance(n, str) or not n.strip() or len(n) > 200 for n in names)):
        raise LoginError('이로움 상품 검색 범위 불일치')
    missing = [key for key in ('EROUM_LOGIN_ID', 'EROUM_LOGIN_PASSWORD') if not env.get(key)]
    if missing:
        raise LoginError('업체 로그인 설정 누락: ' + ', '.join(missing))
    # 검색할 모델이 하나도 없으면 로그인하지 않는다.
    if all(pre_search_hold(name)[0] for name in names):
        return {'enabled': True, 'results': lookup_all(names, Reader(None)), 'requests': 0}
    if session_factory is None:
        from http_queue import QueueSession  # 순환 참조를 피해 실행 시에만 불러온다(장바구니 조작 허용 없음).
        session_factory = QueueSession
    session = session_factory('eroum')
    stage = 'LOGIN'
    try:
        session.login(env['EROUM_LOGIN_ID'], env['EROUM_LOGIN_PASSWORD'])
        stage = 'SEARCH'
        reader = Reader(session)
        return {'enabled': True, 'results': lookup_all(names, reader), 'requests': reader.count}
    except LoginError as error:
        # http_queue와 같은 로그인 정지 규칙: 정지 신호, 또는 인증 요청 뒤 로그인 단계 실패면 다음 로그인을 막는다.
        stop = isinstance(error, StopSignalError)
        if stop:
            persist_login_stop()
        error.login_stop = stop or (stage == 'LOGIN' and not (isinstance(error, LoginTransportError) and session.login_stage == 'login_form'))
        error.login_stop_reason = 'stop_signal' if stop else getattr(error, 'kind', 'uncertain') if stage == 'LOGIN' else 'uncertain'
        raise
    finally:
        session.clear()


if __name__ == '__main__':
    try:
        payload = run(json.loads(sys.stdin.readline(100_001)), os.environ)
        print(json.dumps(payload, ensure_ascii=False))
    except Exception as error:
        # 실패·중단 신호 뒤에는 재시도하지 않는다. 원문·예외는 출력하지 않고 정지 여부만 알린다.
        reason = getattr(error, 'login_stop_reason', 'uncertain')
        print(json.dumps({'enabled': True, 'results': [], 'loginStop': getattr(error, 'login_stop', False) is True,
                          'loginStopReason': reason if reason in ('server_rejected', 'stop_signal', 'protocol_changed', 'verification_failed') else 'uncertain'}))
        raise SystemExit(1)
