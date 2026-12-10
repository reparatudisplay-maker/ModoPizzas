begin;

create or replace function public.create_pos_order_with_mixed_payment(
  p_kind text,
  p_customer_name text,
  p_customer_phone text,
  p_discount_type text,
  p_discount_value numeric,
  p_discount_cop numeric,
  p_delivery_cop numeric,
  p_payment_method text,
  p_source_channel text,
  p_collection_party text,
  p_notes text,
  p_items jsonb,
  p_cash_received_cop numeric,
  p_cash_change_cop numeric,
  p_pickup_mode text,
  p_platform_service text,
  p_line_pricing jsonb,
  p_direct_sales jsonb,
  p_allow_pending_stock boolean,
  p_packaging_quantities jsonb,
  p_mixed_cash_cop numeric,
  p_mixed_transfer_cop numeric,
  p_mixed_cash_received_cop numeric
) returns jsonb
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
declare
  created_order jsonb;
  order_id_value uuid;
  order_row public.pos_orders%rowtype;
  cash_session_id_value uuid;
  cash_payment_id uuid;
  v_cash_movement_id uuid;
  mixed_payment_count integer;
begin
  if not public.current_user_can_access_module('pedidos') then
    raise exception 'No tienes acceso operativo a pedidos.';
  end if;
  if p_payment_method <> 'mixed' then
    raise exception 'El método de pago debe ser mixto.';
  end if;
  if p_source_channel not in ('direct', 'didi') or p_collection_party <> 'business' then
    raise exception 'El pago mixto solo está disponible cuando la tienda recibe el pago.';
  end if;
  if coalesce(p_mixed_cash_cop, 0) <= 0 or coalesce(p_mixed_transfer_cop, 0) <= 0 then
    raise exception 'El pago mixto debe incluir efectivo y transferencia.';
  end if;
  if coalesce(p_mixed_cash_received_cop, 0) < p_mixed_cash_cop then
    raise exception 'El efectivo recibido no cubre la parte en efectivo.';
  end if;

  select session.id into cash_session_id_value
  from public.cash_sessions session
  where session.status = 'open'
  order by session.opened_at desc
  limit 1
  for update;
  if cash_session_id_value is null then
    raise exception 'Abre caja antes de confirmar pagos en efectivo.';
  end if;

  created_order := public.create_pos_order_with_packaging(
    p_kind,
    p_pickup_mode,
    p_customer_name,
    p_customer_phone,
    p_discount_type,
    p_discount_value,
    p_discount_cop,
    p_delivery_cop,
    'mixed',
    p_source_channel,
    p_collection_party,
    p_notes,
    p_items,
    null,
    null,
    p_platform_service,
    p_line_pricing,
    p_direct_sales,
    p_allow_pending_stock,
    p_packaging_quantities
  );

  order_id_value := (created_order ->> 'id')::uuid;
  select * into order_row
  from public.pos_orders
  where id = order_id_value
  for update;
  if not found or order_row.status = 'cancelled' then
    raise exception 'No se pudo confirmar el pedido.';
  end if;
  if round(p_mixed_cash_cop + p_mixed_transfer_cop, 2) <> round(order_row.total_cop, 2) then
    raise exception 'El desglose mixto debe sumar exactamente el total del pedido.';
  end if;

  delete from public.pos_order_payments
  where order_id = order_id_value and method = 'mixed';
  get diagnostics mixed_payment_count = row_count;
  if mixed_payment_count <> 1 then
    raise exception 'No se encontró el registro de pago mixto esperado.';
  end if;

  insert into public.pos_order_payments (
    order_id, method, amount_cop, cash_received_cop, cash_change_cop, cash_session_id, created_by
  ) values (
    order_id_value,
    'cash',
    round(p_mixed_cash_cop, 2),
    round(p_mixed_cash_received_cop, 2),
    round(p_mixed_cash_received_cop - p_mixed_cash_cop, 2),
    cash_session_id_value,
    auth.uid()
  ) returning id into cash_payment_id;

  insert into public.cash_movements (
    cash_session_id, movement_kind, direction, source_kind, amount_cop, created_by, reason, order_id, payment_id
  ) values (
    cash_session_id_value, 'sale_cash', 'in', 'pos_order', round(p_mixed_cash_cop, 2), auth.uid(),
    'VENTA EN EFECTIVO ' || order_row.code, order_id_value, cash_payment_id
  ) returning id into v_cash_movement_id;

  update public.pos_order_payments
  set cash_movement_id = v_cash_movement_id
  where id = cash_payment_id;

  insert into public.pos_order_payments (order_id, method, amount_cop, created_by)
  values (order_id_value, 'transfer', round(p_mixed_transfer_cop, 2), auth.uid());

  update public.pos_orders
  set paid_at = coalesce(paid_at, now()),
      paid_by = coalesce(paid_by, auth.uid()),
      cash_received_cop = null,
      cash_change_cop = null,
      updated_at = now()
  where id = order_id_value;

  return jsonb_set(
    jsonb_set(created_order, '{payments}', jsonb_build_array(
      jsonb_build_object('method', 'cash', 'amount_cop', round(p_mixed_cash_cop, 2), 'cash_received_cop', round(p_mixed_cash_received_cop, 2), 'cash_change_cop', round(p_mixed_cash_received_cop - p_mixed_cash_cop, 2)),
      jsonb_build_object('method', 'transfer', 'amount_cop', round(p_mixed_transfer_cop, 2))
    ), true),
    '{payment_method}',
    to_jsonb('mixed'::text),
    true
  );
end;
$$;

revoke all on function public.create_pos_order_with_mixed_payment(
  text, text, text, text, numeric, numeric, numeric, text, text, text, text, jsonb,
  numeric, numeric, text, text, jsonb, jsonb, boolean, jsonb, numeric, numeric, numeric
) from public;
grant execute on function public.create_pos_order_with_mixed_payment(
  text, text, text, text, numeric, numeric, numeric, text, text, text, text, jsonb,
  numeric, numeric, text, text, jsonb, jsonb, boolean, jsonb, numeric, numeric, numeric
) to authenticated;

notify pgrst, 'reload schema';
commit;
