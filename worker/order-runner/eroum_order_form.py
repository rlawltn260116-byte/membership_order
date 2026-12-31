"""12-30 새 이로움 간편 주문서(simple_order.php)의 브라우저 동작을 메모리에서 재현하고 검사한다.

근거: 12-30 저장본과 같은 날 실제 화면(함수·인라인 스크립트 동일 확인)에서 읽은 공개 소스.
- 상품 줄은 select_item(obj, io_id, ct_qty)이 #ofRowTemplate으로 ul#so_item_list 안에 만든다.
- 화면을 열면 sd_set_mode('normal') → update_pen_type()이 pen_id·pen_nm을 비활성화해 전송에서 빠진다.
- [주문하기](#ofSubmit) → 입력 검사 → 확인 창(#ofConfirmModal .confirm) → form_submit(선행 ajax.simple_order.php)
  → HTMLFormElement.prototype.submit.call(form)으로 orderformupdate.php에 보낸다. 폼 onsubmit은 "return false;"다.
- 묶음할인은 줄 금액(ct_price[])과 od_price에 반영되고, 우대할인은 화면 표시만 한다(청구는 거래명세 계산).
원문·회원 기본값·수취인 정보는 저장하거나 출력하지 않는다.
"""
import hashlib
import re

from http_cart import Document, Element, controls, serialize_nodes, values
from http_login_draft import LoginError, ScreenChangedError

# 12-30 저장본의 함수별 정규화 해시. 하나라도 바뀌면 자동 수용하지 않고 화면 변경으로 멈춘다.
FUNCTION_HASHES = {
    'form_submit': '35681b072d8f0c1d03f75c4ebbb1ee0796d0062fbe20656380e631ef0dfa9000',
    'chkOrderMatchEform': '3de6a6ac6e2faffed7c39014a703d996e63bbf21184aed37d5676570c19ee56a',
    'call_unload': '7bc443aaeb52cf3339ff96e803c0aca31f1062b707acf5e1900662dda3492d0f',
    'sd_report_validity': 'eb3b1af4b3eefed4c6b5f9efc99457fe956914520da110cf3a82fe2e797b89e3',
    'update_pen_type': 'd829f813599ec449c8970768d0a273d69bddf1ff58188fd9d4961a08d872cf86',
    'sd_set_mode': '766583e04aa98b2b44b4e156903131787a37a34feafe623c32a5c83012dc19d6',
    'select_item': 'f5cc9d9ee9e715a607f541a048184df74f4dc1d9d4e0cff0e463548f21c764c5',
    'sd_row_state': '866c45b6cef5d6d8d217c6b27cbfb0d8edc55bb2af39aaa9094614ca2d2b1f66',
    'sd_rows': '1165cc89e92d1adb49f25624ff72f19bb0a5925e9a05b8dcac010345076ef0c3',
    'sd_qty_bounds': '3d6757d15e38041b68334213e4f730d3991d2ed0aec57d1806c0d1170acd5ea8',
    'sd_qty_over': '812caa0e35354aa38978fbd3f9d7f6536a0090d76abfa7b9adea18339c0b6404',
    'cntAllQty': 'b85db666e749bea6f6ee4f3784f0f7371543a299a79f516f01362f2732e3cb21',
    'get_delivery_ca_id': '368042508c68a3a3a8911a105d983b7cf5db90dc3322c82cc8b02058a939293a',
    'check_no_item': '47065b70c2f9a672d37805ebe052972c1486f2acb99b158748f03a9b701a0027',
    'apply_weltool_limit': 'c03d6327745a49d1a4d429f8f36f699bbeb72f3c6520347293c387bd4de5fc94',
    'order_pen_id': '1d8b7b09a5116d63a42c876a369bbbbb15528eedcd3b33d6eba4f8da0104caee',
    'active_weltool_limit': '8bb2f16a817c0e1d5e4b4cd4ba9b362d69c511897ddb6ce1fb591fcae1602f77',
    'sd_render_summary': 'b0d3e8ab240a00895304866a4a015262efa21512531f0f2bd498a00f5958193c',
    'calculate_sendcost': '872afbf6bd6a8763a7690bcd8cb9d2427197616ea0db8a767cb1232d91b7b394',
}
# 함수가 아닌 처리기 묶음(시작·끝 표지가 각각 정확히 한 번 있어야 한다)과 상품 줄 템플릿.
SEGMENTS = {
    'submit_handlers': ('  // ===== 주문하기 (퍼블리싱 #ofSubmit → #ofConfirmModal) =====', '  // 폼 전송\n'),
    'delivery_handlers': ('  // ===== 배송정보 =====', '</script>'),
    'row_template': ('<template id="ofRowTemplate">', '</template>'),
}
SEGMENT_HASHES = {
    'submit_handlers': 'e77fc450834edc997ee4e7cd15bbb03a2ada06408dbdf4e2170873b5a6cc52a7',
    'delivery_handlers': 'c9cd9b03458074960eb098d0b10bd30942d387747220731663bef6da82b692bc',
    'row_template': '6f819616ebbbe9c5ad7fc2117e6238d41bbd516a216c909925b43eb3f2768e00',
}
# 제출 진입점이 하나뿐인지 보는 소스 전체 토큰 개수. 처리기가 추가되면 개수가 달라진다.
TOKEN_COUNTS = {'HTMLFormElement': 1, 'ofConfirmModal': 4, 'ofSubmit': 4, 'form_submit': 2, 'requestSubmit': 0,
                'orderformupdate': 1, 'ajax.simple_order': 4, 'forderform': 8, 'onsubmit': 1, '.submit(': 1,
                'ofNewAddress': 2, 'checkUnload': 5, 'beforeunload': 1}
