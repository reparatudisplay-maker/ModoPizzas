begin;

alter table public.pos_order_payments
  drop constraint if exists pos_order_payments_amount_cop_check;
alter table public.pos_order_payments
  add constraint pos_order_payments_amount_cop_check check (
    amount_cop >= 0
    or (method = 'cash' and amount_cop < 0 and cash_received_cop = 0
      and cash_change_cop = 0 and cash_session_id is not null and cash_movement_id is not null)
  );

create table public.pos_order_edit_financial_audit (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.pos_orders(id) on delete restrict,
  order_code text not null,
  before_total_cop numeric not null,
  after_total_cop numeric not null,
  adjustment_cop numeric not null,
  adjustment_method text not null check (adjustment_method in ('cash', 'transfer', 'refund_cash')),
  payment_id uuid references public.pos_order_payments(id) on delete restrict,
  cash_movement_id uuid references public.cash_movements(id) on delete restrict,
  previous_order jsonb not null,
  updated_order jsonb not null,
  actor_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint pos_order_edit_financial_audit_nonzero check (adjustment_cop <> 0)
);

create index pos_order_edit_financial_audit_order_idx
  on public.pos_order_edit_financial_audit(order_id, created_at desc);
alter table public.pos_order_edit_financial_audit enable row level security;
create policy "Order staff read paid order edit audit"
  on public.pos_order_edit_financial_audit for select to authenticated
  using (public.current_user_can_access_module('pedidos'));
grant select on public.pos_order_edit_financial_audit to authenticated;
revoke all on public.pos_order_edit_financial_audit from anon;

create table public.pos_order_edit_prepared_line_audit (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.pos_orders(id) on delete restrict,
  order_code text not null,
  original_order_item_id uuid not null,
  item_snapshot jsonb not null,
  kitchen_snapshot jsonb not null,
  kitchen_events_snapshot jsonb not null default '[]'::jsonb,
  consumptions_snapshot jsonb not null default '[]'::jsonb,
  allocations_snapshot jsonb not null default '[]'::jsonb,
  ingredients_reintegrated boolean not null,
  actor_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique(order_id, original_order_item_id, created_at)
);
alter table public.pos_order_edit_prepared_line_audit enable row level security;
create policy "Order staff read prepared line edit audit"
  on public.pos_order_edit_prepared_line_audit for select to authenticated
  using (public.current_user_can_access_module('pedidos'));
grant select on public.pos_order_edit_prepared_line_audit to authenticated;
revoke all on public.pos_order_edit_prepared_line_audit from anon;

create table public.pos_order_edit_temporary_line_audit (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.pos_orders(id) on delete restrict,
  order_code text not null,
  original_order_item_id uuid not null,
  item_snapshot jsonb not null,
  temporary_detail_snapshot jsonb not null,
  actor_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.pos_order_edit_temporary_line_audit enable row level security;
create policy "Order staff read edited temporary line audit"
  on public.pos_order_edit_temporary_line_audit for select to authenticated
  using (public.current_user_can_access_module('pedidos'));
grant select on public.pos_order_edit_temporary_line_audit to authenticated;
revoke all on public.pos_order_edit_temporary_line_audit from anon;

create or replace function app_private.pos_order_item_edit_signature(p_item_id uuid)
returns jsonb
language sql stable security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'item_kind', item.item_kind,
    'pizza_price_config_id', item.pizza_price_config_id,
    'inventory_item_id', item.inventory_item_id,
    'cart_line_key', item.cart_line_key,
    'quantity', item.quantity,
    'product_name_snapshot', item.product_name_snapshot,
    'sku_snapshot', item.sku_snapshot,
    'unit_price_cop', item.unit_price_cop,
    'notes', item.notes,
    'base_used_source_kind', item.base_used_source_kind,
    'base_used_inventory_item_id', item.base_used_inventory_item_id,
    'base_used_preparation_id', item.base_used_preparation_id,
    'base_used_quantity_base', item.base_used_quantity_base,
    'base_used_unit', item.base_used_unit,
    'additions', coalesce((
      select jsonb_agg(jsonb_build_array(addition.addition_id, addition.name_snapshot,
        addition.sku_snapshot, addition.quantity, addition.unit_price_cop, addition.scope)
        order by addition.addition_id, addition.scope)
      from public.pos_order_item_additions addition
      where addition.order_item_id = item.id
    ), '[]'::jsonb),
    'temporary_details', coalesce((
      select to_jsonb(detail) - 'id' - 'order_item_id' - 'created_at' - 'created_by'
      from public.pos_order_temporary_menu_details detail
      where detail.order_item_id = item.id
    ), '{}'::jsonb)
  )
  from public.pos_order_items item where item.id = p_item_id;
