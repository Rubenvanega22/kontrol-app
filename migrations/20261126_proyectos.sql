-- 2026-11-26 — Rutina diaria: tipo "Proyecto" para medir horas de trabajo.
--   1. rutinas.tipo ('rutina' | 'proyecto') y meta_semana (horas, opcional). El tipo no cambia
--      después de crear. Un proyecto no tiene hora propia: queda en las 8 p. m., que es cuando
--      se pregunta.
--   2. rutina_dias.trabajadas: horas del día (medias horas). En un proyecto el estado sale de
--      ahí: sin registrar = vacío, más de 0 = hecha, 0 = no. Así el calendario y la racha
--      cuentan los proyectos sin cambios.
--   3. Lo que ya existe queda como 'rutina'.
-- Aplicar ANTES de desplegar. La novedad va en 20261126_novedad_proyectos.sql (después).

BEGIN;

ALTER TABLE public.rutinas
  ADD COLUMN IF NOT EXISTS tipo        text NOT NULL DEFAULT 'rutina',
  ADD COLUMN IF NOT EXISTS meta_semana numeric(4,1);
ALTER TABLE public.rutinas DROP CONSTRAINT IF EXISTS rutinas_tipo_check;
ALTER TABLE public.rutinas ADD CONSTRAINT rutinas_tipo_check CHECK (tipo IN ('rutina','proyecto'));
ALTER TABLE public.rutinas DROP CONSTRAINT IF EXISTS rutinas_meta_check;
ALTER TABLE public.rutinas ADD CONSTRAINT rutinas_meta_check
  CHECK (meta_semana IS NULL OR (tipo = 'proyecto' AND meta_semana BETWEEN 0.5 AND 168));

ALTER TABLE public.rutina_dias ADD COLUMN IF NOT EXISTS trabajadas numeric(3,1);
ALTER TABLE public.rutina_dias DROP CONSTRAINT IF EXISTS rutina_dias_trabajadas_check;
ALTER TABLE public.rutina_dias ADD CONSTRAINT rutina_dias_trabajadas_check
  CHECK (trabajadas IS NULL OR (trabajadas BETWEEN 0 AND 24 AND trabajadas * 2 = trunc(trabajadas * 2)));

CREATE OR REPLACE FUNCTION public.rutinas_antes() RETURNS trigger
LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.tipo := OLD.tipo;
  END IF;
  IF NEW.tipo = 'proyecto' THEN
    NEW.hora := '20:00';
    NEW.hora_aviso := '20:00';
    NEW.horas := NULL;
    NEW.avisos := NULL;
    NEW.icono := 'maletin';
  ELSE
    NEW.meta_semana := NULL;
  END IF;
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

-- En un proyecto manda las horas; en una rutina no se guardan horas.
CREATE OR REPLACE FUNCTION public.rutina_dias_antes() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rutinas r WHERE r.id = NEW.rutina_id AND r.tipo = 'proyecto') THEN
    NEW.estado := CASE WHEN NEW.trabajadas IS NULL THEN NULL WHEN NEW.trabajadas > 0 THEN 'hecha' ELSE 'no' END;
    NEW.preguntar_at := NULL;
  ELSE
    NEW.trabajadas := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rutina_dias_antes ON public.rutina_dias;
CREATE TRIGGER rutina_dias_antes BEFORE INSERT OR UPDATE ON public.rutina_dias
  FOR EACH ROW EXECUTE FUNCTION public.rutina_dias_antes();

REVOKE EXECUTE ON FUNCTION public.rutina_dias_antes() FROM PUBLIC, anon;

COMMIT;
