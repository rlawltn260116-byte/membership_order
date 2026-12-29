"""12-29 관찰 골격의 주문 상세와 주문내역 링크만 대조한다. 원문·uid는 저장하지 않는다."""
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


def detail_snapshot(source):
    doc = Document(source)
    pairs = {}
    for info in (n for n in doc.root.all('div') if n.has_class('all-info')):
        for li in info.all('li'):
            for div in children(li, 'div'):
                labels, spans = children(div, 'b'), children(div, 'span')
                if len(labels) != 1 or labels[0].text() not in ('주문번호', '결제방식'):
                    continue
                label = labels[0].text()
                if label in pairs or len(spans) != 1:
                    return None
                pairs[label] = spans[0].text()
    if not re.fullmatch(r'\d{16}', pairs.get('주문번호', '')) or not pairs.get('결제방식'):
        return None
    tables = [n for n in doc.root.all('div') if n.has_class('table-list2')]
    if len(tables) != 1:
        return None
    heads, lists = children(tables[0], 'ul', 'head'), children(tables[0], 'div', 'list')
    if len(heads) != 1 or len(lists) != 1:
        return None
    pro, num = children(heads[0], 'li', 'pro'), children(heads[0], 'li', 'num')
    if len(pro) != 1 or pro[0].text() != '상품(옵션)' or len(num) != 1 or num[0].text() != '수량':
        return None
    rows = children(lists[0], 'ul', 'cb')
    if len(rows) != 1:
        return None
    pro, num = children(rows[0], 'li', 'pro'), children(rows[0], 'li', 'num')
    if len(pro) != 1 or len(num) != 1:
        return None
    names = [n for n in pro[0].all('div') if n.has_class('name')]
    if len(names) != 1:
        return None
    anchors = children(names[0], 'a')
    if len(anchors) != 1:
        return None
    anchor = anchors[0]
    url = urllib.parse.urlsplit(urllib.parse.urljoin('https://eroumcare.com/shop/', anchor.attrs.get('href', '')))
    query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
    if (url.scheme != 'https' or url.netloc != 'eroumcare.com' or url.path != '/shop/item.php' or url.fragment or
            not set(query) <= {'it_id', 'ca_id'} or len(query.get('it_id', [])) != 1 or
            not query['it_id'][0] or any(len(v) != 1 for v in query.values())):
        return None
    qty = num[0].text()
    if not re.fullmatch(r'(?:[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)개', qty):
        return None
    # 이미지 링크와 모바일 상태·가격 중복은 읽지 않는다. 이름과 별도로 표시된 옵션은 정확히 대조한다.
    option = normal(' '.join(n.text() if isinstance(n, Element) else n for n in names[0].children if n is not anchor))
    return {'number': pairs['주문번호'], 'payment': pairs['결제방식'],
            'items': [{'productId': query['it_id'][0], 'name': anchor.text(),
                       'option': option or None, 'quantity': int(qty[:-1].replace(',', ''))}]}


def confirm_detail(source, number, fields, product_name):
    result = detail_snapshot(source)
    if not result or result['number'] != number or result['payment'] != one(fields, 'od_settle_case'):
        return None
    item = result['items'][0]
    if (item['productId'] != one(fields, 'it_id[]') or item['quantity'] != int(one(fields, 'ct_qty[]')) or
            item['name'] != normal(product_name)):
        return None
    expected_option = normal(one(fields, 'io_id[]').replace('\x1e', ' > '))
    if item['option'] is not None and item['option'] != expected_option:
        return None
    return {'optionUnverified': True} if item['option'] is None else {}


def safe_structure(source):
    """고정 위치와 표시 존재만 반환한다. 번호·uid·상품명은 반환하지 않는다."""
    result = detail_snapshot(source)
    return {'state': 'CONFIRMED' if result else 'UNKNOWN',
            'monthlySettlement': bool(result and result['payment'] == '월 마감 정산'),
            'positions': ['div.all-info li > div > b + span', 'div.table-list2 > div.list > ul.cb'] if result else []}
