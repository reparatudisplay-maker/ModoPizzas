begin;

create table if not exists public.pos_order_packaging_service_adjustments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.pos_orders(id) on delete set null,
  order_code text not null,
  inventory_item_id uuid not null references public.inventory_items(id) on delete restrict,
  adjustment_kind text not null check (adjustment_kind in ('consumed', 'reintegrated')),
  quantity_base numeric(14,3) not null check (quantity_base > 0),
  unit_cost_cop numeric(14,6) not null default 0 check (unit_cost_cop >= 0),
  previous_service_mode text not null check (previous_service_mode in ('local', 'pickup', 'takeaway', 'delivery')),
  next_service_mode text not null check (next_service_mode in ('local', 'pickup', 'takeaway', 'delivery')),
  consumption_id uuid references public.pos_order_consumptions(id) on delete set null,
  physical_count_id uuid references public.physical_inventory_counts(id) on delete set null,
  actor_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint pos_order_packaging_service_adjustments_reference_check check (
    (adjustment_kind = 'consumed' and consumption_id is not null and physical_count_id is null)
    or (adjustment_kind = 'reintegrated' and physical_count_id is not null and consumption_id is null)
  )
);

create index if not exists pos_order_packaging_service_adjustments_order_idx
  on public.pos_order_packaging_service_adjustments(order_id, created_at);

alter table public.pos_order_packaging_service_adjustments enable row level security;
revoke all on public.pos_order_packaging_service_adjustments from public, anon, authenticated;
drop policy if exists "Read POS packaging service adjustments" on public.pos_order_packaging_service_adjustments;
create policy "Read POS packaging service adjustments" on public.pos_order_packaging_service_adjustments
  for select to authenticated
  using (public.current_user_can_access_module('pedidos') or public.current_user_can_access_module('inventario'));
grant select on public.pos_order_packaging_service_adjustments to authenticated;

