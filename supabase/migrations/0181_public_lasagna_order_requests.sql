begin;

-- Keep the existing public checkout unchanged for other products. The new
-- endpoint normalizes the lasagna using the same active POS catalog.
do $$
declare
  definition text;
  name_marker text := 'FUNCTION public.create_public_order_request(';
  branch_marker text := $marker$    elsif item->>'kind' = 'sale_product' then$marker$;
  branch text := $branch$    elsif item->>'kind' = 'temporary_menu' then
      if item->>'id' is distinct from 'LASANA-CARNE' or quantity_value > 99 then
        raise exception 'Lasaña no válida.';
      end if;
      select c.code, c.sale_price_cop, i.name into product
      from public.pos_temporary_menu_catalog c
      join public.menu_family_items i on i.id = c.family_item_id
      where c.code = 'LASANA-CARNE' and c.is_active and i.is_active and c.sale_price_cop > 0
      for share of c, i;
      if not found then raise exception 'La lasaña ya no está disponible.'; end if;
      line_price := product.sale_price_cop;
      normalized_items := normalized_items || jsonb_build_array(jsonb_build_object(
        'kind', 'temporary_menu', 'id', product.code, 'quantity', quantity_value,
        'unit_price_cop', line_price, 'notes', null, 'additions', '[]'::jsonb
      ));
$branch$;
begin
  select pg_get_functiondef('public.create_public_order_request(text,text,text,text,text,text,text,jsonb,uuid)'::regprocedure)
    into definition;
  if strpos(definition, name_marker) = 0 or strpos(definition, branch_marker) = 0
    or strpos(definition, 'quantity_value integer') = 0 then
    raise exception 'La función de pedidos públicos cambió; revisar antes de aplicar.';
  end if;
  definition := replace(definition, name_marker, 'FUNCTION public.create_public_order_request_with_lasagna(');
  definition := replace(definition, branch_marker, branch || branch_marker);
  execute definition;
end;
$$;

revoke all on function public.create_public_order_request_with_lasagna(text,text,text,text,text,text,text,jsonb,uuid) from public, anon;
grant execute on function public.create_public_order_request_with_lasagna(text,text,text,text,text,text,text,jsonb,uuid) to authenticated;
notify pgrst, 'reload schema';
commit;