$$;

create or replace function app_private.audit_and_retain_prepared_order_consumption(
  p_order_id uuid,
  p_draft_order_id uuid,
  p_reintegrate boolean
)
returns void
language plpgsql security definer
set search_path = public, app_private, pg_temp
as $$
declare
  changed_line record;
  allocation_row record;
  source_stock numeric;
  physical_count_id uuid;
begin
  for changed_line in
    select old_item.id, old_item.order_id, old_item.cart_line_key,
      to_jsonb(old_item) as item_snapshot,
      kitchen.id as kitchen_item_id,
      to_jsonb(kitchen) as kitchen_snapshot,
      coalesce((select jsonb_agg(to_jsonb(event) order by event.created_at, event.id)
        from public.kitchen_order_item_events event where event.kitchen_order_item_id = kitchen.id), '[]'::jsonb) as kitchen_events,
      coalesce((select jsonb_agg(to_jsonb(consumption) order by consumption.created_at, consumption.id)
        from public.pos_order_consumptions consumption where consumption.order_item_id = old_item.id), '[]'::jsonb) as consumptions,
      coalesce((select jsonb_agg(jsonb_build_object('consumption_id', consumption.id, 'allocation', to_jsonb(allocation))
        order by consumption.id, allocation.created_at, allocation.id)
        from public.pos_order_consumptions consumption
        join public.pos_order_consumption_allocations allocation on allocation.consumption_id = consumption.id
        where consumption.order_item_id = old_item.id), '[]'::jsonb) as allocations
    from public.kitchen_order_items kitchen
    join public.pos_order_items old_item on old_item.id = kitchen.order_item_id
    where kitchen.order_id = p_order_id
      and kitchen.status in ('in_preparation', 'prepared')
      and not exists (
        select 1 from public.pos_order_items new_item
        where new_item.order_id = p_draft_order_id
          and new_item.cart_line_key is not distinct from old_item.cart_line_key
          and app_private.pos_order_item_edit_signature(new_item.id)
            = app_private.pos_order_item_edit_signature(old_item.id)
      )
  loop
    insert into public.pos_order_edit_prepared_line_audit (
      order_id, order_code, original_order_item_id, item_snapshot, kitchen_snapshot,
      kitchen_events_snapshot, consumptions_snapshot, allocations_snapshot,
      ingredients_reintegrated, actor_id
    )
    select p_order_id, order_row.code, changed_line.id, changed_line.item_snapshot,
      changed_line.kitchen_snapshot, changed_line.kitchen_events, changed_line.consumptions,
      changed_line.allocations, p_reintegrate, auth.uid()
    from public.pos_orders order_row where order_row.id = p_order_id;

    if not p_reintegrate then
      for allocation_row in
        select consumption.source_kind, consumption.inventory_item_id,
          consumption.source_preparation_id, allocation.base_unit,
          sum(allocation.quantity_base)::numeric as quantity_base,
          sum(allocation.cost_cop)::numeric as cost_cop
        from public.pos_order_consumption_allocations allocation
        join public.pos_order_consumptions consumption on consumption.id = allocation.consumption_id
        where consumption.order_item_id = changed_line.id
        group by consumption.source_kind, consumption.inventory_item_id,
          consumption.source_preparation_id, allocation.base_unit
      loop
        if allocation_row.source_kind = 'inventory_item' then
          select coalesce(sum(public.production_convert_quantity(purchase.quantity, purchase.unit, allocation_row.base_unit, null)), 0)
            - coalesce((select sum(public.production_convert_quantity(pc.quantity_base, pc.base_unit, allocation_row.base_unit, null))
              from public.production_consumption_allocations pc
              where pc.purchase_item_id in (select pi.id from public.purchase_items pi where pi.inventory_item_id = allocation_row.inventory_item_id)), 0)
            - coalesce((select sum(public.production_convert_quantity(pa.quantity_base, pa.base_unit, allocation_row.base_unit, null))
              from public.pos_order_consumption_allocations pa
              join public.pos_order_consumptions pc on pc.id = pa.consumption_id
              join public.pos_orders po on po.id = pc.order_id
              where pc.inventory_item_id = allocation_row.inventory_item_id and po.status <> 'cancelled'), 0)
            + coalesce((select sum(case when c.difference_quantity_base > 0
                  then public.production_convert_quantity(c.difference_quantity_base, c.base_unit, allocation_row.base_unit, null)
                when c.difference_quantity_base < 0
                  then -public.production_convert_quantity(-c.difference_quantity_base, c.base_unit, allocation_row.base_unit, null)
                else 0 end)
              from public.physical_inventory_counts c
              where c.inventory_item_id = allocation_row.inventory_item_id and c.voided_at is null), 0)
          into source_stock
          from public.purchase_items purchase where purchase.inventory_item_id = allocation_row.inventory_item_id;
        else
          select coalesce(sum(public.production_convert_quantity(batch.initial_quantity_base, batch.base_unit, allocation_row.base_unit, null)), 0)
            - coalesce((select sum(public.production_convert_quantity(pc.quantity_base, pc.base_unit, allocation_row.base_unit, null))
              from public.production_consumption_allocations pc
              where pc.production_batch_id in (select b.id from public.production_batches b where b.preparation_id = allocation_row.source_preparation_id)), 0)
            - coalesce((select sum(public.production_convert_quantity(pa.quantity_base, pa.base_unit, allocation_row.base_unit, null))
              from public.pos_order_consumption_allocations pa
              join public.pos_order_consumptions pc on pc.id = pa.consumption_id
              join public.pos_orders po on po.id = pc.order_id
              where pc.source_preparation_id = allocation_row.source_preparation_id and po.status <> 'cancelled'), 0)
            + coalesce((select sum(case when c.difference_quantity_base > 0
                  then public.production_convert_quantity(c.difference_quantity_base, c.base_unit, allocation_row.base_unit, null)
                when c.difference_quantity_base < 0
                  then -public.production_convert_quantity(-c.difference_quantity_base, c.base_unit, allocation_row.base_unit, null)
                else 0 end)
              from public.physical_inventory_counts c
              where c.source_preparation_id = allocation_row.source_preparation_id and c.voided_at is null), 0)
          into source_stock
          from public.production_batches batch where batch.preparation_id = allocation_row.source_preparation_id;
        end if;

        if coalesce(source_stock, 0) + 0.0001 < allocation_row.quantity_base then
          raise exception 'No se puede conservar el consumo preparado sin dejar stock físico negativo.';
        end if;
        insert into public.physical_inventory_counts (
          source_kind, inventory_item_id, source_preparation_id,
          theoretical_quantity_base, physical_quantity_base, difference_quantity_base,
          base_unit, average_cost_cop, adjustment_kind, reason, created_by
        ) values (
          allocation_row.source_kind,
          case when allocation_row.source_kind = 'inventory_item' then allocation_row.inventory_item_id else null end,
          case when allocation_row.source_kind = 'preparation' then allocation_row.source_preparation_id else null end,
          source_stock, greatest(0, source_stock - allocation_row.quantity_base),
          -allocation_row.quantity_base, allocation_row.base_unit,
          coalesce(allocation_row.cost_cop / nullif(allocation_row.quantity_base, 0), 0),
          'waste', 'PEDIDO EDITADO SIN REINTEGRO ' || (select code from public.pos_orders where id = p_order_id), auth.uid()
        ) returning id into physical_count_id;
      end loop;
    end if;

    delete from public.kitchen_order_item_events where kitchen_order_item_id = changed_line.kitchen_item_id;
    delete from public.kitchen_order_items where id = changed_line.kitchen_item_id;
  end loop;