# 같은 사이트에서 불러오는 스크립트 경로(질의 제외). 새 스크립트가 붙으면 처리기를 확인하기 전까지 멈춘다.
SCRIPT_PATHS = (
    '/js/apms.js',
    '/js/common.js',
    '/js/evidence-photo-compressor.js',
    '/js/jquery-migrate-1.2.1.min.js',
    '/js/jquery-ui.min.js',
    '/js/new_js/thkc_script.js',
    '/js/payment_eroum.js',
    '/js/placeholders.min.js',
    '/js/recipient_weltool_limit.js',
    '/js/remote_area_quote.js',
    '/js/sales_discount/components.js',
    '/js/sales_discount_site.js',
    '/js/sns.js',
    '/js/subrental/client/ui/SubRentalToast.js',
    '/js/subrental/client/ui/tui-date-picker.js',
    '/js/wrest.js',
    '/lang/korean/lang.js',
    '/skin/admin/new/js/sticky.js',
    '/thema/eroumcare_new/assets/bs3/js/bootstrap.min.js',
    '/thema/eroumcare_new/assets/js/common_new.js',
    '/thema/eroumcare_new/assets/js/jquery.cookie.js',
    '/thema/eroumcare_new/assets/js/slick.min.js',
)

# 학습한 함수가 그대로 있어도 다른 처리기로 우회하거나 다시 할당하면 멈춘다. 검색창의 인자 없는 $(...).submit()은
# 다른 폼(검색)을 보내는 기존 호출이라 허용하고, 그 밖의 제출 콜백 등록·재할당은 모두 보류한다.
BYPASS_PATTERNS = (
    r'\b(?:form_submit|chkOrderMatchEform|call_unload|calculate_order_price|sd_render_summary|select_item)\s*=(?!=)',
    r'\.(?:on|one|bind|addEventListener|delegate)\s*\([^)]{0,80}[\'"]submit(?:[.\s][^\'"]*)?[\'"]',
    r'\.submit\s*\(\s*(?!\s*\))',
    r'(?:simple_order|forderform)[^;\n]{0,200}\.submit\s*\(',
    r'\.onsubmit\s*=(?!=)',
    r'prototype\.submit\s*=(?!=)',
    r'\$\.fn\.submit\s*=(?!=)',
    r'\brequestSubmit\b',
)

ROW_KEYS = ('it_id', 'it_price', 'it_buy_min_qty', 'it_buy_max_qty', 'it_buy_inc_qty', 'it_sc_type', 'it_sc_qty',
            'it_sc_minimum', 'it_sc_price', 'it_even_odd', 'it_even_odd_price', 'io_type', 'io_price', 'ca_id',
            'ca_id2', 'ca_id3', 'ca_id_delivery', 'cp_price', 'stock_status', 'ct_price')