create or replace function public.update_pos_order_cashier_controls(
  p_order_id uuid,
  p_service_mode text default null,
  p_dispatch_status text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
declare
  order_row public.pos_orders%rowtype;
  target_mode text;
  next_kind text;
  v_order_item_id uuid;
  package_plan record;
  current_quantity numeric;
  desired_quantity numeric;
  delta_quantity numeric;
  current_stock numeric;
  package_cost numeric;
  unit_cost numeric;
  consumption_id uuid;
  physical_count_id uuid;
  consumption_started_at timestamptz;
begin
  if not app_private.has_any_role(array['vendedor'::public.app_role, 'mesero'::public.app_role, 'gerente'::public.app_role, 'admin_sistema'::public.app_role]) then
    raise exception 'No tienes permisos para actualizar los controles del pedido.';
  end if;
  if p_service_mode is null and p_dispatch_status is null then
    raise exception 'No hay cambios para guardar.';
  end if;
  if p_service_mode is not null and p_service_mode not in ('local', 'pickup', 'takeaway', 'delivery') then
    raise exception 'La modalidad seleccionada no es válida.';
  end if;
  if p_dispatch_status is not null and p_dispatch_status not in ('pending', 'delivered') then
    raise exception 'El estado de entrega no es válido.';
  end if;

  select * into order_row
  from public.pos_orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Pedido no encontrado.'; end if;
  if order_row.status = 'cancelled' then raise exception 'No se puede actualizar un pedido cancelado.'; end if;
  if p_dispatch_status is not null and order_row.payment_method = 'pending' then
    raise exception 'Registra el cobro antes de actualizar el control de entrega.';
  end if;

  target_mode := coalesce(p_service_mode, order_row.cashier_service_mode);
  next_kind := case target_mode
    when 'local' then 'local'
    when 'pickup' then 'pickup'
    when 'takeaway' then 'pickup'
    when 'delivery' then 'delivery'
  end;

  perform set_config('app.cashier_controls_rpc', 'true', true);

  -- Compare the order's recorded packaging with the active rules for its new service mode.
  select item.id into v_order_item_id
  from public.pos_order_items item
  where item.order_id = p_order_id
  order by item.created_at, item.id
  limit 1;

  if v_order_item_id is not null and p_service_mode is not null then
    for package_plan in
      with desired as (
        select rule.packaging_inventory_item_id, sum(rule.quantity_base * item.quantity)::numeric as quantity_base
        from public.pos_order_items item
        join public.pizza_price_configs config on config.id = item.pizza_price_config_id
        join public.pos_packaging_rules rule
          on rule.target_kind = 'pizza_size' and rule.pizza_size_id = config.size_id
        where item.order_id = p_order_id and item.item_kind = 'pizza'
          and rule.service_kind = target_mode and rule.is_active
        group by rule.packaging_inventory_item_id
        union all
        select rule.packaging_inventory_item_id, sum(rule.quantity_base * item.quantity)::numeric
        from public.pos_order_items item
        join public.pos_packaging_rules rule
          on rule.target_kind = 'sale_product' and rule.sale_product_id = item.inventory_item_id
        where item.order_id = p_order_id and item.item_kind = 'sale_product'
          and rule.service_kind = target_mode and rule.is_active
        group by rule.packaging_inventory_item_id
      ), current_packaging as (
        select packaging.packaging_inventory_item_id,
          sum(packaging.quantity_base)
          - coalesce((
            select sum(adjustment.quantity_base)
            from public.pos_order_packaging_service_adjustments adjustment
            where adjustment.order_id = p_order_id
              and adjustment.inventory_item_id = packaging.packaging_inventory_item_id
              and adjustment.adjustment_kind = 'reintegrated'
          ), 0) as quantity_base
        from public.pos_order_packaging_consumptions packaging
        where packaging.order_id = p_order_id
        group by packaging.packaging_inventory_item_id
      )
      select coalesce(current_packaging.packaging_inventory_item_id, desired.packaging_inventory_item_id) as inventory_item_id,
        coalesce(current_packaging.quantity_base, 0) as current_quantity,
        coalesce(desired.quantity_base, 0) as desired_quantity
      from current_packaging
      full join desired using (packaging_inventory_item_id)
    loop
      current_quantity := greatest(0, package_plan.current_quantity);
      desired_quantity := greatest(0, package_plan.desired_quantity);
      delta_quantity := desired_quantity - current_quantity;
      if abs(delta_quantity) < 0.0005 then continue; end if;

      if delta_quantity > 0 then
        consumption_started_at := transaction_timestamp();
        package_cost := public.pos_allocate_consumption(
          p_order_id, v_order_item_id, null, 'inventory_item', package_plan.inventory_item_id,
          delta_quantity, 'unit'::public.stock_unit
        );
        select consumption.id into consumption_id
        from public.pos_order_consumptions consumption
        where consumption.order_id = p_order_id
          and consumption.order_item_id = v_order_item_id
          and consumption.inventory_item_id = package_plan.inventory_item_id
          and consumption.created_at >= consumption_started_at
        order by consumption.created_at desc, consumption.id desc
        limit 1;
        if consumption_id is null then raise exception 'No se pudo trazar el consumo de empaque.'; end if;
        update public.pos_order_consumptions
        set consumption_category = 'packaging'
        where id = consumption_id;
        insert into public.pos_order_packaging_consumptions (
          order_id, order_item_id, consumption_id, packaging_inventory_item_id,
          automatic_quantity_base, quantity_base, unit_cost_cop, cost_cop
        ) values (
          p_order_id, v_order_item_id, consumption_id, package_plan.inventory_item_id,
          delta_quantity, delta_quantity,
          case when delta_quantity = 0 then 0 else package_cost / delta_quantity end,
          package_cost
        );
        insert into public.pos_order_packaging_service_adjustments (
          order_id, order_code, inventory_item_id, adjustment_kind, quantity_base,
          unit_cost_cop, previous_service_mode, next_service_mode, consumption_id, actor_id
        ) values (
          p_order_id, order_row.code, package_plan.inventory_item_id, 'consumed', delta_quantity,
          case when delta_quantity = 0 then 0 else package_cost / delta_quantity end,
          order_row.cashier_service_mode, target_mode, consumption_id, auth.uid()
        );
        update public.pos_order_items
        set line_cost_cop = coalesce(line_cost_cop, 0) + package_cost
        where id = v_order_item_id;
      else
        delta_quantity := abs(delta_quantity);
        select coalesce(sum(lot.available_base), 0)
        into current_stock
        from app_private.inventory_source_lots(
          'inventory_item', package_plan.inventory_item_id, 'unit'::public.stock_unit
        ) lot;
        select coalesce(sum(packaging.cost_cop) / nullif(sum(packaging.quantity_base), 0), 0)
        into unit_cost
        from public.pos_order_packaging_consumptions packaging
        where packaging.order_id = p_order_id
          and packaging.packaging_inventory_item_id = package_plan.inventory_item_id;
        insert into public.physical_inventory_counts (
          source_kind, inventory_item_id, theoretical_quantity_base, physical_quantity_base,
          difference_quantity_base, base_unit, average_cost_cop, adjustment_kind, reason, created_by
        ) values (
          'inventory_item', package_plan.inventory_item_id, current_stock, current_stock + delta_quantity,
          delta_quantity, 'unit'::public.stock_unit, unit_cost, 'adjustment_in',
          concat('REINTEGRO EMPAQUE ', order_row.code, ' · ', order_row.cashier_service_mode, ' → ', target_mode), auth.uid()
        ) returning id into physical_count_id;
        insert into public.pos_order_packaging_service_adjustments (
          order_id, order_code, inventory_item_id, adjustment_kind, quantity_base,
          unit_cost_cop, previous_service_mode, next_service_mode, physical_count_id, actor_id
        ) values (
          p_order_id, order_row.code, package_plan.inventory_item_id, 'reintegrated', delta_quantity,
          unit_cost, order_row.cashier_service_mode, target_mode, physical_count_id, auth.uid()
        );
        update public.pos_order_items
        set line_cost_cop = greatest(0, coalesce(line_cost_cop, 0) - round(unit_cost * delta_quantity, 2))
        where id = v_order_item_id;
      end if;
    end loop;
  end if;

  update public.pos_orders
  set kind = next_kind,
      table_id = case when p_service_mode = 'local' then table_id when p_service_mode is not null then null else table_id end,
      table_name_snapshot = case when p_service_mode = 'local' then table_name_snapshot when p_service_mode is not null then null else table_name_snapshot end,
      cashier_service_mode = coalesce(p_service_mode, cashier_service_mode),
      cashier_dispatch_status = coalesce(p_dispatch_status, cashier_dispatch_status)
  where id = p_order_id;

  return jsonb_build_object('id', p_order_id, 'service_mode', target_mode,
    'dispatch_status', coalesce(p_dispatch_status, order_row.cashier_dispatch_status));
end;
$$;

revoke all on function public.update_pos_order_cashier_controls(uuid, text, text) from public, anon;
grant execute on function public.update_pos_order_cashier_controls(uuid, text, text) to authenticated;
notify pgrst, 'reload schema';

commit;
