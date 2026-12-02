-- Photos come from the signed-in app now, so the Shortcut's upload keys aren't needed (this also kills any made).
drop table if exists public.inbox_keys;