# 상품 줄의 전송 순서: 숨은 칸(ROW_KEYS) → io_id[](select 또는 hidden) → 템플릿의 prodMemo[] → ct_qty[].
ROW_FIELDS = tuple(k + '[]' for k in ROW_KEYS) + ('io_id[]', 'prodMemo[]', 'ct_qty[]')
# 일반주문 초기화가 끄는 칸. 실제 브라우저 전송에는 없다.
NORMAL_MODE_DISABLED = (('pen_id', 'pen_id'), ('ofRecipient', 'pen_nm'))
PROD_MEMO_MAXLENGTH = 40
SALE_SUFFIXES = ('', '_02', '_03', '_04', '_05')
RECIPIENT_FIELDS = {'od_b_name': 'name', 'od_b_tel': 'phone', 'od_b_hp': 'phone', 'od_b_zip': 'postcode',
                    'od_b_addr1': 'address', 'od_b_addr2': 'detail', 'od_memo': 'memo'}


def normalized(source):
    return source.replace('\r\n', '\n')


def function_source(source, name):
    """'function 이름(' 줄부터 같은 들여쓰기의 닫는 중괄호 줄까지. 한 줄 함수는 그 줄만."""
    source = normalized(source)
    starts = list(re.finditer(r'(?m)^([ \t]*)function ' + re.escape(name) + r'\([^\n]*$', source))
    if len(starts) != 1 or len(re.findall(r'\bfunction\s+' + re.escape(name) + r'\s*\(', source)) != 1:
        raise ScreenChangedError('주문서 함수 중복·누락')
    start = starts[0]
    line = start.group(0)
    if line.count('{') and line.count('{') == line.count('}') and line.rstrip().endswith('}'):
        return line.strip()
    if not line.rstrip().endswith('{'):
        raise ScreenChangedError('주문서 함수 구조 변경')
    end = re.search(r'(?m)^' + re.escape(start[1]) + r'\}\s*$', source[start.end():])
    if not end:
        raise ScreenChangedError('주문서 함수 끝 미확인')
    return source[start.start():start.end() + end.end()].strip()


def segment_source(source, name):
    begin, finish = SEGMENTS[name]
    source = normalized(source)
    if source.count(begin) != 1:
        raise ScreenChangedError('주문서 처리기 구조 변경')
    start = source.index(begin)
    end = source.find(finish, start + len(begin))
    if end < 0:
        raise ScreenChangedError('주문서 처리기 끝 미확인')
    return source[start:end + len(finish)]


def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def script_paths(source):
    paths = set()
    for node in Document(source).root.all('script'):
        src = node.attrs.get('src', '')
        if not src:
            continue
        match = re.fullmatch(r'(?:https://eroumcare\.com)?(/[^?#\s]*)(?:\?[^#\s]*)?', src)
        if match:
            paths.add(match[1])
        elif not re.match(r'https://(?!eroumcare\.com)', src):
            raise ScreenChangedError('주문서 스크립트 주소 형식 변경')
    return tuple(sorted(paths))


def validate_source(source):
    """학습한 제출·상품 줄·초기화 소스와 같은지 본다. 원문은 저장하지 않는다."""
    if not FUNCTION_HASHES or not SEGMENT_HASHES or not SCRIPT_PATHS:
        raise ScreenChangedError('주문서 소스 기준 없음')
    for name, expected in FUNCTION_HASHES.items():
        if digest(function_source(source, name)) != expected:
            raise ScreenChangedError('주문서 함수 소스 변경')
    for name, expected in SEGMENT_HASHES.items():
        if digest(segment_source(source, name)) != expected:
            raise ScreenChangedError('주문서 처리기 소스 변경')
    text = normalized(source)
    if any(re.search(pattern, text) for pattern in BYPASS_PATTERNS):
        raise ScreenChangedError('추가 제출 처리기 또는 함수 재할당 미검증')
    if any(text.count(token) != count for token, count in TOKEN_COUNTS.items()):
        raise ScreenChangedError('주문서 제출 진입점 개수 변경')
    if script_paths(source) != SCRIPT_PATHS:
        raise ScreenChangedError('주문서 스크립트 목록 변경')


