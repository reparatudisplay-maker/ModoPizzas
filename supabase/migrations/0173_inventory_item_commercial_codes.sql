begin;

create table public.inventory_item_commercial_codes (
  id uuid primary key default gen_random_uuid(),
  inventory_item_id uuid not null references public.inventory_items(id) on delete restrict,
  code text not null check (length(btrim(code)) between 1 and 500 and code = btrim(code)),
  symbology text not null default 'unknown' check (symbology in ('unknown', 'qr_code', 'ean_8', 'ean_13', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'data_matrix', 'pdf417')),
  label text,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);

create unique index inventory_item_commercial_codes_code_uq
  on public.inventory_item_commercial_codes (btrim(code));
create index inventory_item_commercial_codes_item_idx
  on public.inventory_item_commercial_codes (inventory_item_id);

create table public.inventory_item_commercial_code_audit (
  id bigint generated always as identity primary key,
  commercial_code_id uuid not null,
  action text not null check (action in ('created', 'updated', 'reassigned', 'deleted')),
  code_snapshot text not null,
  old_inventory_item_id uuid references public.inventory_items(id) on delete set null,
  old_item_name_snapshot text,
  new_inventory_item_id uuid references public.inventory_items(id) on delete set null,
  new_item_name_snapshot text,
  changed_at timestamptz not null default now(),
  changed_by uuid references auth.users(id) on delete set null
);

create or replace function public.audit_inventory_item_commercial_code()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  old_name text;
  new_name text;
begin
  if tg_op <> 'DELETE' then
    if not exists (select 1 from public.inventory_items where id = new.inventory_item_id and is_active) then
      raise exception 'La referencia comercial debe existir y estar activa.';
    end if;
    if auth.uid() is not null then
      if tg_op = 'INSERT' then new.created_by := auth.uid(); end if;
      new.updated_by := auth.uid();
    end if;
  end if;

  if tg_op <> 'INSERT' then
    select name into old_name from public.inventory_items where id = old.inventory_item_id;
  end if;
  if tg_op <> 'DELETE' then
    select name into new_name from public.inventory_items where id = new.inventory_item_id;
  end if;

  if tg_op = 'INSERT' then
    insert into public.inventory_item_commercial_code_audit (
      commercial_code_id, action, code_snapshot, new_inventory_item_id, new_item_name_snapshot, changed_by
    ) values (
      new.id, 'created', new.code, new.inventory_item_id, new_name, coalesce(new.created_by, auth.uid())
    );
    return new;
  elsif tg_op = 'UPDATE' then
    new.updated_at := now();
    insert into public.inventory_item_commercial_code_audit (
      commercial_code_id, action, code_snapshot, old_inventory_item_id, old_item_name_snapshot,
      new_inventory_item_id, new_item_name_snapshot, changed_by
    ) values (
      new.id,
      case when old.inventory_item_id is distinct from new.inventory_item_id then 'reassigned' else 'updated' end,
      new.code,
      old.inventory_item_id, old_name,
      new.inventory_item_id, new_name,
      coalesce(new.updated_by, auth.uid())
    );
    return new;
  else
    insert into public.inventory_item_commercial_code_audit (
      commercial_code_id, action, code_snapshot, old_inventory_item_id, old_item_name_snapshot, changed_by
    ) values (
      old.id, 'deleted', old.code, old.inventory_item_id, old_name, auth.uid()
    );
    return old;
  end if;
end;
$$;

create trigger inventory_item_commercial_codes_audit
  before insert or update or delete on public.inventory_item_commercial_codes
  for each row execute function public.audit_inventory_item_commercial_code();

revoke all on function public.audit_inventory_item_commercial_code() from public, anon;
grant execute on function public.audit_inventory_item_commercial_code() to authenticated;

alter table public.inventory_item_commercial_codes enable row level security;
alter table public.inventory_item_commercial_code_audit enable row level security;

create policy inventory_item_commercial_codes_read on public.inventory_item_commercial_codes
  for select to authenticated
  using (
    public.current_user_has_permission('compras.view')
    or public.current_user_has_permission('compras.create')
    or public.current_user_has_permission('compras.edit')
    or public.current_user_has_permission('productos.view')
  );
