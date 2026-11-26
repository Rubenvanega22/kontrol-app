-- 2026-11-26 — Rutina diaria.
--   1. rutinas: lo que el usuario programa. Borrar es marcar (borrada), para conservar el
--      historial.
--   2. rutina_dias: una fila por rutina y día en que tocaba. Es la verdad del calendario, la
--      racha y el resumen: cambiar o borrar una rutina no altera los días pasados.
--      Un día pasado sin "hecha" cuenta como no hecho (no hace falta un cierre de medianoche).
--   3. Las reglas viven aquí, con la fecha de Colombia: las usan la app, el bot y el cron.
--   4. Desde la app solo se marca hoy y hasta 2 días atrás (lo hace cumplir RLS).
--   5. novedades.pantalla admite 'rutina'.
-- Aplicar ANTES de desplegar. La novedad va en 20261126_novedad_rutinas.sql (después).

BEGIN;

CREATE OR REPLACE FUNCTION public.rutina_hoy() RETURNS date
LANGUAGE sql STABLE SET search_path = ''
AS $$ SELECT (now() AT TIME ZONE 'America/Bogota')::date $$;

CREATE TABLE IF NOT EXISTS public.rutinas (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  nombre       text NOT NULL CHECK (char_length(btrim(nombre)) BETWEEN 1 AND 60),
  icono        text NOT NULL DEFAULT 'estrella' CHECK (icono ~ '^[a-z]{2,20}$'),
  hora         time NOT NULL,
  hora_aviso   time NOT NULL,
  repeticion   text NOT NULL DEFAULT 'diaria' CHECK (repeticion IN ('diaria','lv','dias','cada')),
  dias         smallint[] NOT NULL DEFAULT '{}' CHECK (dias <@ ARRAY[0,1,2,3,4,5,6]::smallint[]), -- 0 = domingo
  cada         smallint NOT NULL DEFAULT 2 CHECK (cada BETWEEN 2 AND 60),
  fecha_inicio date NOT NULL DEFAULT public.rutina_hoy(),
  base         date,                                    -- desde qué día cuenta "cada N días"
  nota         text CHECK (char_length(nota) <= 200),
  pausada      boolean NOT NULL DEFAULT false,
  borrada      boolean NOT NULL DEFAULT false,
  aviso_desde  timestamptz NOT NULL DEFAULT now(),      -- no sale un aviso de una hora anterior a esto
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (repeticion <> 'dias' OR cardinality(dias) > 0)
);
CREATE INDEX IF NOT EXISTS rutinas_user_idx ON public.rutinas (user_id);

