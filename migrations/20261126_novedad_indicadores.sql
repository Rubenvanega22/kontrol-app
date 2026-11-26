-- 2026-11-26 — Novedad: Indicadores de Rutina diaria.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Indicadores de tu rutina',
       'Compara semanas o meses y mira cuáles rutinas subieron o bajaron.',
       'i-rep', 'rutina'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Indicadores de tu rutina');
