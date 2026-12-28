begin;

-- Enable only the requested commercial presentations in the existing catalog.
update public.menu_family_items i
set is_active = true, updated_at = now()
from public.pos_temporary_menu_catalog c
where c.family_item_id = i.id
  and c.code in ('ALITAS-PERSONAL', 'ALITAS-MEDIANO', 'ALITAS-GRANDE')
  and c.is_active and not i.is_active;

-- Extend only the service-role WhatsApp checkout installed by 0182.
-- Prices and allowed beverage choices come from the active POS catalog.
do $$
declare
  definition text;
  branch_start integer;
  branch_end integer;
  start_marker text := $m$    elsif item->>'kind' = 'temporary_menu' then$m$;
  end_marker text := $m$    elsif item->>'kind' = 'sale_product' then$m$;
  branch text := $b$    elsif item->>'kind' = 'temporary_menu' then
      if quantity_value > 99 or item->>'id' not in ('LASANA-CARNE', 'ALITAS-PERSONAL', 'ALITAS-MEDIANO', 'ALITAS-GRANDE') then
        raise exception 'Producto temporal no válido.';
      end if;
      select c.code, c.sale_price_cop, c.beverage_presentation, c.beverage_choice_required, c.allows_fries_substitution
      into product from public.pos_temporary_menu_catalog c
      join public.menu_family_items i on i.id = c.family_item_id
      where c.code = item->>'id' and c.is_active and i.is_active and c.sale_price_cop > 0
      for share of c, i;
      if not found then raise exception 'El producto ya no está disponible.'; end if;
      if product.beverage_choice_required then
        if item->'temporary_menu'->>'selection_mode' = 'drink' then
          select id into pizza from public.inventory_items
          where id = nullif(item->'temporary_menu'->>'beverage_inventory_item_id', '')::uuid
            and item_kind = 'sale_product' and is_active and sale_is_enabled
            and presentation_unit::text in ('ml', 'l')
            and (case when presentation_unit::text = 'l' then presentation_quantity * 1000 else presentation_quantity end) =
              (case upper(product.beverage_presentation) when '400 ML' then 400 when '1 L' then 1000 when '1,5 L' then 1500 end)
          for share;
          if not found then raise exception 'La gaseosa seleccionada no está disponible.'; end if;
        elsif not (coalesce(item->'temporary_menu'->>'selection_mode', '') = 'fries' and product.allows_fries_substitution) then
          raise exception 'Selecciona la gaseosa o la sustitución por papas.';
        end if;
      end if;
      line_price := product.sale_price_cop;
      normalized_items := normalized_items || jsonb_build_array(jsonb_build_object(
        'kind', 'temporary_menu', 'id', product.code, 'quantity', quantity_value,
        'unit_price_cop', line_price, 'notes', null, 'additions', '[]'::jsonb,
        'line_key', item->'line_key',
        'temporary_menu', case when product.beverage_choice_required then jsonb_build_object(
          'selection_mode', item->'temporary_menu'->>'selection_mode',
          'beverage_inventory_item_id', case when item->'temporary_menu'->>'selection_mode' = 'drink' then item->'temporary_menu'->>'beverage_inventory_item_id' else null end
        ) else null end
      ));
$b$;
begin
  select pg_get_functiondef('public.create_web_whatsapp_order_request(text,text,text,text,text,text,text,jsonb,uuid,uuid,jsonb)'::regprocedure)
    into definition;
  branch_start := strpos(definition, start_marker);
  branch_end := strpos(definition, end_marker);
  if branch_start = 0 or branch_end <= branch_start or strpos(definition, 'Lasaña no válida.') = 0 then
    raise exception 'La función de pedidos web cambió; revisar antes de instalar los combos.';
  end if;
  definition := overlay(definition placing branch from branch_start for branch_end - branch_start);
  execute definition;
end;
$$;

notify pgrst, 'reload schema';
commit;