CREATE TABLE IF NOT EXISTS public.rutina_dias (
  rutina_id    bigint NOT NULL REFERENCES public.rutinas(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  fecha        date NOT NULL,
  estado       text CHECK (estado IN ('hecha','no','luego')),
  marcado_at   timestamptz,
  avisado_hora time,          -- hora de aviso que ya salió ese día
  avisado_at   timestamptz,   -- último aviso enviado
  preguntar_at timestamptz,   -- "más tarde": cuándo volver a preguntar
  resumen_at   timestamptz,   -- entró en el mensaje de las 8 pm
  PRIMARY KEY (rutina_id, fecha)
);
CREATE INDEX IF NOT EXISTS rutina_dias_user_fecha_idx ON public.rutina_dias (user_id, fecha);
CREATE INDEX IF NOT EXISTS rutina_dias_fecha_idx ON public.rutina_dias (fecha);

-- ¿La rutina toca ese día?
CREATE OR REPLACE FUNCTION public.rutina_toca(r public.rutinas, f date) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT NOT r.borrada AND NOT r.pausada AND f >= r.fecha_inicio AND CASE r.repeticion
    WHEN 'diaria' THEN true
    WHEN 'lv'     THEN extract(isodow FROM f) < 6
    WHEN 'dias'   THEN extract(dow FROM f)::smallint = ANY (r.dias)
    ELSE (f - coalesce(r.base, r.fecha_inicio)) % r.cada = 0
  END
$$;

-- Crea las filas de hoy que falten. Con sesión solo ve (RLS) las del usuario; el cron, todas.
CREATE OR REPLACE FUNCTION public.rutinas_preparar_hoy() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  hoy date := public.rutina_hoy();
  n integer;
BEGIN
  INSERT INTO public.rutina_dias (rutina_id, user_id, fecha)
  SELECT r.id, r.user_id, hoy FROM public.rutinas r WHERE public.rutina_toca(r, hoy)
  ON CONFLICT (rutina_id, fecha) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Días seguidos cumpliendo todo. Un día sin rutinas no suma ni corta; hoy solo suma si ya
-- está completo.
CREATE OR REPLACE FUNCTION public.rutina_racha(p_user uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  WITH d AS (
    SELECT fecha, bool_and(estado IS NOT DISTINCT FROM 'hecha') AS completo
    FROM public.rutina_dias
    WHERE user_id = p_user AND fecha <= public.rutina_hoy()
    GROUP BY fecha
  ), corte AS (
    SELECT max(fecha) AS fecha FROM d WHERE fecha < public.rutina_hoy() AND NOT completo
  )
  SELECT count(*)::integer FROM d, corte
  WHERE d.completo AND (corte.fecha IS NULL OR d.fecha > corte.fecha)
$$;

CREATE OR REPLACE FUNCTION public.rutinas_antes() RETURNS trigger
LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.base := NEW.fecha_inicio;
    NEW.aviso_desde := now();
    RETURN NEW;
  END IF;
  NEW.user_id := OLD.user_id;
  IF NEW.fecha_inicio IS DISTINCT FROM OLD.fecha_inicio THEN
    NEW.base := NEW.fecha_inicio;
  ELSIF NEW.repeticion IS DISTINCT FROM OLD.repeticion OR NEW.cada IS DISTINCT FROM OLD.cada THEN
    NEW.base := greatest(public.rutina_hoy(), NEW.fecha_inicio);
  ELSE
    NEW.base := OLD.base;
  END IF;
  IF (NEW.hora_aviso, NEW.repeticion, NEW.dias, NEW.cada, NEW.fecha_inicio, NEW.pausada, NEW.borrada)
     IS DISTINCT FROM
     (OLD.hora_aviso, OLD.repeticion, OLD.dias, OLD.cada, OLD.fecha_inicio, OLD.pausada, OLD.borrada) THEN
    NEW.aviso_desde := now();
  ELSE
    NEW.aviso_desde := OLD.aviso_desde;
  END IF;
  RETURN NEW;
END $$;

-- Deja la fila de HOY de acuerdo con la rutina. Los días anteriores no se tocan. Al pausar o
-- cambiar la repetición se conserva lo ya respondido; al borrar se quita hoy completo.
CREATE OR REPLACE FUNCTION public.rutinas_despues() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  hoy date := public.rutina_hoy();
BEGIN
  IF public.rutina_toca(NEW, hoy) THEN
    INSERT INTO public.rutina_dias (rutina_id, user_id, fecha)
    VALUES (NEW.id, NEW.user_id, hoy)
    ON CONFLICT (rutina_id, fecha) DO NOTHING;
  ELSE
    DELETE FROM public.rutina_dias
    WHERE rutina_id = NEW.id AND fecha = hoy
      AND (NEW.borrada OR estado IS NULL OR estado = 'luego');
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS rutinas_antes ON public.rutinas;
CREATE TRIGGER rutinas_antes BEFORE INSERT OR UPDATE ON public.rutinas
  FOR EACH ROW EXECUTE FUNCTION public.rutinas_antes();
DROP TRIGGER IF EXISTS rutinas_despues ON public.rutinas;
CREATE TRIGGER rutinas_despues AFTER INSERT OR UPDATE ON public.rutinas
  FOR EACH ROW EXECUTE FUNCTION public.rutinas_despues();

ALTER TABLE public.rutinas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rutina_dias ENABLE ROW LEVEL SECURITY;

-- Sin política de borrado: una rutina se marca como borrada.
DROP POLICY IF EXISTS "rutinas leer" ON public.rutinas;
CREATE POLICY "rutinas leer" ON public.rutinas FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "rutinas crear" ON public.rutinas;
CREATE POLICY "rutinas crear" ON public.rutinas FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "rutinas cambiar" ON public.rutinas;
CREATE POLICY "rutinas cambiar" ON public.rutinas FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "rutina_dias leer" ON public.rutina_dias;
CREATE POLICY "rutina_dias leer" ON public.rutina_dias FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "rutina_dias crear" ON public.rutina_dias;
CREATE POLICY "rutina_dias crear" ON public.rutina_dias FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND fecha BETWEEN public.rutina_hoy() - 2 AND public.rutina_hoy()
    AND EXISTS (SELECT 1 FROM public.rutinas r WHERE r.id = rutina_id AND r.user_id = (SELECT auth.uid()))
  );
DROP POLICY IF EXISTS "rutina_dias marcar" ON public.rutina_dias;
CREATE POLICY "rutina_dias marcar" ON public.rutina_dias FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id AND fecha BETWEEN public.rutina_hoy() - 2 AND public.rutina_hoy())
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND fecha BETWEEN public.rutina_hoy() - 2 AND public.rutina_hoy()
    AND EXISTS (SELECT 1 FROM public.rutinas r WHERE r.id = rutina_id AND r.user_id = (SELECT auth.uid()))
  );
-- Solo la fila de hoy: la usa el disparador al pausar o borrar.
DROP POLICY IF EXISTS "rutina_dias quitar hoy" ON public.rutina_dias;
CREATE POLICY "rutina_dias quitar hoy" ON public.rutina_dias FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id AND fecha = public.rutina_hoy());

REVOKE ALL ON public.rutinas, public.rutina_dias FROM anon;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON public.rutinas, public.rutina_dias FROM authenticated;

REVOKE EXECUTE ON FUNCTION public.rutina_hoy(), public.rutina_toca(public.rutinas, date),
  public.rutinas_preparar_hoy(), public.rutina_racha(uuid),
  public.rutinas_antes(), public.rutinas_despues() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rutina_hoy(), public.rutina_toca(public.rutinas, date),
  public.rutinas_preparar_hoy(), public.rutina_racha(uuid) TO authenticated, service_role;

ALTER TABLE public.novedades DROP CONSTRAINT IF EXISTS novedades_pantalla_check;
ALTER TABLE public.novedades ADD CONSTRAINT novedades_pantalla_check
  CHECK (pantalla IN ('inicio','agenda','listado','pagos','caja','config','whatsapp','rutina'));

COMMIT;
