begin;

-- Nested order writers can reset the regularization setting before packaging
-- is allocated. Restore it only after the authorized writer returns.
do $$
declare
  target regprocedure := 'public.create_pos_order_with_packaging(text,text,text,text,text,numeric,numeric,numeric,text,text,text,text,jsonb,numeric,numeric,text,jsonb,jsonb,boolean,jsonb)'::regprocedure;
  definition text;
  marker text := $marker$  v_order_id := (created_order->>'id')::uuid;$marker$;
  replacement text;
  marker_position integer;
begin
  select pg_get_functiondef(target) into definition;
  replacement := E'  perform set_config(''app.allow_pending_inventory_regularization'', case when p_allow_pending_stock then ''true'' else ''false'' end, true);\n' || marker;

  if strpos(definition, replacement) > 0 then
    return;
  end if;

  marker_position := strpos(definition, marker);
  if marker_position = 0
    or strpos(substr(definition, marker_position + length(marker)), marker) > 0
    or strpos(definition, 'if p_allow_pending_stock then') = 0
    or strpos(definition, 'Solo Gerente o Administrador del sistema puede registrar faltantes pendientes.') = 0
    or strpos(definition, 'pos_allocate_consumption') <= marker_position
  then
    raise exception 'La función de empaques no tiene la estructura esperada; revisar antes de actualizar.';
  end if;

  execute replace(definition, marker, replacement);
end;
$$;

notify pgrst, 'reload schema';
commit;
