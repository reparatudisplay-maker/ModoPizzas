revoke all on function public.cancel_pos_order_with_stock_decision(uuid, text, boolean) from anon;
revoke all on function public.delete_pos_order_reintegrating_stock(uuid, text) from anon;
revoke all on function public.delete_pos_order_for_testing(uuid, uuid[], text, text) from anon, authenticated;

grant execute on function public.cancel_pos_order_with_stock_decision(uuid, text, boolean) to authenticated;
grant execute on function public.delete_pos_order_reintegrating_stock(uuid, text) to authenticated;

notify pgrst, 'reload schema';
