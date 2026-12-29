"""학습한 제출 함수와 실제 주문서 입력 제약을 검사한다. 원문은 저장하지 않는다."""
import hashlib
import re
from http_cart import Document, controls, serialize, values
from http_login_draft import LoginError

# 12-28 저장본의 함수별 정규화 해시. 사이트 코드가 바뀌면 자동 수용하지 않는다.
SOURCE_HASHES = {'form_submit': '49b89ee17349e8b92b71f9a2cb0ea2d8d026c9d016d1a5cdecda8cf60fc9b033', 'chkOrderMatchEform': '3de6a6ac6e2faffed7c39014a703d996e63bbf21184aed37d5676570c19ee56a', 'call_unload': '7bc443aaeb52cf3339ff96e803c0aca31f1062b707acf5e1900662dda3492d0f'}


def function_source(source, name):
    source = source.replace('\r\n', '\n')
    start = re.search(r'(?m)^([ \t]*)function ' + name + r'\([^\n]*\)\s*\{', source)
    if not start:
        raise LoginError('제출 함수 구조 미확인')
    end = re.search(r'(?m)^' + re.escape(start[1]) + r'\}\s*$', source[start.end():])
    if not end:
        raise LoginError('제출 함수 끝 미확인')
    return source[start.start():start.end() + end.end()].strip()


def validate_source(source):
    for name, expected in SOURCE_HASHES.items():
        if len(re.findall(r'\bfunction\s+' + name + r'\s*\(', source)) != 1:
            raise LoginError('제출 함수 중복·누락')
        if hashlib.sha256(function_source(source, name).encode()).hexdigest() != expected:
            raise LoginError('제출 함수 소스 변경')
    if len(SOURCE_HASHES) != 3:
        raise LoginError('제출 함수 기준 없음')


def validate_controls(source, fields):
    form = Document(source).form('simple_order')
    defaults = serialize(form)
    for node in controls(form):
        attrs = node.attrs
        if 'disabled' in attrs or attrs.get('type') in ('submit', 'button'):
            continue
        current = values(fields, attrs['name'])
        if 'required' in attrs and 'readonly' not in attrs and (not current or any(not v.strip() for v in current)):
            raise LoginError('주문서 필수 입력 누락')
        if 'maxlength' in attrs:
            maximum = attrs['maxlength']
            if not maximum.isdigit() or (current != values(defaults, attrs['name']) and
                    any(len(v.encode('utf-16-le')) // 2 > int(maximum) for v in current)):
                raise LoginError('주문서 입력 길이 초과')


def validate_draft(draft):
    source = getattr(draft, 'eroum_source', '')
    form = Document(source).form('simple_order')
    if (form.attrs.get('method', '').lower() != 'post' or
            ' '.join(form.attrs.get('onsubmit', '').split()) != 'return form_submit(this);'):
        raise LoginError('주문서 제출 진입점 변경')
    # 학습한 함수가 그대로 있어도 다른 처리기로 우회하거나 다시 할당하면 멈춘다.
    # DOM의 다른 폼을 보내는 기존 submit() 호출과 구분하고, 추가 콜백 등록은 보수적으로 모두 보류한다.
    patterns = (
        r'\b(?:form_submit|chkOrderMatchEform|call_unload)\s*=(?!=)',
        r'\.(?:on|one|bind|addEventListener)\s*\(\s*[\'"]submit(?:[.\s][^\'"]*)?[\'"]',
        r'\.submit\s*\(\s*(?!\s*\))',
        r'(?:simple_order|forderform)[^;\n]{0,200}\.submit\s*\(',
        r'\.onsubmit\s*=(?!=)',
    )
    if any(re.search(pattern, source) for pattern in patterns):
        raise LoginError('추가 제출 처리기 또는 함수 재할당 미검증')
    validate_source(source)
    validate_controls(source, draft.fields)
    if draft.report.get('address_mode') != 'new':
        raise LoginError('신규 배송지 검증 없음')
    if not isinstance(getattr(draft, 'eroum_product_name', None), str) or not draft.eroum_product_name.strip():
        raise LoginError('상세 대조용 상품명 미확인')
    # 줄바꿈 직렬화 차이는 지원 전까지 보류한다.
    if any('\r' in v or '\n' in v for k, v in draft.fields if k in ('od_memo', 'prodMemo[]')):
        raise LoginError('비고 줄바꿈 직렬화 확인 필요')
