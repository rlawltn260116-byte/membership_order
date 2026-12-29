// 공개 주문서에서 학습한 제출 함수만. 네트워크 실행 금지.
  function form_submit(form) {
	  if (typeof form.reportValidity === 'function' && !form.reportValidity()) {
		  return false;
	  }

	  if (typeof form.checkValidity === 'function' && !form.checkValidity()) {
		  return false;
	  }

    var $li = $('#so_item_list li');
    var msg = "";
    $li.each(function() {
      var io_id = $(this).find('select[name="io_id[]"]').val();
      if(io_id != undefined && io_id == ""){
        msg = "옵션이 선택되지 않은 상품이 있습니다.\n옵션을 선택 후 주문을 진행해 주세요.";
      }
    });

    let stock_status = $(form).find('input[name="stock_status[]"]').val();
    if(stock_status != 'normal' && stock_status != "temp_soldout_reserve"){
      msg = "일부 상품이 품절되어 주문할 수 없습니다. 품절 상품을 제외한 후 다시 시도해 주세요.";
    }

    if(msg != ""){
      alert(msg);
      return false;
    }
    if($("#od_b_hp").val() == ""){
      alert("받으시는 분의 휴대폰 번호를 입력해주세요.");
      $("#od_b_hp").focus();
      return false;
    }
    
    var mb_order_approve = $('input[name="mb_order_approve"]').val();
    if (mb_order_approve == 0) {
      alert('주문정지 상태입니다. 관리자에게 문의해 주세요.');
      return false;
    }

    var _item = [];
    var _check = true;
    $("#so_item_list li").each(function(index) {
      if( parseInt( $(this).find("input[name='it_buy_max_qty[]']").val() ) > 1 ) {

        var array_nm = $(this).find("input[name='it_id[]']").val();

        if( ! _item[ array_nm + '_max_qty' ] ) { _item[ array_nm + '_max_qty' ] = parseInt( $(this).find("input[name='it_buy_max_qty[]']").val() ); }
        if( ! _item[ array_nm + '_sum_qty' ] ) { _item[ array_nm + '_sum_qty' ] = 0; }
        if( ! _item[ array_nm + '_item_nm' ] ) { _item[ array_nm + '_item_nm' ] = $(this).find("p.it_name").contents().get(0).nodeValue; }

        _item[ array_nm + '_sum_qty' ] +=  parseInt( $(this).find("input[name='ct_qty[]']").val() );

        if( _item[ array_nm + '_sum_qty' ] > _item[ array_nm + '_max_qty' ] ) {

          var _txt = "";
          _txt += "선택옵션 개수 총합 "+number_format(String( _item[ array_nm + '_max_qty' ] ))+"개 이하로 주문해 주십시오. \n\n";
          _txt += "제품명: " + _item[ array_nm + '_item_nm' ] + " \n";
          _txt += "최대 구매수량: " + _item[ array_nm + '_max_qty' ] + "개 ( " + (_item[ array_nm + '_sum_qty' ]-_item[ array_nm + '_max_qty' ]) + "개 초과 )";
          alert( _txt );

          _check = false;
          return false;
        }

      }
    });
    if( ! _check ) { return false; }

    if(!remote_area_quote.isReady()) {
      var remote_area_message = remote_area_status === 'error'
        ? (remote_area_error || '도서산간비를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.')
        : '도서산간비를 확인하고 있습니다. 잠시 후 다시 주문해 주세요.';
      remote_area_quote.refresh();
      alert(remote_area_message);
      return false;
    }


    if(form_loading)
      return false;

    form_loading = true;

    var pen_type = $('input[name="pen_type"]:checked').val();
    var pen_id = $('#pen_id').val();
    if(pen_type == '1') {
      if(pen_id == '') {
        alert('수급자를 선택해주세요.');
        form_loading = false;
        return false;
      }

      var nowTotalQty_10=cntAllQty('10');
      var nowTotalQty_20=cntAllQty('20');

      if(nowTotalQty_20 > 5 && nowTotalQty_10 > 45) {
        alert("대여 상품은 5개, 판매 상품은 45개까지만 주문 가능합니다.\n수량을 수정 후 주문해 주세요.");
        form_loading = false;
        return false;
      }

      if(nowTotalQty_20 > 5) {
        alert("대여 상품은 총 5개까지만 주문 가능합니다.\n수량을 수정 후 주문해 주세요.");
        form_loading = false;
        return false;
      }

      if(nowTotalQty_10 > 45) {
        alert("판매 상품은 총 45개까지만 주문 가능합니다.\n수량을 수정 후 주문해 주세요.");
        form_loading = false;
        return false;
      }
    }

    var point = parseInt( $('#od_temp_point').val() || 0 );
    if(point > 0 && point < min_point) {
      alert('포인트는 최소 ' + min_point + 'P 이상이어야 사용할 수 있습니다.');
      form_loading = false;
      return false;
    }

    chkOrderMatchEform(form);

    var result = false;

    $.ajax({
      url: 'ajax.simple_order.php',
      async: false,
      method: 'POST',
      cache: false,
      data: $(form).serialize(),
      dataType: 'json',
      success: function() {
        $("#checkUnload").val("1");
        result = true;
      },
      error: function($xhr) {
        form_loading = false;
        var data = $xhr.responseJSON;
        if(data && data.data && data.data.remote_area_requote) {
          remote_area_quote.refresh(true);
        }
        // 응답이 JSON이 아니면(빈 응답·타임아웃 등) responseJSON이 없어 alert에 undefined가 그대로 노출된다
        // status 0 은 응답을 못 받은 경우라 오류코드 대신 연결 상태를 안내한다
        alert((data && data.message) || ($xhr.status > 0
          ? '주문 처리 중 오류가 발생했습니다. (오류코드 ' + $xhr.status + ') 잠시 후 다시 시도해 주세요.'
          : '네트워크 연결이 불안정하여 주문을 완료하지 못했습니다. 연결 상태를 확인 후 다시 시도해 주세요.'));
        console.error('[simple_order] status=' + $xhr.status, $xhr.responseText);
      }
    });

    return result;
  }
  function chkOrderMatchEform(form) {
    var dc_id=$('#dc_id').val();
    if(dc_id != undefined && dc_id!='' ) {
      var chk_res=false;
      $.ajax({
        url: 'ajax.order_eform_match.php',
        async: false,
        method: 'POST',
        cache: false,
        data: {'formdata' : $(form).serialize(), 'dc_id':dc_id, 'mode' : 'dc_id'},
        success: function(res) {
          if(res.data.chk_res===false) chk_res = true;
        }
      });

      if(chk_res) {
        alert('상품 수량 변경 시, 계약서에 입력된 바코드를 확인해 주세요.');
        return false;
      }
    }
  }
  function call_unload(){
    if($("#checkUnload").val() == "0"){
      $.ajax({
        url: 'ajax.simple_order.php',
        //async: false,
        method: 'POST',
        cache: false,
        data: {"clean":"ok"},
        dataType: 'json',
        success: function(data) {

        },
        error: function($xhr) {
          form_loading = false;
          var data = $xhr.responseJSON;
          alert(data && data.message);
        }
      });
    }
  }
