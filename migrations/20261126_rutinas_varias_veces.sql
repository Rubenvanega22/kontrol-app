-- 2026-11-26 — Rutina diaria: varias veces al día (opcional).
--   1. rutinas.horas / avisos: de 2 a 6 horas con su aviso. Vacíos = una sola vez (como antes);
--      hora y hora_aviso quedan con la primera.
--   2. rutina_dias: una fila por rutina, día y VEZ (toma), con su propia hora. Así cambiar las
--      horas no altera los días pasados. Las filas que ya existen quedan como toma 1.
--   3. El calendario, la racha y el resumen cuentan filas: cada vez cuenta.
-- Aplicar ANTES de desplegar. La novedad va en 20261126_novedad_varias_veces.sql (después).

BEGIN;

ALTER TABLE public.rutinas
  ADD COLUMN IF NOT EXISTS horas  time[],
  ADD COLUMN IF NOT EXISTS avisos time[];
ALTER TABLE public.rutinas DROP CONSTRAINT IF EXISTS rutinas_tomas_check;
ALTER TABLE public.rutinas ADD CONSTRAINT rutinas_tomas_check CHECK (
  (horas IS NULL AND avisos IS NULL) OR (
    horas IS NOT NULL AND avisos IS NOT NULL
    AND cardinality(horas) BETWEEN 2 AND 6 AND cardinality(avisos) = cardinality(horas)
    AND array_position(horas, NULL) IS NULL AND array_position(avisos, NULL) IS NULL
  )
);

ALTER TABLE public.rutina_dias
  ADD COLUMN IF NOT EXISTS toma       smallint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS hora       time,
  ADD COLUMN IF NOT EXISTS hora_aviso time;
UPDATE public.rutina_dias d SET hora = r.hora, hora_aviso = r.hora_aviso
FROM public.rutinas r WHERE r.id = d.rutina_id AND d.hora IS NULL;
ALTER TABLE public.rutina_dias
  ALTER COLUMN hora SET NOT NULL,
  ALTER COLUMN hora_aviso SET NOT NULL;
ALTER TABLE public.rutina_dias DROP CONSTRAINT IF EXISTS rutina_dias_toma_check;
ALTER TABLE public.rutina_dias ADD CONSTRAINT rutina_dias_toma_check CHECK (toma BETWEEN 1 AND 6);
ALTER TABLE public.rutina_dias DROP CONSTRAINT rutina_dias_pkey;
ALTER TABLE public.rutina_dias ADD CONSTRAINT rutina_dias_pkey PRIMARY KEY (rutina_id, fecha, toma);

-- Las veces de una rutina, en orden.
CREATE OR REPLACE FUNCTION public.rutina_tomas(r public.rutinas)
RETURNS TABLE (toma smallint, hora time, hora_aviso time)
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT 1::smallint, r.hora, r.hora_aviso WHERE r.horas IS NULL
  UNION ALL
  SELECT t.n::smallint, t.h, t.a
  FROM unnest(r.horas, r.avisos) WITH ORDINALITY AS t(h, a, n) WHERE r.horas IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.rutinas_preparar_hoy() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  hoy date := public.rutina_hoy();
  n integer;
BEGIN
  INSERT INTO public.rutina_dias (rutina_id, user_id, fecha, toma, hora, hora_aviso)
  SELECT r.id, r.user_id, hoy, t.toma, t.hora, t.hora_aviso
  FROM public.rutinas r CROSS JOIN LATERAL public.rutina_tomas(r) t
  WHERE public.rutina_toca(r, hoy)
  ON CONFLICT (rutina_id, fecha, toma) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION public.rutinas_antes() RETURNS trigger
LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  -- Varias veces: siempre en orden de hora; hora y hora_aviso son la primera.
  IF NEW.horas IS NOT NULL AND NEW.avisos IS NOT NULL THEN
    SELECT array_agg(t.h ORDER BY t.h), array_agg(t.a ORDER BY t.h)
      INTO NEW.horas, NEW.avisos FROM unnest(NEW.horas, NEW.avisos) AS t(h, a);
    NEW.hora := NEW.horas[1];
    NEW.hora_aviso := NEW.avisos[1];
  END IF;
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
  IF (NEW.hora_aviso, NEW.avisos, NEW.horas, NEW.repeticion, NEW.dias, NEW.cada, NEW.fecha_inicio, NEW.pausada, NEW.borrada)
     IS DISTINCT FROM
     (OLD.hora_aviso, OLD.avisos, OLD.horas, OLD.repeticion, OLD.dias, OLD.cada, OLD.fecha_inicio, OLD.pausada, OLD.borrada) THEN
    NEW.aviso_desde := now();
  ELSE
    NEW.aviso_desde := OLD.aviso_desde;
  END IF;
  RETURN NEW;
END $$;

-- Deja las filas de HOY de acuerdo con la rutina. Los días anteriores no se tocan. Lo ya
-- respondido se conserva (también al quitar una vez); al borrar se quita hoy completo.
CREATE OR REPLACE FUNCTION public.rutinas_despues() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  hoy date := public.rutina_hoy();
  veces integer := coalesce(cardinality(NEW.horas), 1);
BEGIN
  IF public.rutina_toca(NEW, hoy) THEN
    INSERT INTO public.rutina_dias (rutina_id, user_id, fecha, toma, hora, hora_aviso)
    SELECT NEW.id, NEW.user_id, hoy, t.toma, t.hora, t.hora_aviso FROM public.rutina_tomas(NEW) t
    ON CONFLICT (rutina_id, fecha, toma) DO UPDATE SET hora = EXCLUDED.hora, hora_aviso = EXCLUDED.hora_aviso;
    DELETE FROM public.rutina_dias
    WHERE rutina_id = NEW.id AND fecha = hoy AND toma > veces
      AND (estado IS NULL OR estado = 'luego');
  ELSE
    DELETE FROM public.rutina_dias
    WHERE rutina_id = NEW.id AND fecha = hoy
      AND (NEW.borrada OR estado IS NULL OR estado = 'luego');
  END IF;
  RETURN NULL;
END $$;

REVOKE EXECUTE ON FUNCTION public.rutina_tomas(public.rutinas) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rutina_tomas(public.rutinas) TO authenticated, service_role;

COMMIT;
