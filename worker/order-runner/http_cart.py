"""브라우저 없는 시험 장바구니. 주문·결제 전송 기능은 제공하지 않는다."""
from dataclasses import dataclass, field
from html.parser import HTMLParser
import gzip
import json
import re
import urllib.error
import urllib.parse
import urllib.request

from http_login_draft import VendorHttpSession, LoginError, ScreenChangedError, check_stop_signal


def normal(value):
    return ' '.join(value.split())


@dataclass(eq=False)
class Element:
    tag: str
    attrs: dict = field(default_factory=dict)
    children: list = field(default_factory=list)
    parent: object = None

    def all(self, tag=None):
        for child in self.children:
            if isinstance(child, Element):
                if tag is None or child.tag == tag:
                    yield child
                yield from child.all(tag)

    def text(self):
        return normal(' '.join(c.text() if isinstance(c, Element) else c
                               for c in self.children if not isinstance(c, Element) or c.tag not in ('script', 'style')))

    def has_class(self, name):
        return name in self.attrs.get('class', '').split()


class Document(HTMLParser):
    VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}

    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.root = Element('document')
        self.stack = [self.root]
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        node = Element(tag, dict(attrs), parent=self.stack[-1])
        self.stack[-1].children.append(node)
        if tag not in self.VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                break

    def handle_data(self, data):
        self.stack[-1].children.append(data)

    def form(self, target):
        forms = [n for n in self.root.all('form') if target in (n.attrs.get('id'), n.attrs.get('name'))]
        if len(forms) != 1:
            raise LoginError('폼 개수 또는 구조 변경')
        return forms[0]


def controls(form):
    return [n for n in form.all() if n.tag in ('input', 'select', 'textarea') and n.attrs.get('name')]


def serialize(form):
    return serialize_nodes(controls(form))


def serialize_nodes(nodes):
    pairs = []
    for n in nodes:
        a = n.attrs
        kind = a.get('type', '').lower()
        if 'disabled' in a or kind in ('button', 'submit', 'reset', 'file', 'image'):
            continue
        if kind in ('checkbox', 'radio') and 'checked' not in a:
            continue
        if n.tag == 'select':
            options = [o for o in n.all('option') if 'disabled' not in o.attrs]
            selected = [o for o in options if 'selected' in o.attrs]
            if not selected and 'multiple' not in a:
                selected = options[:1]
            pairs.extend((a['name'], o.attrs.get('value', o.text())) for o in selected)
        else:
            pairs.append((a['name'], n.text() if n.tag == 'textarea' else a.get('value', 'on' if kind in ('checkbox', 'radio') else '')))
    return pairs


def values(pairs, name):
    return [v for k, v in pairs if k == name]


def one(pairs, name):
    found = values(pairs, name)
    if len(found) != 1:
        raise LoginError('필수 필드 누락 또는 중복')
    return found[0]


def replace(pairs, name, value):
    return [(k, v) for k, v in pairs if k != name] + [(name, value)]


def set_one(pairs, name, value):
    """정확히 하나인 필드의 값만 제자리에서 바꾼다. 브라우저 직렬화 순서를 보존한다."""
    if len(values(pairs, name)) != 1:
        raise LoginError('필수 필드 누락 또는 중복')
    return [(k, value if k == name else v) for k, v in pairs]


def positive_int(value):
    if not re.fullmatch(r'[1-9]\d*', value):
        raise LoginError('수량 표시 미확인')
    return int(value)


@dataclass(frozen=True)
class CartRow:
    product_id: str
    name: str
    option: str
    quantity: int
    selector: str
    selector_value: str
    cart_id: str

    def safe_summary(self):
        return {'product_id': self.product_id, 'model': self.name, 'option': self.option,
                'quantity': self.quantity, 'row_identifier_present': bool(self.cart_id)}