def order_form(source):
    try:
        form = Document(source).form('simple_order')
    except LoginError:
        raise ScreenChangedError('주문서 폼 구조 변경') from None
    if (form.attrs.get('name') != 'forderform' or form.attrs.get('method', '').lower() != 'post' or
            form.attrs.get('action') != 'orderformupdate.php' or
            ' '.join(form.attrs.get('onsubmit', '').split()) != 'return false;'):
        raise ScreenChangedError('주문서 폼 속성 변경')
    return form


def new_address_marker(form):
    """신규 배송지 버튼 하나. 누르면 받는 분 6칸을 비우고 직접 입력한다(처리기 소스는 delivery_handlers로 고정)."""
    buttons = [n for n in form.all() if n.attrs.get('id') == 'ofNewAddress']
    if (len(buttons) != 1 or buttons[0].tag != 'button' or buttons[0].attrs.get('type') != 'button' or
            buttons[0].text() != '신규 배송지'):
        raise ScreenChangedError('신규 배송지 표지 없음')


def default_parts(form):
    """상품 목록(ul#so_item_list) 앞·뒤의 기본 전송값. 일반주문 초기화가 끄는 pen_id·pen_nm은 뺀다."""
    lists = [n for n in form.all('ul') if n.attrs.get('id') == 'so_item_list']
    if len(lists) != 1 or any(isinstance(c, Element) or c.strip() for c in lists[0].children):
        raise ScreenChangedError('주문서 상품 목록 구조 변경')
    order = list(form.all())
    cut = order.index(lists[0])
    nodes = controls(form)
    pen = [(n.attrs.get('id'), n.attrs.get('name')) for n in nodes if n.attrs.get('name') in ('pen_id', 'pen_nm')]
    types = [n for n in nodes if n.attrs.get('name') == 'pen_type']
    if (pen != list(NORMAL_MODE_DISABLED) or len(types) != 1 or types[0].attrs.get('value') != '0' or
            any('disabled' in n.attrs for n in nodes)):
        raise ScreenChangedError('주문 방식·수급자 칸 구조 변경')
    disabled = {n for n in nodes if n.attrs.get('name') in ('pen_id', 'pen_nm')}
    kept = [n for n in nodes if n not in disabled]
    before = serialize_nodes([n for n in kept if order.index(n) < cut])
    after = serialize_nodes([n for n in kept if order.index(n) > cut])
    names = [k for k, _ in before + after]
    if any(name in ROW_FIELDS for name in names) or not set(RECIPIENT_FIELDS) <= set(names):
        raise ScreenChangedError('주문서 기본 필드 구조 변경')
    return before, after


def js_value(value):
    """jQuery .val(field[1] == null ? '' : field[1])의 문자열. 숫자·문자열 외에는 추측하지 않는다."""
    if value is None:
        return ''
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ScreenChangedError('상품 객체 값 형식 변경')
    return str(value)


def js_or_empty(value):
    """obj.x || '' (None·빈 문자열·숫자 0은 빈 값)."""
    if value is None or value == '' or (type(value) is int and value == 0):
        return ''
    return js_value(value)


def delivery_category(obj):
    """get_delivery_ca_id(obj.ca_id, obj.ca_id2, obj.ca_id3)."""
    for key in ('ca_id2', 'ca_id3'):
        value = obj.get(key)
        if value is not None and not isinstance(value, str):
            raise ScreenChangedError('상품 분류 형식 변경')
        if re.match(r'^(70_0|70x0)', value or ''):
            return value
    return js_or_empty(obj.get('ca_id'))


