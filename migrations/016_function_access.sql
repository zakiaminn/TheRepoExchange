-- the browser roles can't run the two trigger functions, or any function or sequence that's added
-- later. triggers go on working: postgres checks who can run a function when its trigger is
-- created, not each time it fires. safe to run more than once.

REVOKE ALL ON FUNCTION public.handle_new_user(), public.keep_pricing_version() FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;

-- postgres lets everyone run a new function, on top of what a schema's defaults say. that can only
-- be changed for every schema at once
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE ALL ON FUNCTIONS FROM PUBLIC;
