begin;

alter table public.pos_orders
  add column if not exists cashier_service_mode text,
  add column if not exists cashier_dispatch_status text not null default 'pending';

update public.pos_orders
set cashier_service_mode = case kind
  when 'local' then 'local'
  when 'delivery' then 'delivery'
  else 'pickup'
end
where cashier_service_mode is null;

alter table public.pos_orders
  alter column cashier_service_mode set not null,
  alter column cashier_service_mode drop default,
  add constraint pos_orders_cashier_service_mode_check
    check (cashier_service_mode in ('local', 'pickup', 'takeaway', 'delivery')),
  add constraint pos_orders_cashier_dispatch_status_check
    check (cashier_dispatch_status in ('pending', 'delivered'));

create or replace function app_private.set_default_pos_order_cashier_controls()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.cashier_service_mode is null then
    new.cashier_service_mode := case new.kind
      when 'local' then 'local'
      when 'delivery' then 'delivery'
      else 'pickup'
    end;
  end if;
  if new.cashier_dispatch_status is null then
    new.cashier_dispatch_status := 'pending';
  end if;
  return new;
end;
$$;

drop trigger if exists pos_orders_default_cashier_controls on public.pos_orders;
create trigger pos_orders_default_cashier_controls
before insert on public.pos_orders
for each row execute function app_private.set_default_pos_order_cashier_controls();

create table if not exists public.pos_order_cashier_control_events (
  id bigint generated always as identity primary key,
  order_id uuid not null,
  order_code text not null,
  control_kind text not null check (control_kind in ('service_mode', 'dispatch_status')),
  previous_value text not null,
  next_value text not null,
  actor_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists pos_order_cashier_control_events_order_idx
  on public.pos_order_cashier_control_events (order_id, created_at desc);

alter table public.pos_order_cashier_control_events enable row level security;
revoke all on public.pos_order_cashier_control_events from public, anon, authenticated;

create or replace function app_private.audit_pos_order_cashier_controls()
returns trigger
language plpgsql
security definer
set search_path = public, app_private, pg_temp
as $$
begin
  if (new.cashier_service_mode is distinct from old.cashier_service_mode
      or new.cashier_dispatch_status is distinct from old.cashier_dispatch_status) then
    if current_setting('app.cashier_controls_rpc', true) is distinct from 'true' then
      raise exception 'Actualiza modalidad y entrega desde Cobros del día.';
    end if;
    if new.cashier_service_mode is distinct from old.cashier_service_mode then
      insert into public.pos_order_cashier_control_events (order_id, order_code, control_kind, previous_value, next_value, actor_id)
      values (new.id, new.code, 'service_mode', old.cashier_service_mode, new.cashier_service_mode, auth.uid());
    end if;
    if new.cashier_dispatch_status is distinct from old.cashier_dispatch_status then
      insert into public.pos_order_cashier_control_events (order_id, order_code, control_kind, previous_value, next_value, actor_id)
      values (new.id, new.code, 'dispatch_status', old.cashier_dispatch_status, new.cashier_dispatch_status, auth.uid());
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists pos_orders_audit_cashier_controls on public.pos_orders;
create trigger pos_orders_audit_cashier_controls
before update of cashier_service_mode, cashier_dispatch_status on public.pos_orders
for each row execute function app_private.audit_pos_order_cashier_controls();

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
  next_kind text;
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

  next_kind := case p_service_mode
    when 'local' then 'local'
    when 'pickup' then 'pickup'
    when 'takeaway' then 'pickup'
    when 'delivery' then 'delivery'
    else order_row.kind
  end;

  perform set_config('app.cashier_controls_rpc', 'true', true);

  update public.pos_orders
  set kind = next_kind,
      table_id = case when p_service_mode = 'local' then table_id when p_service_mode is not null then null else table_id end,
      table_name_snapshot = case when p_service_mode = 'local' then table_name_snapshot when p_service_mode is not null then null else table_name_snapshot end,
      cashier_service_mode = coalesce(p_service_mode, cashier_service_mode),
      cashier_dispatch_status = coalesce(p_dispatch_status, cashier_dispatch_status)
  where id = p_order_id;

  return jsonb_build_object(
    'id', p_order_id,
    'service_mode', coalesce(p_service_mode, order_row.cashier_service_mode),
    'dispatch_status', coalesce(p_dispatch_status, order_row.cashier_dispatch_status)
  );
end;
$$;

revoke all on function public.update_pos_order_cashier_controls(uuid, text, text) from public;
grant execute on function public.update_pos_order_cashier_controls(uuid, text, text) to authenticated;

commit;