def eroum_option(obj, option_id=''):
    """승인한 옵션 ID 하나만 선택한다. 품절·예약·추가옵션은 보류한다."""
    options = obj.get('options')
    if not isinstance(options, list) or any(not isinstance(o, dict) for o in options):
        raise LoginError('상품 옵션 구조 미확인')
    if not options:
        if option_id:
            raise LoginError('기본 상품의 옵션 불일치')
        return None
    matches = [o for o in options if o.get('io_id') == option_id]
    if not option_id or len(matches) != 1:
        raise LoginError('승인 옵션 ID 미확인 또는 중복')
    selected = matches[0]
    # 추가옵션(io_type 1)·사용 중지 옵션과 두 키가 없는 응답은 기본 상품 분기로 계산할 수 없어 보류한다(12-28).
    if selected.get('io_type') != '0' or selected.get('io_use') != '1':
        raise LoginError('추가옵션·사용 중지 옵션 또는 옵션 형식 미확인')
    # 화면은 io_sold_out '1'이면 [일시품절](예약 가능이면 선택 가능)으로 표시한다. 둘 다 자동 주문하지 않는다.
    if str(selected.get('io_sold_out')) != '0':
        raise LoginError('옵션 품절·예약 또는 구매 가능 상태 미확인')
    for key in ('io_price', 'io_send_cost_type', 'io_send_cost', 'io_send_cost_free'):
        value = selected.get(key)
        if isinstance(value, bool) or not re.fullmatch(r'\d+', str(value)):
            raise LoginError('옵션 가격·배송비 형식 미확인')
    return selected


def strict_int(value, *, empty=None):
    """정수 문자열·정수만. 그 밖의 parseInt 결과는 추측하지 않는다."""
    if value is None or value == '':
        return empty
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str) and re.fullmatch(r'\d{1,15}', value):
        return int(value)
    raise LoginError('상품 수량·가격 조건 형식 미확인')


def quantity_bounds(obj):
    """sd_qty_bounds: 최소(1 이상, 묶음 단위보다 작으면 단위), 최대(설정 없으면 9999), 단위."""
    minimum = strict_int(obj.get('it_buy_min_qty'), empty=0)
    maximum = strict_int(obj.get('it_buy_max_qty'), empty=0)
    increment = strict_int(obj.get('it_buy_inc_qty'), empty=0) or 1
    minimum = max(minimum, 1, increment)
    return minimum, maximum, increment


def eroum_product_fields(obj, *, product_id, quantity=1, memo='', option_id=''):
    """select_item의 일반 상품(io_type 0) 분기와 같은 순서·값의 한 줄. ct_price[]는 금액 계산이 채운다."""
    if not isinstance(obj, dict) or obj.get('it_id') != product_id:
        raise LoginError('승인 상품·기본 옵션 미확인')
    eroum_option(obj, option_id)
    # 화면은 soldout·temp_soldout 줄을 is_stop으로 빼고, 예약 가능 품절은 그대로 담는다. 정상 재고만 자동 주문한다.
    if obj.get('stock_status') != 'normal':
        raise LoginError('품절 또는 구매 가능 상태 미확인')
    if str(obj.get('it_buy_inc_qty')) != '1':
        raise LoginError('증가 수량 1 미확인')
    if not isinstance(quantity, int) or isinstance(quantity, bool) or not 1 <= quantity <= 999:
        raise LoginError('양의 정수 수량 미확인')
    minimum, maximum, _ = quantity_bounds(obj)
    if quantity < minimum or (maximum > 0 and quantity > maximum):
        raise LoginError('최소·최대 구매 수량 범위 밖')
    if obj.get('io_type') not in (None, '', '0', 0):
        raise LoginError('기본 상품 유형 아님')
    required = {'it_id', 'it_price', 'it_buy_min_qty', 'it_buy_max_qty', 'it_buy_inc_qty', 'it_sc_type', 'it_sc_qty',
                'it_sc_minimum', 'it_sc_price', 'it_even_odd', 'it_even_odd_price', 'stock_status'}
    if not required <= obj.keys():
        raise LoginError('상품 객체 필수 속성 누락')
    # JS 금액은 parseInt(it_price[])다. 정수 문자열이 아니면 결과를 추측하지 않는다.
    if isinstance(obj['it_price'], bool) or not re.fullmatch(r'\d+', str(obj['it_price'])):
        raise LoginError('단가 형식 미확인')
    if not isinstance(memo, str) or len(memo) > PROD_MEMO_MAXLENGTH or '\r' in memo or '\n' in memo:
        raise LoginError('상품 요청사항 길이·줄바꿈 확인 필요')
    derived = {'io_type': '0', 'ca_id': js_or_empty(obj.get('ca_id')), 'ca_id2': js_or_empty(obj.get('ca_id2')),
               'ca_id3': js_or_empty(obj.get('ca_id3')), 'ca_id_delivery': delivery_category(obj),
               'cp_price': '', 'ct_price': ''}
    fields = [(key + '[]', derived[key] if key in derived else js_value(obj.get(key))) for key in ROW_KEYS]
    return fields + [('io_id[]', option_id), ('prodMemo[]', memo), ('ct_qty[]', str(quantity))]