@dataclass
class CartSnapshot:
    vendor: str
    rows: list
    fields: list
    empty_marker: bool

    def require_empty(self):
        if self.rows or not self.empty_marker:
            raise LoginError('빈 장바구니 미확인: 변경 없이 중단')

    def require_single(self, product_id, model, quantity=1, option=''):
        if len(self.rows) != 1:
            raise LoginError('승인된 단일 상품 행 아님: 변경 없이 중단')
        row = self.rows[0]
        if (row.product_id, row.name, row.quantity, row.option) != (product_id, model, quantity, option):
            raise LoginError('상품 ID·모델·옵션·수량 대조 실패: 변경 없이 중단')
        return row

    def require_items(self, expected):
        from collections import Counter
        actual = Counter((r.product_id, r.name, r.option, r.quantity) for r in self.rows)
        if not expected or actual != Counter(expected) or len(self.rows) != len(expected):
            raise LoginError('장바구니 전체 상품·옵션·수량 대조 실패')
        return self.rows


@dataclass(repr=False)
class OrderDraft:
    """민감 기본값은 메모리에만 둔다. 전송 메서드나 원문 출력은 없다."""
    fields: list
    report: dict

    def safe_summary(self):
        return self.report.copy()

    def clear(self):
        self.fields.clear()
        if hasattr(self, 'expected_fields'):
            self.expected_fields.clear()
        if hasattr(self, 'amount_snapshot'):
            self.amount_snapshot = ()


def build_order_draft(vendor, html, row, recipient):
    if vendor != 'bofeel':
        # 이로움 주문서는 12-30 새 화면 전용 준비(eroum_order_form)만 쓴다. 예전 표지·필드 판정은 근거가 없어 지웠다.
        raise ScreenChangedError('이로움 예전 주문서 초안 경로 사용 중지')
    document = Document(html)
    form = document.form('frmOrder')
    nodes = controls(form)
    names = {n.attrs['name'] for n in nodes}
    defaults = serialize(form)
    mode_found = any(n.attrs.get('id') == 'shippingNew' and n.attrs['name'] == 'shipping' for n in nodes)
    mode_found = mode_found and any(n.attrs.get('for') == 'shippingNew' and n.text() == '직접 입력'
                                    for n in form.all('label'))
    mapping = {'receiverName': 'name', 'receiverZonecode': 'postcode',
               'receiverAddress': 'address', 'receiverAddressSub': 'detail',
               'receiverPhone': 'phone', 'receiverCellPhone': 'phone', 'orderMemo': 'memo'}
    action = urllib.parse.urljoin('/order/order.php', form.attrs.get('action', ''))
    expected_action = '/order/order_ps.php'
    product_required = {'cartSno[]'}
    expected_rows = row if isinstance(row, list) else [row]
    product_match = (sorted(values(defaults, 'cartSno[]')) == sorted(r.cart_id for r in expected_rows) and
                     len(set(values(defaults, 'cartSno[]'))) == len(expected_rows))
    missing = sorted((set(mapping) | product_required) - names)
    fields = list(defaults)
    for name, source in mapping.items():
        if name in names:
            fields = replace(fields, name, recipient[source])
    if mode_found:
        fields = replace(fields, 'shipping', 'shippingNew')
    permitted = set(mapping) | {'shipping'}
    untouched = [(k, v) for k, v in fields if k not in permitted] == [(k, v) for k, v in defaults if k not in permitted]
    report = {'vendor': vendor, 'field_names': sorted(names), 'missing_fields': missing,
              'address_mode_found': mode_found, 'address_mode': 'shippingNew',
              'action_matches': action == expected_action, 'product_binding_matches': product_match,
              'defaults_preserved': untouched, 'changed_field_names': sorted(k for k in permitted if k in names),
              'submission_allowed': False}
    report['valid'] = not missing and mode_found and action == expected_action and product_match and untouched
    return OrderDraft(fields, report)


EROUM_CART_EMPTY_TEXT = '장바구니에 담긴 상품이 없습니다.'


def eroum_class_nodes(root, tag, name):
    return [n for n in root.all(tag) if n.has_class(name)]


