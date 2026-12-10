-- Keep an audit snapshot when an edited order removes a line with a pending stock debt.
begin;

create table public.pos_order_edit_inventory_audit (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.pos_orders(id) on delete restrict,
  original_order_item_id uuid not null,
  original_consumption_id uuid not null,
  original_debt_id uuid not null,
  item_snapshot jsonb not null,
  consumption_snapshot jsonb not null,
  allocations_snapshot jsonb not null default '[]'::jsonb,
  debt_snapshot jsonb not null,
  reason text not null,
  changed_by uuid,
  created_at timestamptz not null default now(),
  constraint pos_order_edit_inventory_audit_debt_unique unique (original_debt_id)
);

alter table public.pos_order_edit_inventory_audit enable row level security;
create policy "Order staff read edited inventory debt audit"
  on public.pos_order_edit_inventory_audit for select to authenticated
  using (public.current_user_can_access_module('pedidos'));
grant select on public.pos_order_edit_inventory_audit to authenticated;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.replace_pending_pos_order_with_packaging(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb)'::regprocedure
  );
  old_block text := $old$
    if draft_debt_consumption_id is null then
      raise exception 'No se puede editar el pedido: el faltante pendiente de inventario no coincide con una línea conservada.';
    end if;
$old$;
  new_block text := $new$
    if draft_debt_consumption_id is null then
      if original_debt.status <> 'pending' then
        raise exception 'No se puede editar el pedido: una línea con faltante ya regularizado no puede eliminarse desde este flujo.';
      end if;

      insert into public.pos_order_edit_inventory_audit (
        order_id, original_order_item_id, original_consumption_id, original_debt_id,
        item_snapshot, consumption_snapshot, allocations_snapshot, debt_snapshot,
        reason, changed_by
      )
      select original_order.id, old_item.id, old_consumption.id, old_debt.id,
        to_jsonb(old_item), to_jsonb(old_consumption),
        coalesce((
          select jsonb_agg(to_jsonb(allocation) order by allocation.id)
          from public.pos_order_consumption_allocations allocation
          where allocation.consumption_id = old_consumption.id
        ), '[]'::jsonb),
        to_jsonb(old_debt),
        'Faltante pendiente anulado porque el producto fue retirado del pedido antes del cobro.',
        auth.uid()
      from public.pos_inventory_regularization_debts old_debt
      join public.pos_order_consumptions old_consumption on old_consumption.id = old_debt.consumption_id
      join public.pos_order_items old_item on old_item.id = old_consumption.order_item_id
      where old_debt.id = original_debt.id;

      delete from public.pos_inventory_regularization_debts where id = original_debt.id;
      continue;
    end if;
$new$;
begin
  if position(old_block in definition) = 0 then
    raise exception 'La definición activa no coincide con la versión esperada para auditar faltantes.';
  end if;
  definition := replace(definition, old_block, new_block);
  execute definition;
end;
$migration$;

notify pgrst, 'reload schema';
commit;
