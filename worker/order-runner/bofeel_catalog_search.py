"""연결표에 없는 보필 상품을 보필몰에서 읽기 전용으로 찾아 연결표 항목 후보를 만든다(12-29).

12-08에 정한 추측 금지 기준을 그대로 지킨다.
- 품명에서 모델 표기가 정확히 하나일 때만 검색한다.
- 상세 상품명(뒤의 `[ 출고 안내 ]`만 뺀 값)이 그 모델과 정확히 일치하는 상품이 정확히 한 개일 때만 연결한다.
- 후보 0개·여러 개, 세트·부품, 품절·출고 미정·구매 불가, 옵션 구조 미확인은 연결하지 않고 사유와 후보를 돌려준다.
- 색상·사이즈·수량 구간의 최종 선택은 여기서 하지 않는다. 사이트의 판매 중인 옵션 전체를 연결표 형식으로 돌려주고,
  주문 행의 색상과 수량으로 하나를 고르는 일은 b2b-orders.mjs의 mapProduct가 같은 규칙으로 한다.

요청은 로그인 1회 뒤 검색·상세 조회와 읽기 전용 option_select뿐이다. 장바구니 담기·주문서·제출은 하지 않는다.
고객 정보는 받지도 저장하지도 않는다(입력은 품명 문자열뿐). 브라우저를 쓰지 않는다.
"""
import gzip
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

from bofeel_products import option_label
from http_cart import Document, serialize, values
from http_login_draft import LoginError, StopSignalError, VendorHttpSession, check_stop_signal, persist_login_stop

SEARCH_PREFIX = '/goods/goods_search.php?keyword='
DETAIL_PATTERN = re.compile(r'/goods/goods_view\.php\?goodsNo=\d+')
MODEL_PATTERN = re.compile(r'(?<![A-Za-z0-9])[A-Za-z]{1,10}-?\d{1,4}(?:-[A-Za-z0-9]{1,6})?(?![A-Za-z0-9])')
BLOCKED_NAME = re.compile(r'세트|SET|부품|부속|호환|옵션\s*상품', re.IGNORECASE)
BLOCKED_NOTE = re.compile(r'미정|예정|품절|중단|단종|불가')
TIER = re.compile(r'\d+개\s*(?:[~-]\s*\d+개|이상)')
MAX_CANDIDATES = 6          # 한 모델당 상세를 읽는 후보 수
MAX_REQUESTS = 80           # 실행당 사이트 요청 한도(로그인 제외)
MAX_MODELS = 8              # 실행당 모델 수


def norm(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()


def squash(value):
    return re.sub(r'[\s-]+', '', norm(value)).upper()


def model_tokens(product_name):
    """품명에서 모델 표기 후보를 모은다. 하이픈·공백·대소문자 차이는 같은 표기로 센다."""
    found = {}
    for match in MODEL_PATTERN.finditer(norm(product_name)):
        found.setdefault(squash(match[0]), match[0])
    return list(found.values())


def split_notes(title):
    """상세 상품명 `BFSC-01 [ 2일 출고지연 ]`을 이름과 안내로 나눈다."""
    notes = re.findall(r'\[([^\]]*)\]?', title)
    name = norm(re.sub(r'\s*\[.*$', '', title))
    return name, [norm(n) for n in notes if norm(n)]


def parse_search(source):
    """검색 결과 화면의 상품 링크. 추천 상품도 섞여 있으므로 호출부가 상세 상품명으로 다시 거른다."""
    found = {}
    for anchor in Document(source).root.all('a'):
        href = anchor.attrs.get('href', '')
        if 'goods_view.php?goodsNo=' not in href:
            continue
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(href).query)
        number = query.get('goodsNo', [''])[0]
        if re.fullmatch(r'\d+', number):
            found.setdefault(number, []).append(norm(anchor.text()))
    return {number: [t for t in texts if t] for number, texts in found.items()}


def parse_detail(source):
    """상품 상세 화면 구조. 사이트 응답 외 값은 만들지 않는다."""
    document = Document(source)
    form = document.form('frmView')
    fields = serialize(form)
    headings = [norm(n.text()) for n in document.root.all('h3')]
    title = next((h for h in headings if h), '')
    selects = {n.attrs.get('name'): [{'value': o.attrs.get('value', ''), 'text': norm(o.text()), 'disabled': 'disabled' in o.attrs}
                                     for o in n.all('option')] for n in form.all('select')}
    text = form.text()
    return {'title': title, 'optionFl': (values(fields, 'optionFl') or [''])[0], 'mileageFl': (values(fields, 'mileageFl') or [''])[0],
            'goodsNoField': values(fields, 'goodsNo[]'), 'optionSnoField': values(fields, 'optionSno[]'),
            'orderPossible': values(fields, 'orderPossible'), 'selects': selects,
            'blocked': any(m in text for m in ('구매불가', '구매 불가', '판매중지', '판매 중지')) or values(fields, 'orderPossible') == ['n'],
            'soldOut': '품절' in text}


