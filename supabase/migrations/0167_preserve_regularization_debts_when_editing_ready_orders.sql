-- Preserve existing inventory debt records when a prepared pending order is edited.
-- Matching debts are reattached to the replacement consumption before old items are removed.
begin;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.replace_pending_pos_order_with_packaging(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb)'::regprocedure
  );
  declaration_anchor text := '  draft_kitchen_item_id uuid;';
  consumption_anchor text := '  delete from public.pos_order_payments where order_id = original_order.id;';
  reattach_block text := $block$
  for original_debt in
    select debt.id, debt.consumption_id, debt.source_kind, debt.source_id, debt.quantity_base,
      debt.base_unit, debt.status, consumption.order_item_id, consumption.consumption_category,
      old_item.item_kind, old_item.cart_line_key, old_item.inventory_item_id as item_inventory_id,
      old_item.sku_snapshot
    from public.pos_inventory_regularization_debts debt
    join public.pos_order_consumptions consumption on consumption.id = debt.consumption_id
    join public.pos_order_items old_item on old_item.id = consumption.order_item_id
    where debt.order_id = original_order.id
    order by debt.created_at, debt.id
  loop
    select replacement.id into draft_debt_consumption_id
    from public.pos_order_consumptions replacement
    join public.pos_order_items replacement_item on replacement_item.id = replacement.order_item_id
    where replacement.order_id = draft_order_id
      and replacement.source_kind = original_debt.source_kind
      and coalesce(replacement.inventory_item_id, replacement.source_preparation_id) = original_debt.source_id
      and replacement.quantity_base = original_debt.quantity_base
      and replacement.base_unit = original_debt.base_unit
      and replacement.consumption_category is not distinct from original_debt.consumption_category
      and (
        (original_debt.cart_line_key is not null and replacement_item.cart_line_key = original_debt.cart_line_key)
        or (original_debt.cart_line_key is null
          and replacement_item.item_kind = original_debt.item_kind
          and replacement_item.inventory_item_id is not distinct from original_debt.item_inventory_id
          and replacement_item.sku_snapshot is not distinct from original_debt.sku_snapshot)
      )
    order by replacement.created_at, replacement.id
    limit 1;

    if draft_debt_consumption_id is null then
      raise exception 'No se puede editar el pedido: el faltante pendiente de inventario no coincide con una línea conservada.';
    end if;

    delete from public.pos_inventory_regularization_debts
    where consumption_id = draft_debt_consumption_id;

    update public.pos_inventory_regularization_debts
    set consumption_id = draft_debt_consumption_id,
        order_id = draft_order_id
    where id = original_debt.id;
  end loop;

$block$;
  move_debt_anchor text := '  update public.pos_order_consumptions set order_id = original_order.id where order_id = draft_order_id;';
begin
  if position(declaration_anchor in definition) = 0
    or position(consumption_anchor in definition) = 0
    or position(move_debt_anchor in definition) = 0 then
    raise exception 'La definición activa de reemplazo de pedidos no coincide con la versión esperada.';
  end if;

  definition := replace(definition, declaration_anchor,
    declaration_anchor || E'\n  original_debt record;\n  draft_debt_consumption_id uuid;');
  definition := replace(definition, consumption_anchor, reattach_block || consumption_anchor);
  definition := replace(definition, move_debt_anchor,
    move_debt_anchor || E'\n  update public.pos_inventory_regularization_debts set order_id = original_order.id where order_id = draft_order_id;');
  execute definition;
end;
$migration$;

notify pgrst, 'reload schema';
commit;
