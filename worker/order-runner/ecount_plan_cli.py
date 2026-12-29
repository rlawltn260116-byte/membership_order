"""주문서 계획 대조용 도우미(시험 전용). 표준 입력의 JSON {"cases": [{"vendor", "rows"}]}을 계획해 JSON으로 돌려준다.

ecount-order-plan.test.mjs가 JavaScript판(운영 페이지)과 Python판(ecount_order_plan.py)의 결과가 같은지 비교할 때만 쓴다.
네트워크·파일 쓰기가 없고 운영 코드에서 가져다 쓰지 않는다.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ecount_order_plan as P  # noqa: E402


def main():
    data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    out = [P.plan_ecount_orders(case['vendor'], case['rows']) for case in data['cases']]
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))


if __name__ == '__main__':
    main()
