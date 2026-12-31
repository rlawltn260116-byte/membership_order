"""12-30 새 주문 상세 골격과 주문내역 링크만 대조한다. 원문·uid는 저장하지 않는다."""
import re
import urllib.parse
from http_cart import Document, Element, normal, one, values

DETAIL_PATH_PATTERN = r'/shop/orderinquiryview\.php\?od_id=\d{16}&uid=[0-9A-Za-z]{32}'


def detail_path_allowed(path):
    return isinstance(path, str) and re.fullmatch(DETAIL_PATH_PATTERN, path) is not None


def history_detail_path(source, number):
    """해당 번호의 상세 링크가 모두 같고 uid가 정확할 때만 경로를 반환한다."""
    candidates = []
    for anchor in Document(source).root.all('a'):
        href = anchor.attrs.get('href', '')
        raw = urllib.parse.urlsplit(href)
        url = urllib.parse.urlsplit(urllib.parse.urljoin('https://eroumcare.com/shop/orderinquiry.php', href))
        query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
        if url.path != '/shop/orderinquiryview.php' or number not in query.get('od_id', []):
            continue
        if (url.scheme != 'https' or url.netloc != 'eroumcare.com' or url.fragment or
                raw.path not in ('/shop/orderinquiryview.php', 'orderinquiryview.php') or
                set(query) != {'od_id', 'uid'} or query.get('od_id') != [number] or
                len(query.get('uid', [])) != 1 or not re.fullmatch(r'[0-9A-Za-z]{32}', query['uid'][0])):
            return None
        candidates.append('/shop/orderinquiryview.php?od_id=' + number + '&uid=' + query['uid'][0])
    # 실제 주문내역은 한 주문에 완전히 같은 링크를 세 번 넣는다(12-29). uid가 다르면 어느 것인지 몰라 멈춘다.
    return candidates[0] if len(set(candidates)) == 1 else None


def children(node, tag=None, cls=None):
    return [n for n in node.children if isinstance(n, Element) and
            (tag is None or n.tag == tag) and (cls is None or n.has_class(cls))]


def by_class(root, tag, cls):
    return [n for n in root.all(tag) if n.has_class(cls)]


# 12-30 새 상세 화면의 수량 표기. '옵션명:옵션값 · 수량 N개' 또는 '수량 N개'(가운데 점은 U+00B7).
SPEC_PATTERN = r'(?:([^:\u00b7]+):([^\u00b7]+) \u00b7 )?수량 ([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)개'
AMOUNT_LABELS = ('단가', '공급가액', '부가세', '총금액')


def won(text):
    match = re.fullmatch(r'((?:[1-9]\d{0,2}(?:,\d{3})+)|\d+)원', text)
    return int(match[1].replace(',', '')) if match else None


MAX_DETAIL_LINES = 30


def detail_snapshot(source):
    """12-30 새 주문 상세 골격. 한 주문번호와 상품 카드 1~30개(카드마다 금액 묶음 하나·상품 줄 하나)일 때만 값을 돌려준다.

    12-31 실제 여러 상품 주문(2상품·8상품) 관찰: 주문번호는 하나이고 모든 상품 줄의 data-od-id가 그 번호다.
    상품마다 div.sd_od_products 안에 article.sd_od_card가 하나씩 있고, 카드의 dl.amounts(단가·공급가액·부가세·총금액)는
    그 카드의 상품 줄 금액이다. 같은 상품의 다른 옵션은 상품명이 같은 별도 카드다. 구조가 다르면 None.
    """
    doc = Document(source)
    heads = by_class(doc.root, 'div', 'sd_od_head')
    if len(heads) != 1:
        return None
    nos = children(heads[0], 'div', 'no')
    if len(nos) != 1:
        return None
    labels, numbers = children(nos[0], 'span'), children(nos[0], 'strong')
    if not labels or labels[0].text() != '주문번호' or len(numbers) != 1 or not re.fullmatch(r'\d{16}', numbers[0].text()):
        return None
    number = numbers[0].text()
    cards, items = by_class(doc.root, 'article', 'sd_od_card'), by_class(doc.root, 'div', 'sd_od_item')
    products = by_class(doc.root, 'div', 'sd_od_products')
    if not 1 <= len(cards) <= MAX_DETAIL_LINES or len(items) != len(cards) or len(products) != 1:
        return None
    # 상품 영역의 직계 자식은 제목(최대 1개)과 상품 카드뿐이어야 한다. 카드가 다른 곳에 있으면 어느 주문 줄인지 모른다.
    block = children(products[0])
    headings = [n for n in block if n.tag == 'div' and n.has_class('sd_od_heading')]
    if (len(headings) > 1 or [n for n in block if n.tag == 'article' and n.has_class('sd_od_card')] != cards or
            len(block) != len(headings) + len(cards)):
        return None
    lines = []
    for card in cards:
        parts = children(card)
        amounts, card_items = children(card, 'dl', 'amounts'), children(card, 'div', 'sd_od_item')
        if len(parts) != 2 or len(amounts) != 1 or len(card_items) != 1:
            return None
        item = card_items[0]
        if item.attrs.get('data-od-id') != number:
            return None
        pairs = []
        for row in children(amounts[0], 'div'):
            dt, dd = children(row, 'dt'), children(row, 'dd')
            if len(dt) != 1 or len(dd) != 1:
                return None
            pairs.append((dt[0].text(), won(dd[0].text())))
        if [k for k, _ in pairs] != list(AMOUNT_LABELS) or any(v is None for _, v in pairs):
            return None
        money = dict(pairs)
        infos = children(item, 'div', 'info')
        if len(infos) != 1:
            return None
        names, specs = children(infos[0], 'p', 'name'), children(infos[0], 'p', 'spec')
        if len(names) != 1 or len(specs) != 1 or any(isinstance(c, Element) for c in names[0].children + specs[0].children):
            return None
        spec = re.fullmatch(SPEC_PATTERN, specs[0].text())
        if not spec or not names[0].text():
            return None
        lines.append({'name': names[0].text(), 'optionName': spec[1], 'option': spec[2],
                      'quantity': int(spec[3].replace(',', '')), 'unit': money['단가'], 'supply': money['공급가액'],
                      'vat': money['부가세'], 'total': money['총금액']})
    pays = by_class(doc.root, 'dl', 'pay_info')
    if len(pays) != 1:
        return None
    first = children(pays[0], 'div')
    pay_dt = children(first[0], 'dt') if first else []
    pay_dd = children(first[0], 'dd') if first else []
    if len(pay_dt) != 1 or pay_dt[0].text() != '결제방식' or len(pay_dd) != 1 or not pay_dd[0].text():
        return None
    return {'number': number, 'payment': pay_dd[0].text(), 'items': lines}


