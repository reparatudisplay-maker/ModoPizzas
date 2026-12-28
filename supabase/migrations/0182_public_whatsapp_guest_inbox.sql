begin;

-- Guests do not have a profile. Their requests still use the same review queue.
alter table public.public_order_requests alter column customer_id drop not null;
alter table public.public_order_requests add column if not exists combo_snapshots jsonb not null default '[]'::jsonb
  check (jsonb_typeof(combo_snapshots) = 'array');
create unique index if not exists public_order_requests_guest_request_idx
  on public.public_order_requests(client_request_id) where customer_id is null;

-- Reuse the catalog validation and pricing of the authenticated checkout.
-- The copy is callable only by the server's service role, never by browsers.
do $$
declare
  definition text;
  auth_guard text := $g$  if not app_private.public_customer_account() then
    raise exception 'Debes iniciar sesión con una cuenta de cliente.';
  end if;$g$;
  guest_guard text := $g$  if p_channel <> 'whatsapp' or p_client_request_id is null
    or (p_customer_id is not null and not exists (select 1 from public.profiles where id = p_customer_id and account_type = 'client' and coalesce(is_active, true)))
    or jsonb_typeof(p_combo_snapshots) <> 'array'
    or length(coalesce(p_customer_name, '')) > 160 or length(coalesce(p_customer_phone, '')) > 40
    or length(coalesce(p_delivery_address, '')) > 300 or length(coalesce(p_delivery_complement, '')) > 200
    or length(coalesce(p_notes, '')) > 1000
    or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 50 then
    raise exception 'Solicitud de WhatsApp no válida.';
  end if;
  perform pg_advisory_xact_lock(hashtext('public_whatsapp_guest_queue'));
  if (select count(*) from public.public_order_requests where customer_id is null and created_at > now() - interval '5 minutes') >= 60 then
    raise exception 'Demasiadas solicitudes. Intenta nuevamente en unos minutos.';
  end if;$g$;
  branch_marker text := $m$    elsif item->>'kind' = 'sale_product' then$m$;
  lasagna_branch text := $b$    elsif item->>'kind' = 'temporary_menu' then
      if item->>'id' is distinct from 'LASANA-CARNE' or quantity_value > 99 then raise exception 'Lasaña no válida.'; end if;
      select c.code, c.sale_price_cop into product from public.pos_temporary_menu_catalog c
      join public.menu_family_items i on i.id = c.family_item_id
      where c.code = 'LASANA-CARNE' and c.is_active and i.is_active and c.sale_price_cop > 0 for share of c, i;
      if not found then raise exception 'La lasaña ya no está disponible.'; end if;
      line_price := product.sale_price_cop;
      normalized_items := normalized_items || jsonb_build_array(jsonb_build_object(
        'kind', 'temporary_menu', 'id', product.code, 'quantity', quantity_value,
        'unit_price_cop', line_price, 'notes', null, 'additions', '[]'::jsonb
      ));
$b$;
  combo_merge text := $b$    if nullif(item->>'combo_instance_id', '') is not null then
      normalized_items := jsonb_set(normalized_items, array[(jsonb_array_length(normalized_items) - 1)::text],
        (normalized_items->(jsonb_array_length(normalized_items) - 1)) || jsonb_build_object(
          'combo_instance_id', item->'combo_instance_id', 'combo_config_id', item->'combo_config_id',
          'combo_variant_id', item->'combo_variant_id', 'combo_is_primary', item->'combo_is_primary',
          'combo_price_adjustment_cop', item->'combo_price_adjustment_cop', 'line_key', item->'line_key'));
      if coalesce((item->>'combo_is_primary')::boolean, false) then
        subtotal_value := subtotal_value + coalesce((item->>'combo_price_adjustment_cop')::numeric, 0) * quantity_value;
      end if;
    end if;
