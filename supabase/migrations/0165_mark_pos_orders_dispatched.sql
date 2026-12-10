begin;

create or replace function public.mark_pos_order_delivered(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
declare
  order_row public.pos_orders%rowtype;
begin
  if not app_private.has_any_role(array['vendedor'::public.app_role, 'mesero'::public.app_role, 'gerente'::public.app_role, 'admin_sistema'::public.app_role]) then
    raise exception 'No tienes permisos para despachar pedidos.';
  end if;

  select * into order_row
  from public.pos_orders
  where id = p_order_id
  for update;

  if not found then raise exception 'Pedido no encontrado.'; end if;
  if order_row.payment_method = 'pending' then raise exception 'Registra el cobro antes de despachar el pedido.'; end if;
  if order_row.status = 'delivered' then
    return jsonb_build_object('id', order_row.id, 'code', order_row.code, 'status', order_row.status);
  end if;
  if order_row.status <> 'ready'
    and not exists (select 1 from public.kitchen_order_items where order_id = p_order_id)
  then raise exception 'Solo se pueden despachar pedidos listos.'; end if;
  if exists (select 1 from public.kitchen_order_items where order_id = p_order_id and status <> 'prepared') then
    raise exception 'El pedido aún tiene productos en preparación.';
  end if;

  update public.pos_orders
  set status = 'delivered', updated_at = now()
  where id = p_order_id;

  insert into public.pos_order_status_events (order_id, from_status, to_status, actor_id, notes)
  values (p_order_id, order_row.status, 'delivered', auth.uid(), 'Pedido despachado desde Cobros del día');

  return jsonb_build_object('id', order_row.id, 'code', order_row.code, 'status', 'delivered');
end;
$$;

revoke all on function public.mark_pos_order_delivered(uuid) from public;
grant execute on function public.mark_pos_order_delivered(uuid) to authenticated;

commit;