def line_keys(fields, product_names):
    """상품 줄마다 상세에서 가릴 열쇠(사이트 상품명, 옵션값 또는 None). 이름 없음·여러 단계 옵션·중복이면 None.

    제출 전 검사(eroum_submission_contract)와 제출 뒤 상세 대조가 같은 규칙을 쓴다. 제출 뒤에 구분할 수 없는 묶음은
    처음부터 보내지 않는다.
    """
    ids, options = values(fields, 'it_id[]'), values(fields, 'io_id[]')
    if not 1 <= len(ids) <= MAX_DETAIL_LINES or len(ids) != len(options) or not isinstance(product_names, dict):
        return None
    keys = []
    for product_id, option in zip(ids, options):
        name = product_names.get(product_id)
        # 여러 단계 옵션(\x1e)의 상세 표기 대응은 아직 없다. 옵션 유무와 값으로만 같은 줄인지 가린다.
        if not isinstance(name, str) or not normal(name) or not isinstance(option, str) or '\x1e' in option:
            return None
        keys.append((normal(name), normal(option) if option else None))
    return keys if len(set(keys)) == len(keys) else None


def expected_lines(fields, product_names):
    """제출 필드의 상품 줄(상품명·옵션·수량·줄 금액). 상세에서 서로 구분할 수 없거나 형식이 다르면 None."""
    keys = line_keys(fields, product_names)
    quantities, prices = values(fields, 'ct_qty[]'), values(fields, 'ct_price[]')
    if keys is None or not len(keys) == len(quantities) == len(prices):
        return None
    if any(not re.fullmatch(r'[1-9]\d*', q) or not re.fullmatch(r'\d+', p) for q, p in zip(quantities, prices)):
        return None
    return [{'key': key, 'quantity': int(q), 'total': int(p)} for key, q, p in zip(keys, quantities, prices)]


def confirm_detail(source, number, fields, product_names):
    """번호·월 마감 정산과 상품 줄 전체(상품명·옵션·수량·줄 금액)가 일대일로 정확히 맞을 때만 확인한다.

    상품 ID 링크가 없어 준비 때 받은 사이트 상품명(it_name)과 옵션값(io_id)으로 줄을 가린다. 순서 차이는 허용하지만
    빠지거나 남는 줄, 같은 (상품명, 옵션) 줄이 둘 이상이면 어느 줄인지 몰라 None(UNKNOWN)이다.
    """
    result = detail_snapshot(source)
    expected = expected_lines(fields, product_names)
    if (not result or expected is None or result['number'] != number or one(fields, 'od_settle_case') != '월 마감 정산' or
            result['payment'] != '월 마감 정산' or len(result['items']) != len(expected)):
        return None
    shown = {}
    for item in result['items']:
        key = (item['name'], normal(item['option']) if item['option'] is not None else None)
        if key in shown:
            return None
        shown[key] = item
    if set(shown) != {line['key'] for line in expected}:
        return None
    for line in expected:
        item = shown[line['key']]
        if (item['quantity'] != line['quantity'] or item['total'] != line['total'] or
                item['unit'] * item['quantity'] != item['total'] or item['supply'] + item['vat'] != item['total']):
            return None
    return {}


def safe_structure(source):
    """고정 위치와 표시 존재만 반환한다. 번호·uid·상품명은 반환하지 않는다."""
    result = detail_snapshot(source)
    kinds = [('option' if item['option'] is not None else 'quantity') for item in result['items']] if result else []
    return {'state': 'CONFIRMED' if result else 'UNKNOWN',
            'monthlySettlement': bool(result and result['payment'] == '월 마감 정산'),
            'specKind': kinds[0] if len(kinds) == 1 else None,
            'lines': len(kinds), 'specKinds': kinds,
            'positions': ['div.sd_od_head > div.no > strong', 'div.sd_od_products > article.sd_od_card > dl.amounts',
                          'article.sd_od_card > div.sd_od_item > div.info > p.name + p.spec', 'dl.pay_info'] if result else []}
