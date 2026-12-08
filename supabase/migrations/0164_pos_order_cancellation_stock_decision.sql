create table if not exists public.pos_order_cancellation_inventory_decisions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.pos_orders(id) on delete restrict,
  order_code text not null,
  reintegrated boolean not null,
  adjustment_count integer not null default 0 check (adjustment_count >= 0),
  adjustment_ids uuid[] not null default '{}'::uuid[],
  reason text null,
  created_by uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.pos_order_cancellation_inventory_decisions enable row level security;

drop policy if exists "Managers can read order cancellation inventory decisions" on public.pos_order_cancellation_inventory_decisions;
create policy "Managers can read order cancellation inventory decisions"
  on public.pos_order_cancellation_inventory_decisions for select to authenticated
  using (app_private.has_any_role(array['gerente'::public.app_role, 'admin_sistema'::public.app_role]));

create or replace function public.cancel_pos_order_with_stock_decision(
  p_order_id uuid,
  p_reason text,
  p_reintegrate_stock boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
declare
  order_row public.pos_orders%rowtype;
  allocation_row record;
  source_stock numeric;
  physical_count_id uuid;
  adjustment_ids uuid[] := '{}'::uuid[];
  adjustment_count integer := 0;
  cancellation_result jsonb;
  decision_row public.pos_order_cancellation_inventory_decisions%rowtype;
  decision_reason text;
begin
  if auth.uid() is null or not app_private.has_any_role(array['vendedor'::public.app_role, 'mesero'::public.app_role, 'gerente'::public.app_role, 'admin_sistema'::public.app_role]) then
    raise exception 'No tienes permisos para cancelar pedidos.';
  end if;
  if p_order_id is null or p_reintegrate_stock is null then
    raise exception 'Selecciona si deseas reponer el inventario.';
  end if;

  select * into order_row
  from public.pos_orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Pedido no encontrado.'; end if;

  if order_row.status = 'cancelled' then
    select * into decision_row
    from public.pos_order_cancellation_inventory_decisions
    where order_id = p_order_id;
    return jsonb_build_object(
      'id', order_row.id,
      'code', order_row.code,
      'status', order_row.status,
      'already_cancelled', true,
      'reintegrated', decision_row.reintegrated
    );
  end if;
  if order_row.status = 'delivered' then raise exception 'No se puede cancelar un pedido entregado.'; end if;

  decision_reason := concat_ws(' · ', nullif(btrim(coalesce(p_reason, '')), ''),
    case when p_reintegrate_stock then 'INVENTARIO REPUESTO' else 'INVENTARIO NO REPUESTO' end);
  cancellation_result := public.cancel_pos_order(p_order_id, decision_reason);

  if not p_reintegrate_stock then
    for allocation_row in
      select
        consumption.source_kind,
        consumption.inventory_item_id,
        consumption.source_preparation_id,
        allocation.base_unit,
        sum(allocation.quantity_base)::numeric as quantity_base,
        sum(allocation.cost_cop)::numeric as cost_cop
      from public.pos_order_consumption_allocations allocation
      join public.pos_order_consumptions consumption on consumption.id = allocation.consumption_id
      where consumption.order_id = p_order_id
      group by consumption.source_kind, consumption.inventory_item_id, consumption.source_preparation_id, allocation.base_unit
      order by consumption.source_kind, consumption.inventory_item_id nulls last, consumption.source_preparation_id nulls last, allocation.base_unit
    loop
      if allocation_row.source_kind = 'inventory_item' then
        select
          coalesce(sum(public.production_convert_quantity(purchase.quantity, purchase.unit, allocation_row.base_unit, null)), 0)
          - coalesce((
            select sum(public.production_convert_quantity(production_allocation.quantity_base, production_allocation.base_unit, allocation_row.base_unit, null))
            from public.production_consumption_allocations production_allocation
            where production_allocation.purchase_item_id in (
              select purchase_item.id from public.purchase_items purchase_item where purchase_item.inventory_item_id = allocation_row.inventory_item_id
            )
          ), 0)
          - coalesce((
            select sum(public.production_convert_quantity(pos_allocation.quantity_base, pos_allocation.base_unit, allocation_row.base_unit, null))
            from public.pos_order_consumption_allocations pos_allocation
            join public.pos_order_consumptions pos_consumption on pos_consumption.id = pos_allocation.consumption_id
            join public.pos_orders pos_order on pos_order.id = pos_consumption.order_id
            where pos_consumption.inventory_item_id = allocation_row.inventory_item_id
              and pos_order.status <> 'cancelled'
          ), 0)
          + coalesce((
            select sum(case
              when count_row.difference_quantity_base > 0 then public.production_convert_quantity(count_row.difference_quantity_base, count_row.base_unit, allocation_row.base_unit, null)
              when count_row.difference_quantity_base < 0 then -public.production_convert_quantity(-count_row.difference_quantity_base, count_row.base_unit, allocation_row.base_unit, null)
              else 0
            end)
            from public.physical_inventory_counts count_row
            where count_row.inventory_item_id = allocation_row.inventory_item_id and count_row.voided_at is null
          ), 0)
        into source_stock
        from public.purchase_items purchase
        where purchase.inventory_item_id = allocation_row.inventory_item_id;
      else
        select
          coalesce(sum(public.production_convert_quantity(batch.initial_quantity_base, batch.base_unit, allocation_row.base_unit, null)), 0)
          - coalesce((
            select sum(public.production_convert_quantity(production_allocation.quantity_base, production_allocation.base_unit, allocation_row.base_unit, null))
            from public.production_consumption_allocations production_allocation
            where production_allocation.production_batch_id in (
              select production_batch.id from public.production_batches production_batch where production_batch.preparation_id = allocation_row.source_preparation_id
            )
          ), 0)
          - coalesce((
            select sum(public.production_convert_quantity(pos_allocation.quantity_base, pos_allocation.base_unit, allocation_row.base_unit, null))
            from public.pos_order_consumption_allocations pos_allocation
            join public.pos_order_consumptions pos_consumption on pos_consumption.id = pos_allocation.consumption_id
            join public.pos_orders pos_order on pos_order.id = pos_consumption.order_id
            where pos_consumption.source_preparation_id = allocation_row.source_preparation_id
              and pos_order.status <> 'cancelled'
          ), 0)
          + coalesce((
            select sum(case
              when count_row.difference_quantity_base > 0 then public.production_convert_quantity(count_row.difference_quantity_base, count_row.base_unit, allocation_row.base_unit, null)
              when count_row.difference_quantity_base < 0 then -public.production_convert_quantity(-count_row.difference_quantity_base, count_row.base_unit, allocation_row.base_unit, null)
              else 0
            end)
            from public.physical_inventory_counts count_row
            where count_row.source_preparation_id = allocation_row.source_preparation_id and count_row.voided_at is null
          ), 0)
        into source_stock
        from public.production_batches batch
        where batch.preparation_id = allocation_row.source_preparation_id;
      end if;

      if source_stock + 0.0001 < allocation_row.quantity_base then
        raise exception 'No se puede conservar el consumo de % como salida sin dejar stock físico negativo.', order_row.code;
      end if;

      insert into public.physical_inventory_counts (
        source_kind, inventory_item_id, source_preparation_id, theoretical_quantity_base, physical_quantity_base,
        difference_quantity_base, base_unit, average_cost_cop, adjustment_kind, reason, created_by
      ) values (
        allocation_row.source_kind,
        case when allocation_row.source_kind = 'inventory_item' then allocation_row.inventory_item_id else null end,
        case when allocation_row.source_kind = 'preparation' then allocation_row.source_preparation_id else null end,
        source_stock,
        greatest(0, source_stock - allocation_row.quantity_base),
        -allocation_row.quantity_base,
        allocation_row.base_unit,
        coalesce(allocation_row.cost_cop / nullif(allocation_row.quantity_base, 0), 0),
        'waste',
        concat('CANCELACIÓN SIN REINTEGRO ', order_row.code),
        auth.uid()
      ) returning id into physical_count_id;

      adjustment_ids := array_append(adjustment_ids, physical_count_id);
      adjustment_count := adjustment_count + 1;
    end loop;
  end if;

  insert into public.pos_order_cancellation_inventory_decisions (
    order_id, order_code, reintegrated, adjustment_count, adjustment_ids, reason, created_by
  ) values (
    p_order_id, order_row.code, p_reintegrate_stock, adjustment_count, adjustment_ids,
    nullif(btrim(coalesce(p_reason, '')), ''), auth.uid()
  );

  return cancellation_result || jsonb_build_object(
    'already_cancelled', false,
    'reintegrated', p_reintegrate_stock,
    'inventory_adjustment_count', adjustment_count
  );
end;
$$;

revoke all on function public.cancel_pos_order_with_stock_decision(uuid, text, boolean) from public;
grant execute on function public.cancel_pos_order_with_stock_decision(uuid, text, boolean) to authenticated;

create or replace function public.delete_pos_order_reintegrating_stock(
  p_order_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
declare
  order_row public.pos_orders%rowtype;
  allocation_ids uuid[];
begin
  if auth.uid() is null or not app_private.has_any_role(array['gerente'::public.app_role, 'admin_sistema'::public.app_role]) then
    raise exception 'Solo Gerente o Administrador del sistema puede eliminar pedidos de prueba.';
  end if;
  if not coalesce((select test_order_deletion_enabled from public.site_settings where id = true), false) then
    raise exception 'La eliminación de pedidos para pruebas está deshabilitada.';
  end if;
  if p_order_id is null then raise exception 'Pedido no válido.'; end if;

  select * into order_row
  from public.pos_orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Pedido no encontrado o ya eliminado.'; end if;

  select coalesce(array_agg(allocation.id order by allocation.created_at, allocation.id), '{}'::uuid[])
  into allocation_ids
  from public.pos_order_consumption_allocations allocation
  join public.pos_order_consumptions consumption on consumption.id = allocation.consumption_id
  where consumption.order_id = p_order_id;

  return public.delete_pos_order_for_testing(p_order_id, allocation_ids, null, null);
end;
$$;

revoke all on function public.delete_pos_order_for_testing(uuid, uuid[], text, text) from authenticated;
revoke all on function public.delete_pos_order_reintegrating_stock(uuid, text) from public;
grant execute on function public.delete_pos_order_reintegrating_stock(uuid, text) to authenticated;

notify pgrst, 'reload schema';
