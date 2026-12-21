-- Enable Row Level Security on ALL tables in the public schema (default-deny: no permissive policies).
-- Prisma connects as the database owner / postgres role which bypasses RLS.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;
END
$$;
