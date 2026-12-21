begin;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.update_pos_order_cashier_controls(uuid,text,text)'::regprocedure
  );
begin
  if position('  order_item_id uuid;' in definition) > 0 then
    if position('select item.id into order_item_id' in definition) = 0
      or position('and consumption.order_item_id = order_item_id' in definition) = 0
      or position('where id = order_item_id;' in definition) = 0 then
      raise exception 'La función de controles de caja no coincide con la versión esperada.';
    end if;
    definition := replace(definition, '  order_item_id uuid;', '  v_order_item_id uuid;');
    definition := replace(definition, 'select item.id into order_item_id', 'select item.id into v_order_item_id');
    definition := replace(definition, 'if order_item_id is not null and p_service_mode is not null then', 'if v_order_item_id is not null and p_service_mode is not null then');
    definition := replace(definition, 'p_order_id, order_item_id, null, ''inventory_item''', 'p_order_id, v_order_item_id, null, ''inventory_item''');
    definition := replace(definition, 'and consumption.order_item_id = order_item_id', 'and consumption.order_item_id = v_order_item_id');
    definition := replace(definition, 'p_order_id, order_item_id, consumption_id, package_plan.inventory_item_id,', 'p_order_id, v_order_item_id, consumption_id, package_plan.inventory_item_id,');
    definition := replace(definition, 'where id = order_item_id;', 'where id = v_order_item_id;');
  elsif position('  v_order_item_id uuid;' in definition) = 0 then
    raise exception 'La función de controles de caja no coincide con la versión esperada.';
  end if;

  if position('  order_item_id uuid;' in definition) > 0
    or position('into order_item_id' in definition) > 0
    or position('consumption.order_item_id = order_item_id' in definition) > 0
    or position('where id = order_item_id;' in definition) > 0 then
    raise exception 'No se pudo eliminar la ambigüedad del identificador de línea del pedido.';
  end if;
  execute definition;
end;
$migration$;

revoke all on function public.update_pos_order_cashier_controls(uuid, text, text) from public, anon;
grant execute on function public.update_pos_order_cashier_controls(uuid, text, text) to authenticated;
notify pgrst, 'reload schema';
commit;