end;
$$;

create or replace function app_private.reconcile_temporary_menu_item_details(
  p_order_id uuid,
  p_draft_order_id uuid
)
returns void
language plpgsql security definer
set search_path = public, app_private, pg_temp
as $$
declare
  old_line record;
  replacement_item_id uuid;
begin
  for old_line in
    select old_item.id, old_item.cart_line_key, to_jsonb(old_item) as item_snapshot,
      to_jsonb(detail) as detail_snapshot,
      app_private.pos_order_item_edit_signature(old_item.id) as item_signature
    from public.pos_order_temporary_menu_details detail
    join public.pos_order_items old_item on old_item.id = detail.order_item_id
    where old_item.order_id = p_order_id
  loop
    select item.id into replacement_item_id
    from public.pos_order_items item
    where item.order_id = p_draft_order_id
      and item.cart_line_key is not distinct from old_line.cart_line_key
      and app_private.pos_order_item_edit_signature(item.id) = old_line.item_signature
    order by item.created_at, item.id
    limit 1;

    if replacement_item_id is not null then
      delete from public.pos_order_temporary_menu_details
      where order_item_id = replacement_item_id;
      update public.pos_order_temporary_menu_details
      set order_item_id = replacement_item_id
      where order_item_id = old_line.id;
    else
      insert into public.pos_order_edit_temporary_line_audit (
        order_id, order_code, original_order_item_id, item_snapshot, temporary_detail_snapshot, actor_id
      )
      select p_order_id, order_row.code, old_line.id, old_line.item_snapshot,
        old_line.detail_snapshot, auth.uid()
      from public.pos_orders order_row where order_row.id = p_order_id;

      delete from public.pos_order_temporary_menu_details where order_item_id = old_line.id;
    end if;
  end loop;
