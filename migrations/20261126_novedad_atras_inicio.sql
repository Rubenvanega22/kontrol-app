-- 2026-11-26 — Novedad: desde las otras pestañas, atrás va a Inicio.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Atrás ahora pasa por Inicio',
       'En Agenda, Listado, Pagos o Caja, atrás te lleva a Inicio. Desde Inicio sales.',
       'i-home', 'inicio'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Atrás ahora pasa por Inicio');