def single_options(options):
    """`optionSnoInput` 단일 선택 목록 → 연결표 옵션. 판매 중이 아닌 옵션은 뺀다."""
    result = []
    for option in options:
        if not option['value'] or option['disabled'] or '품절' in option['text']:
            continue
        number = option['value'].split('||')[0]
        if not re.fullmatch(r'\d+', number):
            raise LoginError('단일 옵션 식별자 형식 미확인')
        result.append({'name': option_label(option['text']), 'optionSno': number})
    return result


def build_entry(goods_no, detail, read_option):
    """상세 구조 → 연결표 항목. 구조를 확정할 수 없으면 (None, 사유)."""
    name, notes = split_notes(detail['title'])
    if detail['blocked']:
        return None, '사이트에서 구매 불가·판매 중지 상품입니다.'
    if detail['soldOut'] and detail['optionFl'] == 'n':
        return None, '사이트에서 품절 표시된 상품입니다.'
    entry = {'model': name, 'goodsNo': goods_no, 'names': [name], 'options': []}
    selects, flag = detail['selects'], detail['optionFl']
    if flag == 'n':
        if detail['goodsNoField'] != [goods_no] or len(detail['optionSnoField']) != 1 or not re.fullmatch(r'\d+', detail['optionSnoField'][0]):
            return None, '기본 옵션 식별자를 확인하지 못했습니다.'
        entry['options'] = [{'name': '', 'optionSno': detail['optionSnoField'][0]}]
    elif flag == 'y' and 'optionSnoInput' in selects and not any(k.startswith('optionNo_') for k in selects):
        entry['options'] = single_options(selects['optionSnoInput'])
        entry['optionLabel'] = '옵션' if any(not TIER.fullmatch(o['name']) for o in entry['options']) else ''
    elif flag == 'y' and 'optionNo_0' in selects and 'optionNo_1' in selects and 'optionNo_2' not in selects:
        # 분리형: 첫 선택값마다 둘째 선택 목록을 읽고, 둘째까지 고른 조합마다 옵션 식별자를 읽는다.
        for first in selects['optionNo_0']:
            if not first['value'] or first['disabled']:
                continue
            level = read_option(goods_no, detail['mileageFl'], [first['value']])
            second_names = level.get('nextOption', [])
            sell, view = level.get('optionSellFl', []), level.get('optionViewFl', [])
            if not isinstance(second_names, list) or not (len(second_names) == len(sell) == len(view)):
                return None, '분리 옵션 응답 구조를 확인하지 못했습니다.'
            for index, second in enumerate(second_names):
                if sell[index] != 'y' or view[index] != 'y':
                    continue
                picked = read_option(goods_no, detail['mileageFl'], [first['value'], second])
                number = str(picked.get('optionSno', '')).split('||')[0]
                if not re.fullmatch(r'\d+', number):
                    return None, '분리 옵션 식별자를 확인하지 못했습니다.'
                entry['options'].append({'name': f'{option_label(first["value"])} / {option_label(second)}', 'optionSno': number})
        entry['optionLabel'] = '옵션'
    else:
        return None, '옵션 구조를 확인하지 못했습니다(3단계 이상·미확인 형식).'
    if not entry['options']:
        return None, '판매 중인 옵션을 확인하지 못했습니다.'
    numbers = [o['optionSno'] for o in entry['options']]
    if len(set(numbers)) != len(numbers) or len({o['name'] for o in entry['options']}) != len(numbers):
        return None, '옵션 이름 또는 식별자가 겹칩니다.'
    return entry, ''


def option_choices(entry):
    """옵션명에서 수량 구간을 뺀 사람이 고르는 값(색상·사이즈)의 집합."""
    choices = set()
    for option in entry['options']:
        parts = [p for p in option['name'].split(' / ') if p and not TIER.fullmatch(p)]
        if parts:
            choices.add(' / '.join(parts))
    return choices


def alias_options(entry, product_name):
    """품명 괄호 안에서 사이트 옵션과 글자가 정확히 같은 값이 하나뿐일 때만 그 옵션을 품명의 옵션으로 쓴다."""
    choices = option_choices(entry)
    tokens = [norm(t) for group in re.findall(r'\(([^)]*)\)', product_name) for t in re.split(r'[,/·]', group)]
    hits = {t for t in tokens if t in choices}
    return {product_name: hits.pop()} if len(hits) == 1 else {}