def parse_eroum_cart(html):
    """12-30 새 장바구니. 빈 표시 전부가 맞고 상품 줄이 하나도 없을 때만 빈 장바구니로 본다.

    상품 줄(ul.sd_cart_list > li[data-ct-id])의 세부 구조는 아직 학습하지 않았다. 줄이 있으면 비어 있지 않음으로
    멈추고, 빈 표시가 일부만 맞거나 모르는 구조면 화면 변경으로 멈춘다. 이로움 장바구니는 변경하지 않는다.
    """
    document = Document(html)
    try:
        form = document.form('frmcartlist')
    except LoginError:
        raise ScreenChangedError('이로움 장바구니 화면 구조 변경') from None
    root = document.root
    carts = eroum_class_nodes(root, 'div', 'sd_cart')
    lists = eroum_class_nodes(root, 'ul', 'sd_cart_list')
    counts = [n for n in root.all() if n.attrs.get('id') == 'sdCount']
    rows = [n for n in root.all() if 'data-ct-id' in n.attrs]
    if len(carts) != 1 or len(lists) != 1 or len(counts) != 1 or lists[0] not in carts[0].all('ul'):
        raise ScreenChangedError('이로움 장바구니 화면 구조 변경')
    count = re.fullmatch(r'\((\d+)/(\d+)\)', counts[0].text())
    items = [c for c in lists[0].children if isinstance(c, Element)]
    if rows or items or (count and count[2] != '0') or not carts[0].has_class('is_empty'):
        # 줄이 하나라도 보이면 다른 사람이 담은 상품일 수 있다. 구조와 무관하게 변경 없이 멈춘다.
        if rows or items or (count and count[2] != '0'):
            raise LoginError('빈 장바구니 미확인: 변경 없이 중단')
        raise ScreenChangedError('이로움 장바구니 화면 구조 변경')
    empties = eroum_class_nodes(carts[0], 'div', 'sd_cart_empty')
    messages = [p.text() for e in empties for p in e.all('p')]
    fields = serialize(form)
    names = [n.attrs.get('name') for n in form.all('input')]
    holders = [n for n in form.all('div') if n.attrs.get('id') == 'sdCartFields']
    if (len(empties) != 1 or messages != [EROUM_CART_EMPTY_TEXT] or lists[0].text() or not count or
            count[0] != '(0/0)' or sorted(names) != ['act', 'only_recipient', 'records', 'url'] or
            values(fields, 'records') != ['0'] or len(holders) != 1 or holders[0].children and
            any(isinstance(c, Element) or c.strip() for c in holders[0].children)):
        raise ScreenChangedError('이로움 장바구니 빈 표시 일부 불일치')
    return CartSnapshot('eroum', [], fields, True)


def parse_cart(vendor, html):
    if vendor == 'eroum':
        return parse_eroum_cart(html)
    document = Document(html)
    form = document.form('frmCart')
    rows = []
    all_selectors = [n for n in form.all('input') if n.attrs.get('name') == 'cartSno[]']
    for checkbox in all_selectors:
        tr = checkbox.parent
        while tr and tr.tag != 'tr':
            tr = tr.parent
        if not tr:
            raise LoginError('상품 선택자의 행 연결 미확인')
        a = checkbox.attrs
        product, name = a.get('data-goods-no', ''), a.get('data-goods-nm', '')
        # 사이트 상품명 뒤에는 '[ 입고 예정 안내', '[ 2일 출고지연 ]' 같은 출고 안내가 붙는다(동행 sk-130, BFSC-01,
        # BFMB-109, BFSH-202, 올인원 논슬립 매트 등 12-08 조회). 안내 문구는 바뀌므로 모델 표기만 남긴다.
        name = re.sub(r'\s+\[.*$', '', name)
        quantity = positive_int(a.get('data-default-goods-cnt', ''))
        # 장바구니는 분리형 옵션을 '블루/1개 ~ 2개'처럼 공백 없는 '/'로 표시한다(2026-11-11 실제 확인).
        # 연결표 표기 '블루 / 1개 ~ 2개'와 같게 구분자 앞뒤 공백을 정규화한다.
        option = ' / '.join(re.sub(r'\s*\(\s*개당\s*:?.*$', '', part).strip()
                            for part in re.split(r'\s*/\s*', normal(a.get('data-option-nm', ''))))
        cart_id = a.get('value', '')
        displays = [n.text() for n in tr.all('strong') if n.parent and n.parent.has_class('order_goods_num')]
        if displays != [str(quantity) + '개']:
            raise LoginError('장바구니 표시 수량 불일치')
        if not product or not name or not cart_id or not a.get('value'):
            raise LoginError('행 상품·삭제 식별자 누락')
        rows.append(CartRow(product, name, option, quantity, a['name'], a['value'], cart_id))
    if len({r.cart_id for r in rows}) != len(rows):
        raise LoginError('장바구니 행 식별자 중복')
    return CartSnapshot(vendor, rows, serialize(form), '장바구니에 담겨있는 상품이 없습니다.' in form.text())


