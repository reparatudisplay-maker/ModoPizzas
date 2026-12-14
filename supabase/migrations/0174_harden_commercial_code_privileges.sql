begin;

revoke all on table public.inventory_item_commercial_codes, public.inventory_item_commercial_code_audit from public, anon;
grant select, insert, update, delete on public.inventory_item_commercial_codes to authenticated;
grant select on public.inventory_item_commercial_code_audit to authenticated;

revoke all on sequence public.inventory_item_commercial_code_audit_id_seq from public, anon;

revoke all on function public.audit_inventory_item_commercial_code() from public, anon;
revoke all on function public.audit_inventory_item_commercial_code() from authenticated;

revoke all on function public.create_inventory_item_with_commercial_code(text, text, public.stock_unit, text, text, text, uuid) from public, anon;
grant execute on function public.create_inventory_item_with_commercial_code(text, text, public.stock_unit, text, text, text, uuid) to authenticated;

commit;
