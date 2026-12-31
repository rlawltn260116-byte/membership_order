"""12-30 새 이로움 화면을 본뜬 합성 HTML. 실제 회원사·수취인 값은 넣지 않는다.

- 구조(폼 속성, 상품 목록 위치, 신규 배송지 버튼, 받는 분 칸, 필드 순서)는 12-30 실제 화면과 같게 둔다.
- 제출·계산 함수 원문은 넣지 않는다. 원문 해시 검사는 로컬 저장본(.orca-routing/eroum-1230)이 있을 때만
  real_source()로 따로 시험한다(공개 저장소에 업체 화면 원문을 두지 않는다).
"""
import html
import os
from pathlib import Path

# 저장소 밖 로컬 전용 저장본. 없으면 실제 소스 시험은 건너뛴다.
LOCAL = Path(os.environ.get('EROUM_SAVED_SCREEN_DIR') or Path(__file__).resolve().parents[4] / 'eroum-1230')


def real_source(name='simple_order.html'):
    path = LOCAL / name
    return path.read_text(encoding='utf-8') if path.exists() else None


def hidden(name, value='', **attrs):
    extra = ''.join(f' {k.replace("_", "-") if k.startswith("data_") else k}="{html.escape(str(v), quote=True)}"'
                    for k, v in attrs.items())
    return f'<input type="hidden" name="{name}" value="{html.escape(value, quote=True)}"{extra}>'


def order_form(*, onsubmit='return false;', action='orderformupdate.php', new_address=True, items='',
               approve='1', extra_inputs='', pen_disabled=False, checkbox=False):
    head = (hidden('checkUnload', '0', id='checkUnload') + hidden('dc_id', '', id='dc_id') + '<input type="hidden" id="cp_method">' +
            hidden('org_od_price', '0') + hidden('od_price', '0') + hidden('od_settle_case', '월 마감 정산') +
            hidden('remote_area_fee_seen', '') + hidden('od_send_cost', '0', id='od_send_cost') +
            hidden('od_installation_cost', '0', id='od_installation_cost') + hidden('mb_order_approve', approve) +
            hidden('form_mb_id', 'mock-member') + hidden('cp_id[]', '') + hidden('od_cp_id', '') + hidden('od_cp_price', '0') +
            hidden('sc_cp_id', '') + hidden('od_b_addr_jibeon', 'R') +
            '<select name="od_delivery_type" id="od_delivery_type" hidden><option value="delivery1" selected>택배</option></select>' +
            hidden('pen_type', '0', id='pen_type') +
            f'<input type="hidden" name="pen_id" id="pen_id" value=""{" disabled" if pen_disabled else ""}>' +
            '<input type="text" name="pen_nm" id="ofRecipient" value="">')
    button = '<button type="button" id="ofNewAddress">신규 배송지</button>' if new_address else ''
    receiver = (button + '<input type="text" id="ofName" name="od_b_name" value="회원 기본" required>' +
                '<input type="text" name="od_b_tel" value="회원 기본">' +
                '<input type="text" id="ofPhone" name="od_b_hp" value="회원 기본" required>' +
                '<input type="text" id="ofZip" name="od_b_zip" value="00000" required readonly pattern="[0-9]{5}" minlength="5" maxlength="5">' +
                '<input type="text" id="ofAddress" name="od_b_addr1" value="회원 기본" required readonly>' +
                '<input type="text" name="od_b_addr2" value="회원 기본">' +
                '<input type="text" id="ofMemo" name="od_memo" value="" maxlength="40">')
    orderer = ''.join(f'<input type="text" name="{n}" value="mock">' for n in
                      ('od_name', 'od_tel', 'od_hp', 'od_zip', 'od_addr1', 'od_addr2', 'od_addr3', 'od_addr_jibeon', 'od_email'))
    receipt = ('<input type="radio" name="ot_typereceipt" id="typereceipt1" value="0" checked>' +
               ''.join(f'<input type="text" name="{n}" value="">' for n in
                       ('typereceipt_bname', 'typereceipt_boss_name', 'typereceipt_bnum', 'typereceipt_btel', 'ot_location_zip',
                        'ot_location_jibeon', 'ot_location_addr1', 'ot_location_addr2', 'typereceipt_buptae',
                        'typereceipt_bupjong', 'typereceipt_email', 'typereceipt_manager_name')))
    box = '<input type="checkbox" name="save_address" value="1">' if checkbox else ''
    return (f'<form class="sd_cart sd_ofm" id="simple_order" name="forderform" action="{action}" method="post" '
            f'autocomplete="off" onsubmit="{onsubmit}">' + head + f'<ul id="so_item_list">{items}</ul>' + receiver +
            orderer + receipt + extra_inputs + box + '</form>')