PRODUCTS = {'eroum': ('PRO2022102700012', 'DYJ-03'), 'bofeel': ('1000000025', 'BFSH10')}


def deletion_fields(snapshot, row):
    if snapshot.vendor != 'bofeel':
        raise ScreenChangedError('이로움 장바구니 변경 경로 사용 중지')
    if snapshot.rows != [row]:
        raise LoginError('선택 삭제는 검증된 단일 행만 허용')
    product, model = PRODUCTS[snapshot.vendor]
    snapshot.require_single(product, model)
    fields = [(k, v) for k, v in snapshot.fields if k != 'cartSno[]']
    return replace(fields, 'mode', 'cartDelete') + [('cartSno[]', row.cart_id)]


class CartSession(VendorHttpSession):
    """로그인 1회, 변경 재전송 없음. 고정 시험 상품 1행만 지원한다."""
    def __init__(self, vendor):
        super().__init__(vendor)
        self.authenticated = False
        self.created_row = None
        self.cart_html = ''
        self.mutations = set()
        self.order_path = None
        self.created_rows = []
        self.approved_bofeel_items = set()

    def request(self, path, fields=None):
        text = super().request(path, fields)
        if path == self.cart_path and fields is None:
            self.cart_html = text
        return text

    def login(self, username, password):
        result = super().login(username, password)
        self.authenticated = True
        return result

    def get_cart(self):
        if not self.authenticated:
            raise LoginError('인증 확인 전 장바구니 접근 금지')
        html = self.request(self.cart_path)
        if '로그아웃' not in html:
            raise LoginError('세션 만료: 재로그인하지 않고 중단')
        return parse_cart(self.vendor, html)

    def _operation(self, path, fields=None):
        if not self.authenticated:
            raise LoginError('인증 확인 전 작업 금지')
        if self.vendor != 'bofeel':
            # 12-30 새 이로움 장바구니의 상품 줄 구조는 학습 전이다. 담기·삭제·주문서 이동을 보내지 않는다.
            raise ScreenChangedError('이로움 장바구니 변경 경로 사용 중지')
        product, _ = PRODUCTS[self.vendor]
        item_path = '/goods/goods_view.php?goodsNo=' + product
        order_path = self.order_path
        if fields is None:
            scoped_item = any(path == '/goods/goods_view.php?goodsNo=' + p for p, _ in self.approved_bofeel_items)
            if path not in (item_path, order_path) and not scoped_item:
                raise LoginError('허용 GET 범위 밖 요청')
        else:
            if path == '/order/cart_ps.php':
                mode = one(fields, 'mode')
                if mode == 'cartIn':
                    permitted = self.approved_bofeel_items or {(product, '31')}
                    if (one(fields, 'cartMode') != '' or len(values(fields, 'goodsNo[]')) != 1 or len(values(fields, 'optionSno[]')) != 1 or
                            (one(fields, 'goodsNo[]'), one(fields, 'optionSno[]')) not in permitted):
                        raise LoginError('담기 payload 범위 밖 요청')
                elif mode == 'cartDelete':
                    rows = self.created_rows or ([self.created_row] if self.created_row else [])
                    if not rows or sorted(values(fields, 'cartSno[]')) != sorted(r.cart_id for r in rows):
                        raise LoginError('삭제 대상 불일치')
                else:
                    raise LoginError('허용 mode 범위 밖 요청')
            else:
                raise LoginError('허용 POST 범위 밖 요청')
            # 요청 전에 예약한다. 응답 유실 후 같은 변경을 재전송하지 않는다.
            key = (path, one(fields, 'mode'))
            if one(fields, 'mode') == 'cartIn':
                key += (one(fields, 'goodsNo[]'), one(fields, 'optionSno[]'))
            if key in self.mutations:
                raise LoginError('동일 변경 자동 재전송 금지')
            self.mutations.add(key)
        request = urllib.request.Request(self.origin + path,
            data=urllib.parse.urlencode(fields).encode() if fields is not None else None,
            headers={'User-Agent': 'Mozilla/5.0', 'Origin': self.origin,
                     'Referer': self.origin + self.cart_path, 'X-Requested-With': 'XMLHttpRequest',
                     'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'})
        try:
            response = self.opener.open(request, timeout=30)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            status = response.code
            self.trace.append({'method': request.get_method(), 'path': urllib.parse.urlsplit(path).path, 'status': status})
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip':
                raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
            check_stop_signal(text)
            if status != 200:
                raise LoginError('작업 HTTP 응답 미확인: 재전송 없이 중단')
            return text

    def delete_row(self, snapshot, row):
        if self.created_row != row:
            raise LoginError('이 실행의 승인된 행 아님')
        fields = deletion_fields(snapshot, row)
        return self._operation('/order/cart_ps.php', fields)

    def add_one(self, snapshot):
        if self.vendor != 'bofeel':
            raise ScreenChangedError('이로움 장바구니 변경 경로 사용 중지')
        snapshot.require_empty()
        if snapshot.vendor != self.vendor or self.created_row:
            raise LoginError('중복 담기 또는 업체 불일치')
        product, model = PRODUCTS[self.vendor]
        html = self._operation('/goods/goods_view.php?goodsNo=' + product)
        fields = serialize(Document(html).form('frmView'))
        if values(fields, 'goodsNo[]') != [product] or values(fields, 'goodsCnt[]') != ['1'] or len(values(fields, 'optionSno[]')) != 1:
            raise LoginError('상품 폼 ID·수량·옵션 미확인')
        if one(fields, 'optionFl') != 'n' or not one(fields, 'optionSno[]'):
            raise LoginError('승인된 단일 기본 옵션 아님')
        fields = replace(replace(fields, 'mode', 'cartIn'), 'cartMode', '')
        response = self._operation('/order/cart_ps.php', fields)
        try:
            data = json.loads(response)
        except ValueError:
            raise LoginError('담기 JSON 응답 미확인') from None
        if not isinstance(data, dict) or str(data.get('error', '0')).lower() not in ('0', 'false', 'none', ''):
            raise LoginError('담기 오류 응답')
        after = self.get_cart()
        self.created_row = after.require_single(product, model)
        return after

    def open_order(self):
        if self.vendor != 'bofeel':
            raise ScreenChangedError('이로움 장바구니 변경 경로 사용 중지')
        if not self.created_row:
            raise LoginError('검증된 상품 없이 주문서 조회 금지')
        # 전체 상품 주문은 쿠폰이 없는 경우 order.php GET만 수행한다.
        if ('function gd_order_all()' not in self.cart_html or
                "location.href='../order/order.php';" not in self.cart_html or
                any(n.has_class('js_btn_coupon_cancel') for n in Document(self.cart_html).root.all())):
            raise LoginError('보필 전체 상품 주문 흐름 미확인 또는 쿠폰 적용 상태')
        if self.order_path is not None:
            raise LoginError('주문서 중복 이동 금지')
        self.order_path = '/order/order.php'
        html = self._operation(self.order_path)
        if '로그아웃' not in html:
            raise LoginError('주문서 인증 상태 미확인')
        return html

    def order_draft(self, recipient):
        html = self.open_order()
        return build_order_draft(self.vendor, html, self.created_row, recipient)

    def clear(self):
        super().clear()
        self.authenticated = False
        self.cart_html = ''
        self.created_row = None
        self.order_path = None
        self.created_rows.clear()
        self.approved_bofeel_items.clear()
