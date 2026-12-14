begin;

do $migration$
declare
  definition text := pg_get_functiondef(
    'public.replace_pos_order_with_paid_pending_dispatch(uuid,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,text,jsonb,jsonb,boolean,jsonb,boolean,text,numeric,boolean)'::regprocedure
  );
  duplicate_assignments text := $assignments$
      cash_received_cop = draft_order.cash_received_cop,
      cash_change_cop = draft_order.cash_change_cop,
      paid_at = draft_order.paid_at,
      paid_by = draft_order.paid_by,
$assignments$;
begin
  if length(definition) - length(replace(definition, duplicate_assignments, '')) <> length(duplicate_assignments) then
    raise exception 'No se encontró el bloque duplicado esperado en la función de edición de pedidos.';
  end if;

  definition := replace(definition, duplicate_assignments, '');

  if position('cash_received_cop = case when p_paid_edit then original_order.cash_received_cop else draft_order.cash_received_cop end,' in definition) = 0
    or position('cash_change_cop = case when p_paid_edit then original_order.cash_change_cop else draft_order.cash_change_cop end,' in definition) = 0
    or position('paid_at = case when p_paid_edit then original_order.paid_at else draft_order.paid_at end,' in definition) = 0
    or position('paid_by = case when p_paid_edit then original_order.paid_by else draft_order.paid_by end,' in definition) = 0 then
    raise exception 'La función corregida no conserva los campos de pago esperados.';
  end if;

  execute definition;
end;
$migration$;

notify pgrst, 'reload schema';
commit;