$b$;
begin
  select pg_get_functiondef('public.create_public_order_request(text,text,text,text,text,text,text,jsonb,uuid)'::regprocedure) into definition;
  if strpos(definition, 'FUNCTION public.create_public_order_request(') = 0 or strpos(definition, auth_guard) = 0
    or strpos(definition, branch_marker) = 0 or strpos(definition, 'auth.uid(), p_client_request_id') = 0
    or strpos(definition, 'where customer_id = auth.uid() and client_request_id') = 0
    or strpos(definition, 'where customer_id = auth.uid() and created_at') = 0
    or strpos(definition, 'p_client_request_id uuid)') = 0
    or strpos(definition, '    line_total := round(line_price * quantity_value, 2);') = 0
    or strpos(definition, 'normalized_items, subtotal_value, subtotal_value') = 0 then
    raise exception 'La función pública cambió; revisar antes de instalar la bandeja.';
  end if;
  definition := replace(definition, 'FUNCTION public.create_public_order_request(', 'FUNCTION public.create_web_whatsapp_order_request(');
  definition := replace(definition, 'p_client_request_id uuid)', 'p_client_request_id uuid, p_customer_id uuid, p_combo_snapshots jsonb)');
  definition := replace(definition, auth_guard, guest_guard);
  definition := replace(definition, 'where customer_id = auth.uid() and client_request_id', 'where customer_id is not distinct from p_customer_id and client_request_id');
  definition := replace(definition, 'where customer_id = auth.uid() and created_at',
    $s$where customer_id is not distinct from p_customer_id and customer_phone = regexp_replace(p_customer_phone, '\D', '', 'g') and created_at$s$);
  definition := replace(definition, 'auth.uid(), p_client_request_id', 'p_customer_id, p_client_request_id');
  definition := replace(definition, 'notes, items, subtotal_cop, total_cop', 'notes, items, subtotal_cop, total_cop, combo_snapshots');
  definition := replace(definition, 'normalized_items, subtotal_value, subtotal_value', 'normalized_items, subtotal_value, subtotal_value, p_combo_snapshots');
  definition := replace(definition, '    line_total := round(line_price * quantity_value, 2);', combo_merge || '    line_total := round(line_price * quantity_value, 2);');
  definition := replace(definition, branch_marker, lasagna_branch || branch_marker);
  execute definition;
end;
$$;

revoke all on function public.create_web_whatsapp_order_request(text,text,text,text,text,text,text,jsonb,uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.create_web_whatsapp_order_request(text,text,text,text,text,text,text,jsonb,uuid,uuid,jsonb) to service_role;

-- Accept under the staff member's identity. The packaging writer also applies
-- the normal stock and kitchen workflow; no payment is collected here.
create or replace function public.accept_public_order_request(p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  request_row public.public_order_requests%rowtype;
  created_order jsonb;
begin
  if not public.current_user_can_access_module('pedidos') then raise exception 'No tienes acceso a pedidos.'; end if;
  select * into request_row from public.public_order_requests where id = p_request_id for update;
  if not found then raise exception 'Solicitud no encontrada.'; end if;
  if request_row.status not in ('pending', 'whatsapp_opened') then raise exception 'La solicitud ya fue revisada.'; end if;
  created_order := public.create_pos_order_with_packaging(
    request_row.kind, 'pickup', request_row.customer_name, request_row.customer_phone,
    'none', 0, 0, 0, 'pending', 'direct', 'business',
    concat_ws(E'\n', nullif(request_row.notes, ''), case when request_row.kind = 'delivery' then
      'Dirección: ' || concat_ws(' · ', request_row.delivery_address, request_row.delivery_complement) end), request_row.items,
    null, null, 'none', '[]'::jsonb, '[]'::jsonb, false, '[]'::jsonb
  );
  if coalesce((created_order->>'total_cop')::numeric, -1) <> request_row.total_cop then
    raise exception 'El precio del catálogo cambió. Revisa la solicitud antes de crear el pedido.';
  end if;
  insert into public.pos_order_combo_snapshots(order_id, combo_config_id, cart_line_key, sku, name, quantity,
    unit_price_cop, normal_price_cop, savings_cop, price_adjustment_cop, choices)
  select (created_order->>'id')::uuid, (s->>'combo_config_id')::uuid, s->>'cart_line_key', s->>'sku', s->>'name',
    (s->>'quantity')::numeric, (s->>'unit_price_cop')::numeric, (s->>'normal_price_cop')::numeric,
    (s->>'savings_cop')::numeric, (s->>'price_adjustment_cop')::numeric, s->'choices'
  from jsonb_array_elements(request_row.combo_snapshots) s;
  update public.public_order_requests set status = 'accepted', accepted_order_id = (created_order->>'id')::uuid,
    reviewed_by = auth.uid(), reviewed_at = now(), updated_at = now() where id = request_row.id;
  return created_order;
end;
$$;
revoke all on function public.accept_public_order_request(uuid) from public, anon;
grant execute on function public.accept_public_order_request(uuid) to authenticated;
notify pgrst, 'reload schema';
commit;
