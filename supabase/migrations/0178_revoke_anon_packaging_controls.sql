begin;

revoke all on function public.update_pos_order_cashier_controls(uuid, text, text) from public, anon;
grant execute on function public.update_pos_order_cashier_controls(uuid, text, text) to authenticated;

commit;