def lookup_product(product_name, read_search, read_detail, read_option):
    """품명 하나 → {'entry': 연결표 항목} 또는 {'hold': 사유, 'candidates': [...]}"""
    name = norm(product_name)
    tokens = model_tokens(name)
    if len(tokens) != 1:
        return {'hold': '품명에서 모델 표기를 하나로 정하지 못해 보필몰 검색을 하지 않았습니다.' if tokens else
                '품명에 모델 표기가 없어 보필몰 검색을 하지 않았습니다.', 'candidates': []}
    token = tokens[0]
    links = parse_search(read_search(token))
    near = {n: texts for n, texts in links.items() if any(squash(token) in squash(t) for t in texts)}
    if not near:
        return {'hold': f'보필몰 검색 결과에 {token} 상품이 없습니다.', 'candidates': []}
    details, candidates = {}, []
    for number in sorted(near)[:MAX_CANDIDATES]:
        detail = parse_detail(read_detail(number))
        site_name, _ = split_notes(detail['title'])
        details[number] = (site_name, detail)
        candidates.append(f'{site_name}({number})')
    if len(near) > MAX_CANDIDATES:
        return {'hold': f'보필몰 검색 후보가 {len(near)}개로 많아 자동 연결하지 않았습니다.', 'candidates': candidates}
    exact = [n for n, (site_name, _) in details.items() if site_name.upper() == token.upper()]
    if len(exact) != 1:
        return {'hold': (f'보필몰에서 상세 상품명이 {token}와 정확히 일치하는 상품이 {len(exact)}개입니다. 자동 연결하지 않았습니다.'),
                'candidates': candidates}
    number = exact[0]
    site_name, detail = details[number]
    _, notes = split_notes(detail['title'])
    if BLOCKED_NAME.search(site_name):
        return {'hold': '세트·부품 상품으로 보여 자동 연결하지 않았습니다.', 'candidates': candidates}
    blocked = [n for n in notes if BLOCKED_NOTE.search(n)]
    if blocked:
        return {'hold': f'보필몰 상품 안내가 "{blocked[0]}"이라 자동 연결하지 않았습니다.', 'candidates': candidates}
    entry, reason = build_entry(number, detail, read_option)
    if entry is None:
        return {'hold': reason + ' 자동 연결하지 않았습니다.', 'candidates': candidates}
    entry['names'] = list(dict.fromkeys([token, site_name, name]))
    aliases = alias_options(entry, name)
    if aliases:
        entry['aliasOptions'] = aliases
    return {'entry': entry, 'candidates': candidates}


def usable_entries(entries, base):
    """로컬 확장 파일 값을 그대로 믿지 않는다. 형식이 맞고 기본 연결표와 겹치지 않는 항목만 쓴다(b2b-catalog-search.mjs와 같은 규칙)."""
    taken = {norm(n) for item in base for n in item['names']}
    goods = {item.get('goodsNo') or item.get('it_id') for item in base}
    numbers = {o.get('optionSno', o.get('io_id')) for item in base for o in item['options']}
    usable = []
    for entry in entries if isinstance(entries, list) else []:
        try:
            names, options = entry['names'], entry['options']
            aliases = entry.get('aliasOptions')
            ok = (isinstance(entry['model'], str) and norm(entry['model']) and len(entry['model']) <= 80 and
                  re.fullmatch(r'\d{6,20}', entry['goodsNo']) and not entry.get('holdReason') and entry['goodsNo'] not in goods and
                  isinstance(names, list) and 1 <= len(names) <= 20 and
                  all(isinstance(n, str) and norm(n) and len(n) <= 200 and norm(n) not in taken for n in names) and
                  isinstance(options, list) and 1 <= len(options) <= 60 and
                  all(isinstance(o['name'], str) and len(o['name']) <= 100 and re.fullmatch(r'\d{1,12}', o['optionSno']) and
                      o['optionSno'] not in numbers for o in options) and
                  len({o['optionSno'] for o in options}) == len(options) == len({o['name'] for o in options}) and
                  (aliases is None or (isinstance(aliases, dict) and all(a in names and isinstance(v, str) for a, v in aliases.items()))))
        except (KeyError, TypeError):
            ok = False
        if not ok:
            continue
        taken.update(norm(n) for n in names)
        numbers.update(o['optionSno'] for o in options)
        goods.add(entry['goodsNo'])
        usable.append(entry)
    return usable


def discovered_entries(env, base):
    """보필몰 검색으로 찾아 저장한 연결표 확장. 파일이 없거나 깨졌으면 비어 있다."""
    path = env.get('B2B_DISCOVERED_CATALOG')
    if not path:
        return []
    try:
        with open(path, encoding='utf-8') as source:
            return usable_entries(json.load(source).get('bofeel'), base)
    except (OSError, ValueError, AttributeError):
        return []


