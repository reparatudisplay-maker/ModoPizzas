begin;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.update_pos_order_cashier_controls(uuid,text,text)'::regprocedure
  );
  conditional_setting text := $old$
  if p_service_mode is not null then
    perform set_config('app.cashier_controls_rpc', 'true', true);
  end if;
$old$;
begin
  if position(conditional_setting in definition) > 0 then
    definition := replace(definition, conditional_setting,
      '  perform set_config(''app.cashier_controls_rpc'', ''true'', true);');
  elsif position('perform set_config(''app.cashier_controls_rpc'', ''true'', true);' in definition) = 0 then
    raise exception 'No se encontró la autorización interna esperada en los controles de caja.';
  end if;
  execute definition;
end;
$migration$;

revoke all on function public.update_pos_order_cashier_controls(uuid, text, text) from public, anon;
grant execute on function public.update_pos_order_cashier_controls(uuid, text, text) to authenticated;
notify pgrst, 'reload schema';

commit;