create policy inventory_item_commercial_codes_insert on public.inventory_item_commercial_codes
  for insert to authenticated
  with check (
    public.current_user_has_permission('productos.edit')
    or public.current_user_has_permission('compras.create')
    or public.current_user_has_permission('compras.edit')
  );
create policy inventory_item_commercial_codes_update on public.inventory_item_commercial_codes
  for update to authenticated
  using (public.current_user_has_permission('productos.edit'))
  with check (public.current_user_has_permission('productos.edit'));
create policy inventory_item_commercial_codes_delete on public.inventory_item_commercial_codes
  for delete to authenticated
  using (public.current_user_has_permission('productos.edit'));
create policy inventory_item_commercial_code_audit_read on public.inventory_item_commercial_code_audit
  for select to authenticated
  using (public.current_user_has_permission('productos.view') or public.current_user_has_permission('compras.view'));

revoke all on table public.inventory_item_commercial_codes, public.inventory_item_commercial_code_audit from public, anon;
grant select, insert, update, delete on public.inventory_item_commercial_codes to authenticated;
grant select on public.inventory_item_commercial_code_audit to authenticated;
revoke all on sequence public.inventory_item_commercial_code_audit_id_seq from public, anon;

create or replace function public.create_inventory_item_with_commercial_code(
  p_name text,
  p_item_kind text,
  p_unit public.stock_unit,
  p_purchase_mode text,
  p_code text,
  p_symbology text default 'unknown',
  p_brand_id uuid default null
)
returns public.inventory_items
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := upper(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'));
  v_code text := btrim(coalesce(p_code, ''));
  v_item public.inventory_items;
begin
  if not public.current_user_has_permission('productos.create') then
    raise exception 'No tienes permiso para crear productos.' using errcode = '42501';
  end if;
  if v_name = '' then raise exception 'Ingresa el nombre del producto.'; end if;
  if length(v_code) not between 1 and 500 then raise exception 'El código comercial no es válido.'; end if;
  if p_item_kind not in ('ingredient', 'sale_product', 'supply') then raise exception 'Selecciona un tipo de producto válido.'; end if;
  if p_purchase_mode not in ('total_weight', 'packages') then raise exception 'Selecciona una forma de compra válida.'; end if;
  if p_symbology not in ('unknown', 'qr_code', 'ean_8', 'ean_13', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'data_matrix', 'pdf417') then
    raise exception 'El formato del código no es válido.';
  end if;
  if p_brand_id is not null and not exists (select 1 from public.brands where id = p_brand_id and is_active) then
    raise exception 'La marca seleccionada no existe o está inactiva.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory-item-name:' || translate(v_name, 'ÁÉÍÓÚÜÑ', 'AEIOUUN'), 0));
  if exists (
    select 1 from public.inventory_items
    where presentation_quantity is null
      and translate(upper(regexp_replace(btrim(name), '\s+', ' ', 'g')), 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
        = translate(v_name, 'ÁÉÍÓÚÜÑ', 'AEIOUUN')
  ) then raise exception 'Ya existe un producto con ese nombre.'; end if;

  insert into public.inventory_items (
    name, unit, item_kind, purchase_mode, brand_id, is_active, current_quantity, average_cost_cop,
    presentation_quantity, presentation_unit
  ) values (
    v_name, p_unit, p_item_kind, p_purchase_mode, p_brand_id, true, 0, 0, null, null
  ) returning * into v_item;

  insert into public.inventory_item_commercial_codes (inventory_item_id, code, symbology, created_by, updated_by)
  values (v_item.id, v_code, p_symbology, auth.uid(), auth.uid());
  return v_item;
end;
$$;

revoke all on function public.create_inventory_item_with_commercial_code(text, text, public.stock_unit, text, text, text, uuid) from public, anon;
grant execute on function public.create_inventory_item_with_commercial_code(text, text, public.stock_unit, text, text, text, uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