def order_page(**kwargs):
    script = kwargs.pop('script', '')
    return ('<html><body><div class="logout"><a>로그아웃</a></div>' + order_form(**kwargs) +
            '<script src="/js/remote_area_quote.js?v=261229-shared-help"></script>' +
            f'<script>var mb_level = 3;{script}</script></body></html>')


def cart_page(*, empty=True, message='장바구니에 담긴 상품이 없습니다.', count='(0/0)', records='0', rows='',
              extra_input='', cart_fields=''):
    cls = 'sd_cart is_empty' if empty else 'sd_cart'
    return (f'<div class="{cls}"><div class="sd_cart_title"><h2>합성 장바구니</h2></div>'
            f'<div class="sd_cart_empty"><p>{message}</p></div>'
            f'<div class="sd_cart_body"><label>전체선택 <span id="sdCount">{count}</span></label>'
            f'<ul class="sd_cart_list">{rows}</ul></div></div>'
            '<form name="frmcartlist" id="sod_bsk_list" method="post" action="https://eroumcare.com/shop/cartupdate.php">'
            + hidden('only_recipient', '') + hidden('url', '') + hidden('records', records) + hidden('act', '') + extra_input +
            f'<div id="sdCartFields">{cart_fields}</div></form>로그아웃')


def product(it_id='PRO2022102700012', **changes):
    value = {k: '0' for k in ('it_sc_type', 'it_sc_qty', 'it_sc_minimum', 'it_sc_price', 'it_even_odd', 'it_even_odd_price')}
    value.update(it_id=it_id, it_name='합성 상품', it_price='10000', it_buy_min_qty='1', it_buy_max_qty='0',
                 it_buy_inc_qty='1', options=[], stock_status='normal', ca_id='10a0', ca_id2='', ca_id3='',
                 it_sale_cnt='0', it_sale_percent='0', it_sale_percent_great='0')
    value.update(changes)
    return value


def option(io_id='회색', **changes):
    value = dict(io_id=io_id, io_type='0', io_use='1', io_sold_out='0', io_price='0',
                 io_send_cost_type='0', io_send_cost='0', io_send_cost_free='0')
    value.update(changes)
    return value


def detail_page(number='2026123000000001', *, name='합성 상품', spec='색상:회색 · 수량 2개', unit='10,000원',
                supply='18,182원', vat='1,818원', total='20,000원', payment='월 마감 정산', items=1, cards=1,
                data_od_id=None):
    item = (f'<div class="sd_od_item" data-ct-id="1" data-od-id="{data_od_id or number}" data-status="준비">'
            f'<img class="thumb"><div class="info"><div><span class="sale">판매</span></div>'
            f'<p class="name">{name}</p><p class="spec">{spec}</p></div><dl class="state"></dl></div>')
    card = ('<article class="sd_od_card"><dl class="amounts">'
            f'<div><dt>단가</dt><dd>{unit}</dd></div><div><dt>공급가액</dt><dd>{supply}</dd></div>'
            f'<div><dt>부가세</dt><dd>{vat}</dd></div><div class="sum"><dt>총금액</dt><dd>{total}</dd></div></dl>'
            + item * items + '</article>')
    return ('로그아웃<div class="sd_cart sd_od"><div class="sd_od_head"><div class="no"><span>주문번호</span>'
            f'<strong>{number}</strong><span class="status_chips">접수</span></div></div>'
            '<div class="sd_od_body"><div class="sd_od_products">' + card * cards + '</div>'
            '<div class="sd_od_side"><dl class="pay_info"><div><dt>결제방식</dt>'
            f'<dd>{payment}</dd></div><div><dt>안내</dt><dd>합성</dd></div></dl></div></div></div>')