class Reader:
    """로그인한 세션에서 허용된 읽기 요청만 보낸다. 요청 사이 1초 이상, 실행당 한도가 있다."""

    def __init__(self, session, pause=time.sleep, clock=time.monotonic):
        self.session, self.pause, self.clock = session, pause, clock
        self.count, self.last = 0, None
        self.cache = {}

    def _pace(self):
        if self.count >= MAX_REQUESTS:
            raise LoginError('보필 상품 조회 한도 초과')
        if self.last is not None:
            self.pause(max(0, 1 - (self.clock() - self.last)))
        self.last = self.clock()
        self.count += 1

    def _read(self, request):
        with self.session.opener.open(request, timeout=30) as response:
            if response.code != 200:
                raise LoginError('보필 상품 조회 응답 실패')
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip':
                raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
        check_stop_signal(text)
        return text

    def get(self, path):
        if not (path.startswith(SEARCH_PREFIX) or DETAIL_PATTERN.fullmatch(path)):
            raise LoginError('허용 조회 범위 밖 요청')
        if path in self.cache:
            return self.cache[path]
        self._pace()
        text = self._read(urllib.request.Request(self.session.origin + path, headers={'User-Agent': 'Mozilla/5.0'}))
        self.cache[path] = text
        return text

    def search(self, keyword):
        return self.get(SEARCH_PREFIX + urllib.parse.quote(keyword))

    def detail(self, number):
        return self.get('/goods/goods_view.php?goodsNo=' + number)

    def option(self, goods_no, mileage, selected):
        if not re.fullmatch(r'\d+', goods_no) or not 1 <= len(selected) <= 2:
            raise LoginError('허용 조회 범위 밖 요청')
        key = ('option', goods_no, tuple(selected))
        if key in self.cache:
            return self.cache[key]
        self._pace()
        fields = [('mode', 'option_select'), ('optionKey', str(len(selected) - 1)), ('goodsNo', goods_no), ('mileageFl', mileage)]
        fields += [('optionVal[]', value) for value in selected]
        text = self._read(urllib.request.Request(self.session.origin + '/goods/goods_ps.php',
            data=urllib.parse.urlencode(fields).encode(),
            headers={'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest',
                     'User-Agent': 'Mozilla/5.0'}))
        data = json.loads(text.lstrip('\ufeff \r\n\t'))
        if not isinstance(data, dict):
            raise LoginError('보필 옵션 조회 구조 변경')
        self.cache[key] = data
        return data


def lookup_all(names, reader):
    """품명 목록 → 결과 목록(같은 순서). 같은 모델은 요청 캐시로 한 번만 조회한다."""
    results, seen = [], set()
    for name in names:
        tokens = model_tokens(name)
        if len(tokens) == 1:
            seen.add(squash(tokens[0]))
        if len(seen) > MAX_MODELS:
            results.append({'query': name, 'hold': '한 번에 검색할 수 있는 모델 수를 넘어 검색하지 않았습니다.', 'candidates': []})
            continue
        results.append(dict(lookup_product(name, reader.search, reader.detail, reader.option), query=name))
    return results


def run(names, env, session_factory=VendorHttpSession):
    if env.get('ENABLE_B2B_HTTP_CART') != 'true' or env.get('ENABLE_BOFEEL_CATALOG_SEARCH') != 'true':
        return {'enabled': False, 'results': []}
    if (not isinstance(names, list) or not 1 <= len(names) <= 30 or len(set(names)) != len(names) or
            any(not isinstance(n, str) or not n.strip() or len(n) > 200 for n in names)):
        raise LoginError('보필 상품 검색 범위 불일치')
    username, password = env.get('BOFEEL_LOGIN_ID'), env.get('BOFEEL_LOGIN_PASSWORD')
    if not username or not password:
        raise LoginError('업체 로그인 설정 누락')
    session = session_factory('bofeel')
    try:
        session.login(username, password)
        return {'enabled': True, 'results': lookup_all(names, Reader(session))}
    except StopSignalError:
        persist_login_stop()
        raise
    finally:
        session.clear()


if __name__ == '__main__':
    try:
        payload = run(json.loads(sys.stdin.readline(100_001)), os.environ)
        print(json.dumps(payload, ensure_ascii=False))
    except Exception:
        # 실패·중단 신호 뒤에는 재시도하지 않는다. 원문·예외는 출력하지 않는다.
        print('{"enabled": true, "results": []}')
        raise SystemExit(1)