end;
$$;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.replace_pending_pos_order_with_packaging(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb)'::regprocedure
  );
  old_signature text := 'p_packaging_quantities jsonb DEFAULT ''[]''::jsonb)';
  new_signature text := 'p_packaging_quantities jsonb DEFAULT ''[]''::jsonb, p_paid_edit boolean DEFAULT false, p_adjustment_method text DEFAULT null, p_adjustment_cash_received numeric DEFAULT null, p_reintegrate_prepared boolean DEFAULT false)';
  old_validation text := $old$
  if original_order.status not in ('new', 'confirmed', 'ready')
    or original_order.payment_method <> 'pending'
    or original_order.source_channel <> 'direct'
    or original_order.collection_party <> 'business' then
    raise exception 'Solo se pueden editar pedidos directos pendientes de cobro que no fueron cancelados ni despachados.';
  end if;
$old$;
  new_validation text := $new$
  if original_order.status not in ('new', 'confirmed', 'ready')
    or original_order.cashier_dispatch_status = 'delivered'
    or (not p_paid_edit and original_order.payment_method <> 'pending')
    or (p_paid_edit and (original_order.payment_method = 'pending' or original_order.cashier_dispatch_status <> 'pending'))
    or original_order.source_channel <> 'direct'
    or original_order.collection_party <> 'business' then
    raise exception 'Solo se pueden editar pedidos directos no entregados; los pedidos pagados requieren estado P.';
  end if;
  if p_paid_edit and abs(coalesce((select sum(payment.amount_cop) from public.pos_order_payments payment where payment.order_id = original_order.id), 0) - original_order.total_cop) > 0.01 then
    raise exception 'El pago histórico no coincide con el total actual; solicita revisión administrativa antes de editar.';
  end if;
  if not p_paid_edit and (p_adjustment_method is not null or p_adjustment_cash_received is not null) then
    raise exception 'No se permiten ajustes financieros en una edición pendiente de cobro.';
  end if;
$new$;
  old_delete_payments text := '  delete from public.pos_order_payments where order_id = original_order.id;';
  old_move_payments text := '  update public.pos_order_payments set order_id = original_order.id where order_id = draft_order_id;';
  old_update_payment_fields text := $old$
      payment_method = draft_order.payment_method,
$old$;
  old_duplicate_cash_fields text := $old$
      cash_received_cop = draft_order.cash_received_cop,
      cash_change_cop = draft_order.cash_change_cop,
      paid_at = draft_order.paid_at,
      paid_by = draft_order.paid_by,