def line(name='합성 상품', spec='수량 2개', unit='10,000원', supply='18,182원', vat='1,818원', total='20,000원', *, data_od_id=None):
    return dict(name=name, spec=spec, unit=unit, supply=supply, vat=vat, total=total, data_od_id=data_od_id)


def detail_lines_page(number='2026123000000001', lines=None, *, payment='월 마감 정산', heading=True, outside=False):
    """12-31 실제 여러 상품 주문 상세 골격(값은 합성): 주문번호 하나, 상품마다 article.sd_od_card 하나
    (dl.amounts + div.sd_od_item), 카드들은 div.sd_od_products의 제목 뒤에 나란히 온다."""
    lines = lines if lines is not None else [line()]
    def card(value):
        return ('<article class="sd_od_card"><dl class="amounts">'
                f'<div><dt>단가</dt><dd>{value["unit"]}</dd></div><div><dt>공급가액</dt><dd>{value["supply"]}</dd></div>'
                f'<div><dt>부가세</dt><dd>{value["vat"]}</dd></div><div class="sum"><dt>총금액</dt><dd>{value["total"]}</dd></div></dl>'
                f'<div class="sd_od_item" data-ct-id="1" data-od-id="{value["data_od_id"] or number}" data-status="준비">'
                f'<img class="thumb"><div class="info"><div><span class="sale">판매</span></div>'
                f'<p class="name">{value["name"]}</p><p class="spec">{value["spec"]}</p></div><dl class="state"></dl>'
                '<div class="actions"><button class="barcode">바코드</button></div></div></article>')
    cards = ''.join(card(v) for v in lines)
    extra = card(lines[0]) if outside and lines else ''
    return ('로그아웃<div class="sd_cart sd_od"><div class="sd_od_head"><div class="no"><span>주문번호</span>'
            f'<strong>{number}</strong><span class="status_chips">접수</span></div><dl><div><dt>주문일시</dt><dd>합성</dd></div></dl></div>'
            '<div class="sd_od_body"><div class="sd_od_products">' +
            ('<div class="sd_od_heading"><h3>상품 정보</h3></div>' if heading else '') + cards + '</div>'
            '<div class="sd_od_side"><div class="sd_cart_summary sd_od_summary"><dl><div><dt>총 상품금액</dt><dd>합성</dd></div></dl>'
            '<dl class="pay_info"><div><dt>결제방식</dt>'
            f'<dd>{payment}</dd></div><div><dt>안내</dt><dd>합성</dd></div></dl></div></div>{extra}</div></div>')


def history_page(*numbers, uid='X' * 32):
    return '로그아웃' + ''.join(f'<a href="/shop/orderinquiryview.php?od_id={n}&uid={uid}">상세</a>' for n in numbers)


RECIPIENT = {'name': '합성 수령인', 'phone': '010-0000-0000', 'postcode': '04524', 'address': '서울특별시 중구 세종대로 110',
             'detail': '합성', 'memo': '합성 비고'}


def row(line=1, quantity=2, product_id='PRO2022102700012', option_id='', memo='합성 비고', model='DYJ-03'):
    return {'lineNo': line, 'sourceSheet': '발주', 'quantity': quantity, 'sourceKey': 'mock-source-' + str(line),
            'mapping': {'productId': product_id, 'model': model, 'optionName': option_id.replace('\x1e', ' > '),
                        'optionId': option_id},
            'recipient': dict(RECIPIENT, memo=memo)}


