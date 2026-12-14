begin;

alter table public.pos_order_test_deletion_audits
  add column if not exists inventory_regularization_debt_snapshot jsonb not null default '[]'::jsonb;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.delete_pos_order_for_testing(uuid,uuid[],text,text)'::regprocedure
  );
  delete_anchor text := '  delete from public.pos_orders where id = p_order_id;';
  archive_block text := $block$
  update public.pos_order_test_deletion_audits audit
  set inventory_regularization_debt_snapshot = coalesce((
    select jsonb_agg(to_jsonb(debt) order by debt.created_at, debt.id)
    from public.pos_inventory_regularization_debts debt
    where debt.order_id = p_order_id
  ), '[]'::jsonb)
  where audit.id = audit_id;

  delete from public.pos_inventory_regularization_debts where order_id = p_order_id;
$block$;
begin
  if position(delete_anchor in definition) = 0 then
    raise exception 'La definición activa de eliminación de pedidos no coincide con la versión esperada.';
  end if;

  definition := replace(definition, delete_anchor, archive_block || delete_anchor);
  execute definition;
end;
$migration$;

notify pgrst, 'reload schema';
commit;
