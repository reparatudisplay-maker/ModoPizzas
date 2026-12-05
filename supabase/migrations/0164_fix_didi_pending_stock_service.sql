begin;

create or replace function public.create_pos_order_with_platform_line_pricing_service_and_pending_stock(
  p_kind text, p_customer_name text, p_customer_phone text, p_discount_type text, p_discount_value numeric, p_discount_cop numeric, p_delivery_cop numeric,
  p_payment_method text, p_source_channel text, p_collection_party text, p_notes text, p_items jsonb,
  p_cash_received_cop numeric, p_cash_change_cop numeric, p_platform_service text, p_line_pricing jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  created_order jsonb;
  created_order_id uuid;
begin
  if p_collection_party <> 'platform' then
    raise exception 'La liquidación detallada requiere recaudo de plataforma.';
  end if;

  created_order := public.create_pos_order_with_platform_line_pricing_and_pending_stock(
    p_kind, p_customer_name, p_customer_phone, p_discount_type, p_discount_value, p_discount_cop, p_delivery_cop,
    p_payment_method, p_source_channel, p_collection_party, p_notes, p_items,
    p_cash_received_cop, p_cash_change_cop, p_line_pricing
  );

  created_order_id := (created_order->>'id')::uuid;
  update public.pos_orders set platform_service = p_platform_service where id = created_order_id;
  update public.platform_receivables set platform_service = p_platform_service where order_id = created_order_id;
  return created_order;
end;
$$;

grant execute on function public.create_pos_order_with_platform_line_pricing_service_and_pending_stock(text, text, text, text, numeric, numeric, numeric, text, text, text, text, jsonb, numeric, numeric, text, jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