def group(rows=None):
    return {'vendor': 'eroum', 'addressMode': 'new', 'rows': rows or [row()], 'filename': '모의 발주서.xlsx',
            'selectedSheet': '발주', 'sourceWorkbook': {'filename': '모의 발주서.xlsx', 'sheets': [{'name': '발주', 'state': 'visible'}]}}


def ready_fields(rows=None, objects=None, source=None, *, delivery=3300):
    """금액 검증을 마친 모양의 전송 필드(합성). 도서산간비·설치비 0원."""
    import eroum_order_form
    from http_cart import set_one
    rows = rows or [row()]
    objects = objects or {rows[0]['mapping']['productId']: product()}
    recipient = dict(rows[0]['recipient'])
    # prepare_eroum_group와 같은 규칙: 행별 비고가 다르면 배송 메모를 비운다(상품 줄에는 행별 원문).
    if any(r['recipient']['memo'] != recipient['memo'] for r in rows):
        recipient['memo'] = ''
    fields = eroum_order_form.build_fields(source or order_page(), rows, objects, recipient)
    totals = []
    for r in rows:
        obj = objects[r['mapping']['productId']]
        opt = eroum_order_form.eroum_option(obj, r['mapping']['optionId'])
        same = sum(x['quantity'] for x in rows if x['mapping']['productId'] == r['mapping']['productId'])
        totals.append(eroum_order_form.line_amount(obj, opt, r['quantity'], same, 3)['total'])
    it = iter(totals)
    fields = [(k, str(next(it)) if k == 'ct_price[]' else v) for k, v in fields]
    for key, value in (('od_price', sum(totals)), ('org_od_price', sum(totals)), ('od_send_cost', delivery),
                       ('od_installation_cost', 0), ('remote_area_fee_seen', 0)):
        fields = set_one(fields, key, str(value))
    return fields


REMOTE_OK = {'status': True, 'message': '', 'data': {'remote_area_fee': 0, 'region_type': 'normal'}}


def vip_response(count, vips=None):
    vips = vips or [0] * count
    return {'result': 'success', 'data': {'lines': {'r%d' % i: {'vip': v, 'amount': 0} for i, v in enumerate(vips)},
                                          'sum': {'amount': 0, 'bulk': 0, 'vip': sum(vips), 'discount': sum(vips), 'pay': 0}}}


