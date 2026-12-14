begin;

revoke all on function public.audit_inventory_item_commercial_code() from public, anon, authenticated;

notify pgrst, 'reload schema';
commit;