def member_level(source):
    match = re.findall(r'var\s+mb_level\s*=\s*(\d+)\s*;', normalized(source))
    if len(match) != 1:
        raise ScreenChangedError('회원 가격 분기 변경')
    return int(match[0])


def line_amount(obj, option, quantity, product_quantity, level):
    """calculate_order_price의 묶음할인: 같은 상품 수량 합으로 단계 단가를 고르고 판매가보다 비싸면 판매가."""
    base = strict_int(obj.get('it_price'))
    extra = strict_int(option.get('io_price')) if option else 0
    if base is None or extra is None:
        raise LoginError('단가 형식 미확인')
    listed = base + extra
    great = strict_int(obj.get('it_sale_percent_great'), empty=0)
    prefix = 'it_sale_percent_great' if level == 4 and great else 'it_sale_percent'
    chosen, unit = 0, None
    for suffix in SALE_SUFFIXES:
        count = strict_int(obj.get('it_sale_cnt' + suffix))
        if count is not None and product_quantity >= count and count > chosen:
            price = strict_int(obj.get(prefix + suffix))
            if not price:
                raise LoginError('묶음할인 단가 형식 미확인')
            chosen, unit = count, price
    sale = (unit + extra) * quantity if unit is not None else listed * quantity
    total = min(sale, listed * quantity)
    return {'listed': listed * quantity, 'total': total, 'bulk': listed * quantity - total, 'unit': listed}


def build_fields(source, rows, objects, recipient):
    """신규 배송지 + 승인 상품 줄을 브라우저 전송 순서대로 만든다. 받는 분 칸만 바꾸고 나머지 기본값은 보존한다."""
    form = order_form(source)
    new_address_marker(form)
    before, after = default_parts(form)
    products = []
    for row in rows:
        m = row['mapping']
        products += eroum_product_fields(objects[m['productId']], product_id=m['productId'], quantity=row['quantity'],
                                         memo=row['recipient']['memo'], option_id=m['optionId'])
    fields = before + products + after
    for name, key in RECIPIENT_FIELDS.items():
        if len(values(fields, name)) != 1:
            raise ScreenChangedError('배송지 필드 구조 변경')
        fields = [(k, recipient[key] if k == name else v) for k, v in fields]
    # 회원 기본 주소의 지번/추가 주소가 섞이지 않게 비운다(12-29 검토 범위). 배송지 저장은 하지 않는다.
    if len(values(fields, 'od_b_addr_jibeon')) != 1:
        raise ScreenChangedError('배송지 필드 구조 변경')
    fields = [(k, '' if k == 'od_b_addr_jibeon' else v) for k, v in fields]
    return fields


def submit_button_problem(source, fields):
    """#ofSubmit 처리기와 form_submit의 일반주문 분기 검사. 통과하지 못하면 사유 문구를 돌려준다."""
    if values(fields, 'pen_type') != ['0'] or values(fields, 'pen_id') or values(fields, 'pen_nm'):
        return '일반주문 분기 아님'
    if not values(fields, 'od_b_hp') or not values(fields, 'od_b_hp')[0].strip():
        return '휴대폰 번호 없음'
    if values(fields, 'mb_order_approve') != ['1']:
        return '주문정지 또는 주문 가능 상태 미확인'
    if values(fields, 'dc_id') != ['']:
        return '계약서 연결 주문'
    if any(len(v) > PROD_MEMO_MAXLENGTH for v in values(fields, 'prodMemo[]')):
        return '상품 요청사항 길이 초과'
    if values(fields, 'stock_status[]') != ['normal'] * len(values(fields, 'it_id[]')):
        return '품절·주문 불가 줄 포함'
    return None