$old$;
  kitchen_status_anchor text := '  if original_order.status = ''ready'' then';
  kitchen_match_anchor text := '        and item.cart_line_key is not distinct from original_kitchen.cart_line_key';
  kitchen_fallback_anchor text := $fallback$
      if draft_kitchen_item_id is null then
        select item.id into draft_kitchen_item_id
        from public.pos_order_items item
        where item.order_id = draft_order_id and item.item_kind = original_kitchen.item_kind
        order by item.created_at, item.id
        offset original_kitchen.kind_offset limit 1;
      end if;
$fallback$;
  final_status_anchor text := '  final_status := case when original_order.status = ''ready'' then ''ready'' else draft_order.status end;';
  cashier_update_anchor text := '  update public.pos_orders' || E'\n  set kind = draft_order.kind,';
  create_order_anchor text := '  draft_order_id := (created_order ->> ''id'')::uuid;';
  payment_move_anchor text := '  update public.pos_order_payments set order_id = original_order.id where order_id = draft_order_id;';
begin
  if position(old_signature in definition) = 0
    or position(old_validation in definition) = 0
    or position(old_delete_payments in definition) = 0
    or position(old_move_payments in definition) = 0
    or position(old_update_payment_fields in definition) = 0
    or position(old_duplicate_cash_fields in definition) = 0
    or position(kitchen_status_anchor in definition) = 0
    or position(kitchen_match_anchor in definition) = 0
    or position(kitchen_fallback_anchor in definition) = 0
    or position(final_status_anchor in definition) = 0
    or position(cashier_update_anchor in definition) = 0
    or position(create_order_anchor in definition) = 0
    or position(payment_move_anchor in definition) = 0
    or position('  insert into public.pos_order_status_events' in definition) = 0 then
    raise exception 'La función activa de reemplazo de pedidos no coincide con la versión esperada.';
  end if;

  definition := replace(definition,
    'public.replace_pending_pos_order_with_packaging(',
    'public.replace_pos_order_with_paid_pending_dispatch(');
  definition := replace(definition, old_signature, new_signature);
  definition := replace(definition, '  final_status text;',
    '  final_status text;' || E'\n  adjustment_cop numeric := 0;\n  adjustment_payment_id uuid;\n  adjustment_movement_id uuid;\n  adjustment_session_id uuid;\n  effective_payment_method text;');
  definition := replace(definition, old_validation, new_validation);
  definition := replace(definition,
    '  if p_payment_method <> ''pending'' or p_source_channel <> ''direct'' or p_collection_party <> ''business'' then',
    '  if p_payment_method <> ''pending'' or p_source_channel <> ''direct'' or p_collection_party <> ''business'' then');

  definition := replace(definition, old_delete_payments,
    '  perform app_private.reconcile_temporary_menu_item_details(p_original_order_id, draft_order_id);' || E'\n'
    || '  if p_paid_edit then' || E'\n    delete from public.pos_order_payments where order_id = draft_order_id;'
    || E'\n  else\n    delete from public.pos_order_payments where order_id = original_order.id;\n  end if;');
  definition := replace(definition, old_move_payments,
    '  if not p_paid_edit then' || E'\n' || old_move_payments || E'\n  end if;');

  definition := replace(definition, create_order_anchor,
    create_order_anchor || E'\n'
      || '  perform app_private.audit_and_retain_prepared_order_consumption(p_original_order_id, draft_order_id, p_reintegrate_prepared);');

  definition := replace(definition, kitchen_status_anchor,
    '  if exists (select 1 from public.kitchen_order_items where order_id = original_order.id and status in (''in_preparation'', ''prepared'')) then');
  definition := replace(definition,
    '      select kitchen.id, item.item_kind, item.cart_line_key,',
    '      select kitchen.id, item.id as original_item_id, item.item_kind, item.cart_line_key,');
  definition := replace(definition, kitchen_match_anchor,
    '        and item.cart_line_key is not distinct from original_kitchen.cart_line_key' || E'\n'
      || '        and app_private.pos_order_item_edit_signature(item.id) = app_private.pos_order_item_edit_signature(original_kitchen.original_item_id)');

  definition := replace(definition, kitchen_fallback_anchor, '');
  definition := replace(definition,
    '      if draft_kitchen_item_id is null then' || E'\n        raise exception ''No se pudo conservar el historial de cocina de un producto preparado.'';' || E'\n      end if;',
    '      if draft_kitchen_item_id is null then continue; end if;');

  definition := replace(definition, final_status_anchor,
    '  final_status := case when original_order.status = ''ready''' || E'\n'
      || '    and not exists (select 1 from public.kitchen_order_items where order_id = draft_order_id and status <> ''prepared'')' || E'\n'
      || '    then ''ready'' else draft_order.status end;');
  definition := replace(definition, old_update_payment_fields,
    '      payment_method = case when p_paid_edit then effective_payment_method else draft_order.payment_method end,' || E'\n'
    || '      cash_received_cop = case when p_paid_edit then original_order.cash_received_cop else draft_order.cash_received_cop end,' || E'\n'
    || '      cash_change_cop = case when p_paid_edit then original_order.cash_change_cop else draft_order.cash_change_cop end,' || E'\n'
    || '      paid_at = case when p_paid_edit then original_order.paid_at else draft_order.paid_at end,' || E'\n'
    || '      paid_by = case when p_paid_edit then original_order.paid_by else draft_order.paid_by end,' || E'\n');
  definition := replace(definition, old_duplicate_cash_fields, '');

  definition := replace(definition,
    '      platform_service = draft_order.platform_service,',
    '      platform_service = draft_order.platform_service,' || E'\n'
      || '      cashier_service_mode = case when p_paid_edit then case draft_order.kind when ''local'' then ''local'' when ''delivery'' then ''delivery'' else p_pickup_mode end else original_order.cashier_service_mode end,');
  definition := replace(definition, cashier_update_anchor,
    '  perform set_config(''app.cashier_controls_rpc'', ''true'', true);' || E'\n'
      || '  update public.pos_orders' || E'\n  set kind = draft_order.kind,');

  if position(kitchen_status_anchor in definition) > 0
    or position(kitchen_fallback_anchor in definition) > 0
    or position(final_status_anchor in definition) > 0
    or position('perform set_config(''app.cashier_controls_rpc'', ''true'', true);' in definition) = 0 then
    raise exception 'No se aplicaron todos los cambios de integridad de la función de edición.';
  end if;
  if position('app_private.audit_and_retain_prepared_order_consumption(p_original_order_id, draft_order_id, p_reintegrate_prepared)' in definition) = 0
    or position('if p_paid_edit then' in definition) = 0 then
    raise exception 'La función financiera o de inventario quedó incompleta.';
  end if;

  definition := replace(definition,
    '  select * into draft_order from public.pos_orders where id = draft_order_id for update;',
    '  select * into draft_order from public.pos_orders where id = draft_order_id for update;' || E'\n'
    || '  if p_paid_edit then' || E'\n'
    || '    adjustment_cop := round(draft_order.total_cop - original_order.total_cop, 2);' || E'\n'
    || '    if adjustment_cop > 0 then' || E'\n'
    || '      if coalesce(p_adjustment_method, '''') not in (''cash'', ''transfer'') then raise exception ''Selecciona efectivo o transferencia para cobrar la diferencia.''; end if;' || E'\n'
    || '      if p_adjustment_method = ''cash'' then' || E'\n'
    || '        if coalesce(p_adjustment_cash_received, 0) < adjustment_cop then raise exception ''El efectivo recibido no cubre la diferencia.''; end if;' || E'\n'
    || '        select id into adjustment_session_id from public.cash_sessions where status = ''open'' order by opened_at desc limit 1 for update;' || E'\n'
    || '        if adjustment_session_id is null then raise exception ''Abre caja para registrar el cobro de la diferencia en efectivo.''; end if;' || E'\n'
    || '        insert into public.pos_order_payments(order_id, method, amount_cop, cash_received_cop, cash_change_cop, cash_session_id, created_by)' || E'\n'
    || '        values(original_order.id, ''cash'', adjustment_cop, p_adjustment_cash_received, p_adjustment_cash_received - adjustment_cop, adjustment_session_id, auth.uid()) returning id into adjustment_payment_id;' || E'\n'
    || '        insert into public.cash_movements(cash_session_id, movement_kind, direction, source_kind, amount_cop, created_by, reason, order_id, payment_id)' || E'\n'
    || '        values(adjustment_session_id, ''sale_cash'', ''in'', ''pos_order'', adjustment_cop, auth.uid(), ''DIFERENCIA POR EDICIÓN '' || original_order.code, original_order.id, adjustment_payment_id) returning id into adjustment_movement_id;' || E'\n'
    || '        update public.pos_order_payments set cash_movement_id = adjustment_movement_id where id = adjustment_payment_id;' || E'\n'
    || '      else' || E'\n'
    || '        insert into public.pos_order_payments(order_id, method, amount_cop, created_by) values(original_order.id, ''transfer'', adjustment_cop, auth.uid()) returning id into adjustment_payment_id;' || E'\n'
    || '      end if;' || E'\n'
    || '      effective_payment_method := case when original_order.payment_method = p_adjustment_method then original_order.payment_method else ''mixed'' end;' || E'\n'
    || '    elsif adjustment_cop < 0 then' || E'\n'
    || '      if p_adjustment_method is distinct from ''refund_cash'' then raise exception ''La diferencia a favor del cliente se devuelve en efectivo desde caja.''; end if;' || E'\n'
    || '      select id into adjustment_session_id from public.cash_sessions where status = ''open'' order by opened_at desc limit 1 for update;' || E'\n'
    || '      if adjustment_session_id is null then raise exception ''Abre caja para devolver en efectivo la diferencia del pedido.''; end if;' || E'\n'
    || '      insert into public.cash_movements(cash_session_id, movement_kind, direction, source_kind, amount_cop, created_by, reason, order_id)' || E'\n'
    || '      values(adjustment_session_id, ''refund_cash'', ''out'', ''refund'', abs(adjustment_cop), auth.uid(), ''DEVOLUCIÓN POR EDICIÓN '' || original_order.code, original_order.id) returning id into adjustment_movement_id;' || E'\n'
    || '      insert into public.pos_order_payments(order_id, method, amount_cop, cash_received_cop, cash_change_cop, cash_session_id, cash_movement_id, created_by)' || E'\n'
    || '      values(original_order.id, ''cash'', adjustment_cop, 0, 0, adjustment_session_id, adjustment_movement_id, auth.uid()) returning id into adjustment_payment_id;' || E'\n'
    || '      update public.cash_movements set payment_id = adjustment_payment_id where id = adjustment_movement_id;' || E'\n'
    || '      effective_payment_method := original_order.payment_method;' || E'\n'
    || '    else' || E'\n'
    || '      if p_adjustment_method is not null then raise exception ''No se requiere un ajuste de pago para este pedido.''; end if;' || E'\n'
    || '      effective_payment_method := original_order.payment_method;' || E'\n'
    || '    end if;' || E'\n'
    || '    if adjustment_cop <> 0 then' || E'\n'
    || '      insert into public.pos_order_edit_financial_audit(order_id, order_code, before_total_cop, after_total_cop, adjustment_cop, adjustment_method, payment_id, cash_movement_id, previous_order, updated_order, actor_id)' || E'\n'
    || '      values(original_order.id, original_order.code, original_order.total_cop, draft_order.total_cop, adjustment_cop, case when adjustment_cop < 0 then ''refund_cash'' else p_adjustment_method end, adjustment_payment_id, adjustment_movement_id, to_jsonb(original_order), to_jsonb(draft_order), auth.uid());' || E'\n'
    || '    end if;' || E'\n'
    || '  end if;');

  if position('pos_order_edit_financial_audit' in definition) = 0
    or position('''refund_cash'', ''out'', ''refund''' in definition) = 0
    or position('''sale_cash'', ''in'', ''pos_order''' in definition) = 0 then
    raise exception 'No se generaron todos los registros financieros de cobro y devolución.';
  end if;

  execute definition;
end;
$migration$;

revoke all on function public.replace_pos_order_with_paid_pending_dispatch(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb,boolean,text,numeric,boolean) from public;
grant execute on function public.replace_pos_order_with_paid_pending_dispatch(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb,boolean,text,numeric,boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
