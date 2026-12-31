"""12-30 새 주문 상세 골격과 주문내역 링크만 대조한다. 원문·uid는 저장하지 않는다."""
import re
import urllib.parse
from http_cart import Document, Element, normal, one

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


def detail_snapshot(source):
    """12-30 새 주문 상세 골격. 한 주문·한 상품 카드·한 상품 줄일 때만 값을 돌려준다. 구조가 다르면 None."""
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
    if len(cards) != 1 or len(items) != 1 or items[0] not in list(cards[0].all('div')):
        return None
    item = items[0]
    if item.attrs.get('data-od-id') != number:
        return None
    amounts = children(cards[0], 'dl', 'amounts')
    if len(amounts) != 1:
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
    if not spec:
        return None
    pays = by_class(doc.root, 'dl', 'pay_info')
    if len(pays) != 1:
        return None
    first = children(pays[0], 'div')
    pay_dt = children(first[0], 'dt') if first else []
    pay_dd = children(first[0], 'dd') if first else []
    if len(pay_dt) != 1 or pay_dt[0].text() != '결제방식' or len(pay_dd) != 1 or not pay_dd[0].text():
        return None
    return {'number': number, 'payment': pay_dd[0].text(),
            'items': [{'name': names[0].text(), 'optionName': spec[1], 'option': spec[2],
                       'quantity': int(spec[3].replace(',', '')), 'unit': money['단가'], 'supply': money['공급가액'],
                       'vat': money['부가세'], 'total': money['총금액']}]}


def confirm_detail(source, number, fields, product_name):
    """번호·월 마감 정산·상품명·옵션·수량·줄 금액이 모두 맞을 때만 확인. 상품 ID 링크가 없어 상품명으로 대조한다."""
    result = detail_snapshot(source)
    if (not result or result['number'] != number or one(fields, 'od_settle_case') != '월 마감 정산' or
            result['payment'] != '월 마감 정산'):
        return None
    item = result['items'][0]
    option_id = one(fields, 'io_id[]')
    if (not isinstance(product_name, str) or not normal(product_name) or item['name'] != normal(product_name) or
            item['quantity'] != int(one(fields, 'ct_qty[]'))):
        return None
    # 여러 단계 옵션(\x1e)의 표기는 아직 보지 못했다. 옵션 유무가 기대와 다르면 같은 상품인지 몰라 멈춘다.
    if '\x1e' in option_id or (option_id == '') != (item['option'] is None):
        return None
    if option_id and normal(item['option']) != normal(option_id):
        return None
    total = int(one(fields, 'ct_price[]'))
    if (item['total'] != total or item['unit'] * item['quantity'] != item['total'] or
            item['supply'] + item['vat'] != item['total']):
        return None
    return {}


def safe_structure(source):
    """고정 위치와 표시 존재만 반환한다. 번호·uid·상품명은 반환하지 않는다."""
    result = detail_snapshot(source)
    return {'state': 'CONFIRMED' if result else 'UNKNOWN',
            'monthlySettlement': bool(result and result['payment'] == '월 마감 정산'),
            'specKind': ('option' if result['items'][0]['option'] is not None else 'quantity') if result else None,
            'positions': ['div.sd_od_head > div.no > strong', 'article.sd_od_card > dl.amounts',
                          'div.sd_od_item > div.info > p.name + p.spec', 'dl.pay_info'] if result else []}