def fake_render(source, fields, *, vendor='eroum', obj=None, quotes=None, remote_source=None):
    """amount_renderer.mjs 이로움 경로와 같은 결과 모양을 Python으로 만든다(합성 화면 시험용)."""
    import eroum_order_form as form
    objects = obj if isinstance(obj, list) else [obj]
    by_id = {o['it_id']: o for o in objects}
    quotes = quotes or {}
    size = len(form.ROW_FIELDS)
    start = [k for k, _ in fields].index('it_id[]')
    count = [k for k, _ in fields].count('it_id[]')
    rows = [dict(fields[start + i * size:start + (i + 1) * size]) for i in range(count)]
    amounts = []
    for r in rows:
        o = by_id[r['it_id[]']]
        opt = form.eroum_option(o, r['io_id[]'])
        same = sum(int(x['ct_qty[]']) for x in rows if x['it_id[]'] == r['it_id[]'])
        amounts.append(form.line_amount(o, opt, int(r['ct_qty[]']), same, 3))
    delivery = quotes.get('./ajax.od_send_cost.php', 0)
    install = quotes.get('./ajax.installation_cost.php', 0)
    remote = quotes.get('./ajax.remote_area_quote.php', REMOTE_OK)['data']['remote_area_fee']
    vip_quote = quotes.get('./ajax.sales_discount.php')
    vips = ([vip_quote['data']['lines']['r%d' % i]['vip'] for i in range(count)]
            if vip_quote and vip_quote.get('result') == 'success' else [0] * count)
    subtotal = sum(a['total'] for a in amounts)
    it = iter(amounts)
    out = [[k, str(next(it)['total']) if k == 'ct_price[]' else v] for k, v in fields]
    for pair in out:
        if pair[0] in ('od_price', 'org_od_price'):
            pair[1] = str(subtotal)
        elif pair[0] == 'od_send_cost':
            pair[1] = str(delivery)
        elif pair[0] == 'od_installation_cost':
            pair[1] = str(install)
        elif pair[0] == 'remote_area_fee_seen':
            pair[1] = str(remote)
    won = lambda n: format(n, ',') + '원'
    minus = lambda n: '-' + won(n) if n else '0원'
    listed = sum(a['listed'] for a in amounts); bulk = sum(a['bulk'] for a in amounts); vip = sum(vips)
    display = {'#ofSum': won(listed), '#ofOff': minus(bulk + vip), '#ofBulk': minus(bulk), '#ofVip': minus(vip),
               '#ofDelivery': won(delivery), '#ofInstall': won(install), '#ofIsland': won(remote),
               '#ofPay': won(max(0, subtotal + delivery + install + remote - vip)), 'remoteStatus': 'ready'}
    ids = [r['it_id[]'] for r in rows]; qty = [int(r['ct_qty[]']) for r in rows]
    requests = [
        {'path': './ajax.od_send_cost.php', 'data': {'it_id': ids, 'qty': qty, 'it_price': [a['unit'] for a in amounts],
            'it_line_price': [a['total'] for a in amounts], 'io_id': [r['io_id[]'] for r in rows],
            'ca_id22': [r['ca_id_delivery[]'] or r['ca_id[]'] for r in rows], 'ca_id_raw': [r['ca_id[]'] for r in rows],
            'ca_id2_raw': [r['ca_id2[]'] for r in rows], 'ca_id3_raw': [r['ca_id3[]'] for r in rows]}},
        {'path': './ajax.installation_cost.php', 'data': {'it_ids': ids, 'ct_qtys': qty}},
        {'path': './ajax.remote_area_quote.php', 'data': {'it_id[]': ids, 'io_id[]': [r['io_id[]'] for r in rows],
            'io_type[]': [r['io_type[]'] for r in rows], 'ct_qty[]': [r['ct_qty[]'] for r in rows],
            'od_b_zip': dict(fields)['od_b_zip'], 'od_b_addr1': dict(fields)['od_b_addr1'], 'od_delivery_type': 'delivery1'}},
        {'path': './ajax.sales_discount.php', 'data': {'lines': {'r%d' % i: {'it_id': ids[i], 'qty': qty[i],
            'amount': a['listed'], 'bulk': a['bulk'], 'orderable': '1', 'selected': '1'} for i, a in enumerate(amounts)}}},
    ]
    return {'fields': out, 'display': display, 'requests': requests, 'level': 3,
            'rows': [{'amount': a['listed'], 'bulk': a['bulk'], 'vip': v, 'sale': ''} for a, v in zip(amounts, vips)]}


class FakeQuotes:
    """verify_eroum이 쓰는 세션 부분만. 요청 경로·필드를 기록한다."""

    def __init__(self, *, delivery=3300, install=0, remote=None, vips=None, remote_source='합성 모듈'):
        self.delivery, self.install, self.remote, self.vips = delivery, install, remote or REMOTE_OK, vips
        self.remote_source = remote_source
        self.calls = []

    def read_remote_script(self, path):
        self.calls.append(('script', path))
        return self.remote_source

    def read_amount(self, path, fields):
        self.calls.append((path, list(fields)))
        if path == '/shop/ajax.od_send_cost.php':
            return self.delivery
        if path == '/shop/ajax.installation_cost.php':
            return self.install
        if path == '/shop/ajax.remote_area_quote.php':
            return self.remote
        if path == '/shop/ajax.sales_discount.php':
            count = len({k.split(']')[0] for k, _ in fields})
            return self.vips if isinstance(self.vips, dict) else vip_response(count, self.vips)
        raise AssertionError('허용 밖 조회')
