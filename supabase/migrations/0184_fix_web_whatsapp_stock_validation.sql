begin;

-- The service-only public checkout has no staff auth.uid(). Use the same
-- internal stock check as the public catalog without granting it to clients.
do $$
declare
  definition text;
  guarded_call text := 'public.get_pos_order_stock_shortages(normalized_items)';
begin
  select pg_get_functiondef('public.create_web_whatsapp_order_request(text,text,text,text,text,text,text,jsonb,uuid,uuid,jsonb)'::regprocedure)
    into definition;
  if strpos(definition, guarded_call) = 0 then
    raise exception 'La validación de stock del pedido web cambió; revisar antes de aplicar.';
  end if;
  definition := replace(definition, guarded_call, 'public.get_pos_order_stock_shortages_internal(normalized_items)');
  execute definition;
end;
$$;

notify pgrst, 'reload schema';
commit;
